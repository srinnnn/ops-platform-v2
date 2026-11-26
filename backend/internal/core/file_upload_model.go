package core

import (
	"errors"
	"slices"
	"time"

	"gorm.io/gorm"
)

// FileUploadIntent reserves a staging slot until publication or recovery.
// It is introduced by migration 0004 and stays outside the historical models.
type FileUploadIntent struct {
	Slot       int       `gorm:"primaryKey;autoIncrement:false"`
	StorageKey string    `gorm:"uniqueIndex;size:32;not null"`
	ExpiresAt  time.Time `gorm:"not null"`
	Phase      string    `gorm:"size:16;not null"`
}

func migrateFileUploadIntents(db *gorm.DB) error {
	return db.Transaction(func(tx *gorm.DB) error {
		if err := tx.Migrator().CreateTable(&FileUploadIntent{}); err != nil {
			return err
		}
		if err := validateFileUploadSchema(tx); err != nil {
			return err
		}
		return tx.Create(&SchemaMigration{Version: fileUploadSchemaVersion, AppliedAt: now()}).Error
	})
}

func validateFileUploadSchema(db *gorm.DB) error {
	model := &FileUploadIntent{}
	for _, column := range []string{"Slot", "StorageKey", "ExpiresAt", "Phase"} {
		if !db.Migrator().HasColumn(model, column) {
			return errors.New("SCHEMA_INCOMPLETE")
		}
	}
	if db.Dialector.Name() == "sqlite" {
		return validateSQLiteFileUploadKeys(db)
	}
	indexes, err := db.Migrator().GetIndexes(model)
	if err != nil {
		return err
	}
	var uniqueStorageKey bool
	var primary []string
	for _, index := range indexes {
		if unique, known := index.Unique(); known && unique && slices.Equal(index.Columns(), []string{"storage_key"}) {
			uniqueStorageKey = true
		}
		if isPrimary, known := index.PrimaryKey(); known && isPrimary {
			primary = append(primary, index.Columns()...)
		}
	}
	if db.Dialector.Name() == "postgres" {
		// The driver omits constraint indexes from GetIndexes.
		columns, err := db.Migrator().ColumnTypes(model)
		if err != nil {
			return err
		}
		primary = nil
		for _, column := range columns {
			isPrimary, known := column.PrimaryKey()
			if !known {
				return errors.New("SCHEMA_INCOMPLETE")
			}
			if isPrimary {
				primary = append(primary, column.Name())
			}
		}
	}
	if !uniqueStorageKey || !slices.Equal(primary, []string{"slot"}) {
		return errors.New("SCHEMA_INCOMPLETE")
	}
	return nil
}

// SQLite can implement INTEGER PRIMARY KEY without a separate index. Use its
// catalog directly so the locked driver's debug index queries stay disabled.
func validateSQLiteFileUploadKeys(db *gorm.DB) error {
	var primary []string
	if err := db.Raw("SELECT name FROM pragma_table_info('file_upload_intents') WHERE pk > 0").Scan(&primary).Error; err != nil {
		return err
	}
	var uniqueKeys int
	if err := db.Raw(`SELECT count(*) FROM pragma_index_list('file_upload_intents') AS candidate
WHERE candidate."unique" = 1 AND candidate.partial = 0
  AND (SELECT count(*) FROM pragma_index_info(candidate.name)) = 1
  AND EXISTS (SELECT 1 FROM pragma_index_info(candidate.name) WHERE name = 'storage_key')`).Scan(&uniqueKeys).Error; err != nil {
		return err
	}
	if uniqueKeys == 0 || !slices.Equal(primary, []string{"slot"}) {
		return errors.New("SCHEMA_INCOMPLETE")
	}
	return nil
}
