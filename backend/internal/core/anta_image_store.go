package core

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

const antaImageDirectory = "anta-workbench-images-v1"
const antaImageLifetime = 48 * time.Hour

// Key binds the employee and the caller's stable image ID. At expiry only Key and Name survive.
type antaImage struct {
	Key       string     `gorm:"primaryKey;size:96"`
	Name      string     `gorm:"not null;size:255"`
	SHA256    *string    `gorm:"size:64"`
	ExpiresAt *time.Time `gorm:"index:ix_anta_image_expiry"`
}

// Preserve the issued ID as part of the owner-scoped key after expiry.
func antaImageKey(brand, employee, id string) string {
	return id + digest([]string{"anta.workbench.image.v1", brand, antaImageApp, employee, id})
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

func readAntaImageBinding(db *gorm.DB, brandID string) error {
	var binding antaImageBinding
	if err := db.Take(&binding, "purpose = ?", antaImageDirectory).Error; err != nil || !validUploadKey(binding.BrandID) {
		return errors.New("ANTA_IMAGE_SCOPE_MISSING")
	}
	if brandID != "" && binding.BrandID != brandID {
		return errors.New("ANTA_IMAGE_SCOPE_CHANGED")
	}
	return nil
}

func MigrateAntaImages(db *gorm.DB, brandID string) error {
	if !validUploadKey(brandID) {
		return errors.New("ANTA_IMAGE_SCOPE_INVALID")
	}
	return withMigrationLock(db, func(tx *gorm.DB) error {
		if err := checkHASchema(tx); err != nil {
			return err
		}
		return tx.Transaction(func(tx *gorm.DB) error {
			// #45 rejects unknown entries in its shared schema ledger. The
			// dedicated table is versioned independently so rollback can open the existing database.
			if !tx.Migrator().HasTable(&antaImageBinding{}) {
				if tx.Migrator().HasTable(&antaImage{}) {
					return errors.New("ANTA_IMAGE_SCOPE_MISSING")
				}
				var count int64
				err := tx.Model(&BrandApplication{}).
					Joins("JOIN brands ON brands.id = brand_applications.brand_id").
					Joins("JOIN applications ON applications.id = brand_applications.application_id").
					Where("brands.id = ? AND brands.status = ? AND applications.id = ? AND applications.module_id = ? AND applications.active = ? AND brand_applications.active = ?", brandID, "ACTIVE", antaImageApp, "P2", true, true).
					Count(&count).Error
				if err != nil {
					return err
				}
				if count != 1 {
					return errors.New("ANTA_IMAGE_SCOPE_UNREGISTERED")
				}
				if err := tx.Migrator().CreateTable(&antaImageBinding{}); err != nil {
					return err
				}
				if err := tx.Create(&antaImageBinding{Purpose: antaImageDirectory, BrandID: brandID}).Error; err != nil {
					return err
				}
			}
			if err := readAntaImageBinding(tx, brandID); err != nil {
				return err
			}
			if !tx.Migrator().HasTable(&antaImage{}) {
				if err := tx.Migrator().CreateTable(&antaImage{}); err != nil {
					return err
				}
			}
			return validateAntaImageSchema(tx)
		})
	})
}

type antaImageStore struct {
	app   *App
	clock func() time.Time
}

func (s *antaImageStore) root(create bool) (*os.Root, error) {
	parent, err := openSharedNAS(s.app.Config)
	if err != nil {
		return nil, err
	}
	defer parent.Close()
	if create {
		if err := parent.Mkdir(antaImageDirectory, 0700); err != nil && !errors.Is(err, os.ErrExist) {
			return nil, err
		}
	}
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

func antaReadFile(root *os.Root, row antaImage, limit int64) ([]byte, error) {
	if !validAntaKey(row.Key) || row.SHA256 == nil {
		return nil, fail("FILE_INTEGRITY_ERROR", 503)
	}
	info, err := root.Lstat(row.Key)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Size() < 1 || info.Size() > limit {
		return nil, fail("FILE_INTEGRITY_ERROR", 503)
	}
	file, err := root.Open(row.Key)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	opened, err := file.Stat()
	if err != nil || !os.SameFile(info, opened) {
		return nil, fail("FILE_INTEGRITY_ERROR", 503)
	}
	raw, err := io.ReadAll(io.LimitReader(file, limit+1))
	sum := sha256.Sum256(raw)
	if err != nil || int64(len(raw)) != info.Size() || hex.EncodeToString(sum[:]) != *row.SHA256 {
		return nil, fail("FILE_INTEGRITY_ERROR", 503)
	}
	return raw, nil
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

// The caller holds the database row lock. A killed upload leaves at most a
// deterministic partial file attached to the committed reservation.
func (s *antaImageStore) writeFile(row antaImage, raw []byte) error {
	dir, err := s.root(true)
	if err != nil {
		return err
	}
	defer dir.Close()
	if _, err = antaReadFile(dir, row, s.app.Config.MaxFileBytes); err == nil {
		return nil
	}
	if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	part := row.Key + ".part"
	if err := removeAntaFile(dir, part); err != nil {
		return err
	}
	file, err := dir.OpenFile(part, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	_, err = io.Copy(file, bytes.NewReader(raw))
	if err == nil {
		err = file.Sync()
	}
	closeErr := file.Close()
	if err = errors.Join(err, closeErr); err != nil {
		return err
	}
	return dir.Rename(part, row.Key)
}

func (s *antaImageStore) put(ctx context.Context, employee Principal, row antaImage, raw []byte, check func(*gorm.DB) error) (antaImage, bool, error) {
	db := s.app.DB.WithContext(ctx)
	// Reserve durably before touching NAS so every partially written byte
	// belongs to a recoverable database row even after an interrupted commit.
	created := false
	err := coreTransaction(db, func(tx *gorm.DB) error {
		if err := check(tx); err != nil {
			return err
		}
		q := tx.Clauses(clause.OnConflict{DoNothing: true}).Create(&row)
		created = q.RowsAffected == 1
		return q.Error
	})
	if err != nil {
		return antaImage{}, false, err
	}
	var saved antaImage
	err = coreTransaction(db, func(tx *gorm.DB) error {
		if err := lock(tx).Take(&saved, "key = ?", row.Key).Error; err != nil {
			return err
		}
		if err := check(tx); err != nil {
			return err
		}
		if !s.live(saved) {
			return fail("IMAGE_EXPIRED", 410)
		}
		if saved.Name != row.Name || saved.SHA256 == nil || *saved.SHA256 != *row.SHA256 {
			return fail("IMAGE_ID_CONFLICT", 409)
		}
		if err := s.writeFile(saved, raw); err != nil {
			return err
		}
		if !s.live(saved) {
			return fail("IMAGE_EXPIRED", 410)
		}
		// The reservation can outlive an interrupted upload. Only the first
		// successful save or recovery of this owner-scoped image counts.
		event := newAuditEvent("anta.image."+textHash(saved.Key), "MANAGEMENT", employee, "p2.workbench.image.save",
			s.app.Config.AntaImageBrandID, antaImageApp, "success", map[string]any{"resource_id": saved.Key[:32]})
		if err := tx.Clauses(clause.OnConflict{Columns: []clause.Column{{Name: "source"}, {Name: "event_id"}}, DoNothing: true}).Create(event).Error; err != nil {
			return unknown("OUTCOME_UNKNOWN")
		}
		return nil
	})
	return saved, created, err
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
				dir, err := s.root(false)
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
