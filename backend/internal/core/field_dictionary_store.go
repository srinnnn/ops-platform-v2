package core

import (
	"encoding/json"
	"errors"
	"strings"
	"time"

	"gorm.io/gorm"
)

const FieldDictionarySchemaVersion = "0009_field_dictionary"
const fieldDictionaryHeadID = "p1"

type fieldDictionaryHead struct {
	ID            string `gorm:"primaryKey;size:16"`
	ActiveVersion string `gorm:"size:128;not null"`
}

type fieldDictionaryVersion struct {
	Version        string    `gorm:"primaryKey;size:128"`
	CatalogSHA256  string    `gorm:"size:64;not null"`
	CatalogJSON    []byte    `gorm:"not null"`
	BindingsSHA256 string    `gorm:"size:64;not null"`
	BindingsJSON   []byte    `gorm:"not null"`
	ImportedBy     string    `gorm:"size:128;not null"`
	ImportedAt     time.Time `gorm:"not null"`
	PublishedAt    *time.Time
}

type FieldDictionaryVersionInfo struct {
	Version       string     `json:"catalog_version"`
	CatalogSHA256 string     `json:"catalog_sha256"`
	ImportedAt    time.Time  `json:"imported_at"`
	PublishedAt   *time.Time `json:"published_at,omitempty"`
}

func (v fieldDictionaryVersion) info() FieldDictionaryVersionInfo {
	return FieldDictionaryVersionInfo{Version: v.Version, CatalogSHA256: v.CatalogSHA256, ImportedAt: v.ImportedAt, PublishedAt: v.PublishedAt}
}

func (v fieldDictionaryVersion) dictionary() (*fieldDictionary, error) {
	if !validID(v.Version) || textHash(string(v.BindingsJSON)) != v.BindingsSHA256 {
		return nil, errDictionaryFile
	}
	var bindings map[string]string
	if !strictReceiptJSON(v.BindingsJSON) || json.Unmarshal(v.BindingsJSON, &bindings) != nil || !validDictionaryBindings(bindings) {
		return nil, errDictionaryFile
	}
	return decodeFieldDictionary(v.CatalogJSON, v.CatalogSHA256, bindings)
}

func fieldDictionaryModels() []any {
	return []any{&fieldDictionaryHead{}, &fieldDictionaryVersion{}}
}

func migrateFieldDictionary(db *gorm.DB) error {
	return db.Transaction(func(tx *gorm.DB) error {
		for _, model := range fieldDictionaryModels() {
			if err := tx.Migrator().CreateTable(model); err != nil {
				return err
			}
		}
		if err := tx.Create(&fieldDictionaryHead{ID: fieldDictionaryHeadID}).Error; err != nil {
			return err
		}
		if err := validateFieldDictionarySchema(tx); err != nil {
			return err
		}
		return tx.Create(&SchemaMigration{Version: FieldDictionarySchemaVersion, AppliedAt: now()}).Error
	})
}

func validateFieldDictionarySchema(db *gorm.DB) error {
	for _, table := range []struct {
		model   any
		key     string
		columns []string
	}{
		{&fieldDictionaryHead{}, "id", []string{"ID", "ActiveVersion"}},
		{&fieldDictionaryVersion{}, "version", []string{"Version", "CatalogSHA256", "CatalogJSON", "BindingsSHA256", "BindingsJSON", "ImportedBy", "ImportedAt", "PublishedAt"}},
	} {
		for _, column := range table.columns {
			if !db.Migrator().HasColumn(table.model, column) {
				return errors.New("SCHEMA_INCOMPLETE")
			}
		}
		columns, err := db.Migrator().ColumnTypes(table.model)
		if err != nil {
			return err
		}
		var primaryKeys []string
		for _, column := range columns {
			primary, known := column.PrimaryKey()
			if primary && known {
				primaryKeys = append(primaryKeys, column.Name())
			}
		}
		if len(primaryKeys) != 1 || primaryKeys[0] != table.key {
			return errors.New("SCHEMA_INCOMPLETE")
		}
	}
	var head fieldDictionaryHead
	if err := db.Take(&head, "id = ?", fieldDictionaryHeadID).Error; err != nil {
		return errors.New("SCHEMA_INCOMPLETE")
	}
	if head.ActiveVersion != "" {
		var active int64
		if err := db.Model(&fieldDictionaryVersion{}).Where("version = ? AND published_at IS NOT NULL", head.ActiveVersion).Count(&active).Error; err != nil || active != 1 {
			return errors.New("SCHEMA_INCOMPLETE")
		}
	}
	return nil
}

func fieldDictionaryPublisher(tx *gorm.DB, actorID string) (Principal, error) {
	p := Principal{Kind: "employee", EmployeeID: actorID}
	var actor Employee
	err := lock(tx).Take(&actor, "id = ?", actorID).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return p, fail("PERMISSION_DENIED", 403)
	}
	if err != nil {
		return p, err
	}
	if actor.Status != "ACTIVE" || !actor.Superadmin {
		return p, fail("PERMISSION_DENIED", 403)
	}
	return p, nil
}

func fieldDictionaryWriteEngine(db *gorm.DB) bool {
	return db.Dialector.Name() == "postgres" || db.Dialector.Name() == "sqlite"
}

