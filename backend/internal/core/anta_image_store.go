package core

import (
	"context"
	"errors"
	"os"
	"time"

	"gorm.io/gorm"
)

const antaImageDirectory = "anta-workbench-images-v1"

// Key binds the employee and the caller's stable image ID. At expiry only Key and Name survive.
type antaImage struct {
	Key       string     `gorm:"primaryKey;size:96"`
	Name      string     `gorm:"not null;size:255"`
	SHA256    *string    `gorm:"size:64"`
	ExpiresAt *time.Time `gorm:"index:ix_anta_image_expiry"`
}

func validAntaKey(key string) bool {
	return len(key) == 96 && validUploadKey(key[:32]) && validSHA256(key[32:])
}

func (antaImage) TableName() string { return "anta_workbench_images_v1" }

func validateAntaImageSchema(db *gorm.DB) error {
	m := db.Migrator()
	columns, err := m.ColumnTypes(&antaImage{})
	if err != nil || len(columns) != 4 {
		return errors.New("ANTA_IMAGE_SCHEMA_INCOMPLETE")
	}
	primary := false
	for _, column := range columns {
		if key, ok := column.PrimaryKey(); ok && key && column.Name() == "key" {
			primary = true
		}
	}
	if !primary {
		return errors.New("ANTA_IMAGE_SCHEMA_INCOMPLETE")
	}
	for _, col := range []string{"Key", "Name", "SHA256", "ExpiresAt"} {
		if !m.HasColumn(&antaImage{}, col) {
			return errors.New("ANTA_IMAGE_SCHEMA_INCOMPLETE")
		}
	}
	if !m.HasIndex(&antaImage{}, "ix_anta_image_expiry") {
		return errors.New("ANTA_IMAGE_SCHEMA_INCOMPLETE")
	}
	return nil
}

type antaImageBinding struct {
	Purpose string `gorm:"primaryKey;size:32"`
	BrandID string `gorm:"not null;size:32"`
}

func (antaImageBinding) TableName() string { return "anta_workbench_image_binding_v1" }

// A disabled brand keeps its data until expiry. Its registered P2 application
// must still match the sole binding before a general migration may proceed.
func validateInstalledAntaImages(db *gorm.DB) error {
	if err := validateAntaImageSchema(db); err != nil {
		return err
	}
	columns, err := db.Migrator().ColumnTypes(&antaImageBinding{})
	if err != nil || len(columns) != 2 {
		return errors.New("ANTA_IMAGE_SCHEMA_INCOMPLETE")
	}
	var purposeKey, brandColumn bool
	for _, column := range columns {
		key, _ := column.PrimaryKey()
		purposeKey = purposeKey || column.Name() == "purpose" && key
		brandColumn = brandColumn || column.Name() == "brand_id" && !key
	}
	if !purposeKey || !brandColumn {
		return errors.New("ANTA_IMAGE_SCHEMA_INCOMPLETE")
	}
	var bindings []antaImageBinding
	if err := db.Limit(2).Find(&bindings).Error; err != nil {
		return err
	}
	if len(bindings) != 1 || bindings[0].Purpose != antaImageDirectory || !validUploadKey(bindings[0].BrandID) {
		return errors.New("ANTA_IMAGE_SCOPE_MISSING")
	}
	var registered int64
	err = db.Model(&BrandApplication{}).
		Joins("JOIN brands ON brands.id = brand_applications.brand_id").
		Joins("JOIN applications ON applications.id = brand_applications.application_id").
		Where("brands.id = ? AND applications.id = ? AND applications.module_id = ?", bindings[0].BrandID, antaImageApp, "P2").
		Count(&registered).Error
	if err != nil {
		return err
	}
	if registered != 1 {
		return errors.New("ANTA_IMAGE_SCOPE_UNREGISTERED")
	}
	return nil
}

// CheckAntaImageBinding validates the existing scope without installing or changing it.
func CheckAntaImageBinding(db *gorm.DB, brandID string) error {
	var binding antaImageBinding
	if err := db.Take(&binding, "purpose = ?", antaImageDirectory).Error; err != nil || !validUploadKey(binding.BrandID) {
		return errors.New("ANTA_IMAGE_SCOPE_MISSING")
	}
	if brandID != "" && binding.BrandID != brandID {
		return errors.New("ANTA_IMAGE_SCOPE_CHANGED")
	}
	return nil
}

type antaImageStore struct {
	app   *App
	clock func() time.Time
}

func (s *antaImageStore) root() (*os.Root, error) {
	parent, err := openSharedNAS(s.app.Config)
	if err != nil {
		return nil, err
	}
	defer parent.Close()
	before, err := parent.Lstat(antaImageDirectory)
	if err != nil {
		return nil, err
	}
	if !before.IsDir() {
		return nil, fail("UNSAFE_STORAGE_PATH", 503)
	}
	dir, err := parent.OpenRoot(antaImageDirectory)
	if err != nil {
		return nil, err
	}
	after, err := dir.Stat(".")
	if err != nil || !os.SameFile(before, after) {
		dir.Close()
		return nil, fail("UNSAFE_STORAGE_PATH", 503)
	}
	return dir, nil
}

func removeAntaFile(root *os.Root, key string) error {
	info, err := root.Lstat(key)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return fail("UNSAFE_STORAGE_PATH", 503)
	}
	return root.Remove(key)
}

func (s *antaImageStore) live(row antaImage) bool {
	return row.ExpiresAt != nil && s.clock().Before(*row.ExpiresAt)
}

func (s *antaImageStore) sweep(ctx context.Context) error {
	db := s.app.DB.WithContext(ctx)
	cutoff := s.clock()
	cursor := ""
	var failures error
	for {
		var keyed []string
		if err := db.Model(&antaImage{}).Where("expires_at <= ? AND key > ?", cutoff, cursor).Order("key").Limit(128).Pluck("key", &keyed).Error; err != nil {
			return errors.Join(failures, err)
		}
		if len(keyed) == 0 {
			return failures
		}
		cursor = keyed[len(keyed)-1]
		for _, key := range keyed {
			if ctx.Err() != nil {
				return errors.Join(failures, ctx.Err())
			}
			err := coreTransaction(db, func(tx *gorm.DB) error {
				var row antaImage
				if err := lock(tx).Take(&row, "key = ?", key).Error; err != nil {
					return err
				}
				if row.ExpiresAt == nil || s.live(row) {
					return nil
				}
				if !validAntaKey(row.Key) {
					return fail("FILE_INTEGRITY_ERROR", 503)
				}
				dir, err := s.root()
				if err == nil {
					defer dir.Close()
					for _, name := range []string{row.Key, row.Key + ".part"} {
						if err := removeAntaFile(dir, name); err != nil {
							return err
						}
					}
				} else if !errors.Is(err, os.ErrNotExist) {
					return err
				}
				return tx.Model(&row).Updates(map[string]any{"sha256": nil, "expires_at": nil}).Error
			})
			failures = errors.Join(failures, err)
		}
		if len(keyed) < 128 {
			return failures
		}
	}
}

func (a *App) HasAntaImageMaintenance() bool { return a.antaImages != nil }

func (a *App) MaintainAntaImages(ctx context.Context) error {
	if a.antaImages == nil {
		return nil
	}
	return a.antaImages.sweep(ctx)
}