// ImportFieldDictionary stores an immutable snapshot of the verified source and
// explicit brand bindings. Import alone never makes a version readable.
func ImportFieldDictionary(db *gorm.DB, actorID, version string, source FieldDictionaryConfig) (FieldDictionaryVersionInfo, error) {
	if !fieldDictionaryWriteEngine(db) || !validID(actorID) || !validID(version) || source.Storage != "" {
		return FieldDictionaryVersionInfo{}, fail("VALIDATION_ERROR", 422)
	}
	if err := source.validate(); err != nil {
		return FieldDictionaryVersionInfo{}, err
	}
	raw, err := readFieldDictionarySource(source.CatalogFile)
	if err != nil {
		return FieldDictionaryVersionInfo{}, err
	}
	if _, err := decodeFieldDictionary(raw, source.CatalogSHA256, source.Brands); err != nil {
		return FieldDictionaryVersionInfo{}, err
	}
	bindings, err := json.Marshal(source.Brands)
	if err != nil {
		return FieldDictionaryVersionInfo{}, err
	}
	imported := fieldDictionaryVersion{
		Version: version, CatalogSHA256: source.CatalogSHA256, CatalogJSON: raw,
		BindingsSHA256: textHash(string(bindings)), BindingsJSON: bindings, ImportedBy: actorID, ImportedAt: now(),
	}
	err = coreTransaction(db, func(tx *gorm.DB) error {
		actor, err := fieldDictionaryPublisher(tx, actorID)
		if err != nil {
			return err
		}
		if err := lock(tx).Take(&fieldDictionaryHead{}, "id = ?", fieldDictionaryHeadID).Error; err != nil {
			return err
		}
		var existing fieldDictionaryVersion
		err = tx.Take(&existing, "version = ?", version).Error
		switch {
		case err == nil:
			if existing.CatalogSHA256 != imported.CatalogSHA256 || existing.BindingsSHA256 != imported.BindingsSHA256 {
				return fail("FIELD_DICTIONARY_VERSION_CONFLICT", 409)
			}
			if _, err := existing.dictionary(); err != nil {
				return fail("FIELD_DICTIONARY_CATALOG_INVALID", 503)
			}
			imported = existing
			return nil
		case !errors.Is(err, gorm.ErrRecordNotFound):
			return err
		}

		ids := make([]string, 0, len(source.Brands))
		for id := range source.Brands {
			ids = append(ids, id)
		}
		var count int64
		if err := tx.Model(&Brand{}).Where("id IN ?", ids).Count(&count).Error; err != nil {
			return err
		}
		if count != int64(len(ids)) {
			return fail("FIELD_DICTIONARY_BINDING_INVALID", 422)
		}
		if err := tx.Create(&imported).Error; err != nil {
			return err
		}
		return audit(tx, actor, "field_dictionary.import", "", "", "SUCCEEDED", map[string]any{
			"catalog_version": imported.Version, "catalog_sha256": imported.CatalogSHA256,
			"bindings_sha256": imported.BindingsSHA256, "brand_count": len(ids),
		})
	})
	if err != nil {
		return FieldDictionaryVersionInfo{}, err
	}
	return imported.info(), nil
}

// PublishFieldDictionary atomically switches the active version. The same
// operation can restore a previously published version without editing it.
func PublishFieldDictionary(db *gorm.DB, actorID, version, expectedActive, reason string) (FieldDictionaryVersionInfo, error) {
	reason = strings.TrimSpace(reason)
	if !fieldDictionaryWriteEngine(db) || !validID(actorID) || !validID(version) ||
		(expectedActive != "" && !validID(expectedActive)) || reason == "" || len(reason) > 512 {
		return FieldDictionaryVersionInfo{}, fail("VALIDATION_ERROR", 422)
	}
	var selected fieldDictionaryVersion
	err := coreTransaction(db, func(tx *gorm.DB) error {
		actor, err := fieldDictionaryPublisher(tx, actorID)
		if err != nil {
			return err
		}
		var head fieldDictionaryHead
		if err := lock(tx).Take(&head, "id = ?", fieldDictionaryHeadID).Error; err != nil {
			return err
		}
		if head.ActiveVersion != expectedActive && head.ActiveVersion != version {
			return fail("FIELD_DICTIONARY_VERSION_CONFLICT", 409)
		}
		if err := tx.Take(&selected, "version = ?", version).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return fail("FIELD_DICTIONARY_VERSION_NOT_FOUND", 404)
			}
			return err
		}
		if _, err := selected.dictionary(); err != nil {
			return fail("FIELD_DICTIONARY_CATALOG_INVALID", 503)
		}
		if head.ActiveVersion == version {
			if selected.PublishedAt == nil {
				return fail("FIELD_DICTIONARY_CATALOG_INVALID", 503)
			}
			return nil
		}
		if selected.PublishedAt == nil {
			published := now()
			if err := tx.Model(&selected).Update("published_at", published).Error; err != nil {
				return err
			}
			selected.PublishedAt = &published
		}
		update := tx.Model(&fieldDictionaryHead{}).Where("id = ? AND active_version = ?", fieldDictionaryHeadID, head.ActiveVersion).Update("active_version", version)
		if update.Error != nil {
			return update.Error
		}
		if update.RowsAffected != 1 {
			return fail("FIELD_DICTIONARY_VERSION_CONFLICT", 409)
		}
		return audit(tx, actor, "field_dictionary.publish", "", "", "SUCCEEDED", map[string]any{
			"catalog_version": version, "catalog_sha256": selected.CatalogSHA256,
			"previous_version": head.ActiveVersion, "reason": reason,
		})
	})
	if err != nil {
		return FieldDictionaryVersionInfo{}, err
	}
	return selected.info(), nil
}
