package core

import (
	"errors"
	"gorm.io/gorm"
)

// Nullable by design: grants predating this migration remain unapproved until
// individually classified and explicitly replaced through the management API.
const grantValiditySchemaVersion = "0016_grant_validity_start"

func validateGrantValiditySchema(db *gorm.DB) error {
	if !db.Migrator().HasColumn(&Grant{}, "StartsAt") {
		return errors.New("GRANT_VALIDITY_SCHEMA_INCOMPLETE")
	}
	columns, err := db.Migrator().ColumnTypes(&Grant{})
	if err != nil {
		return err
	}
	for _, column := range columns {
		if column.Name() == "starts_at" {
			if nullable, ok := column.Nullable(); ok && !nullable {
				return errors.New("GRANT_VALIDITY_SCHEMA_INVALID")
			}
			return nil
		}
	}
	return errors.New("GRANT_VALIDITY_SCHEMA_INCOMPLETE")
}

func migrateCoreGrant(db *gorm.DB) error {
	// AutoMigrate on an empty database creates the column with the base tables;
	// on an existing database a column without a ledger is ambiguous partial DDL.
	fresh := !db.Migrator().HasTable(&SchemaMigration{})
	var count int64
	if !fresh {
		if err := db.Model(&SchemaMigration{}).Where("version = ?", grantValiditySchemaVersion).Count(&count).Error; err != nil {
			return err
		}
		exists := db.Migrator().HasColumn(&Grant{}, "StartsAt")
		if count == 0 && exists {
			return errors.New("GRANT_VALIDITY_PARTIAL_REQUIRES_REVIEW")
		}
		if count != 0 {
			if err := validateGrantValiditySchema(db); err != nil {
				return err
			}
		}
	}
	if err := migrateCoreBase(db); err != nil {
		return err
	}
	if count != 0 {
		return validateGrantValiditySchema(db)
	}
	exists := db.Migrator().HasColumn(&Grant{}, "StartsAt")
	return db.Transaction(func(tx *gorm.DB) error {
		if !exists {
			if err := tx.Migrator().AddColumn(&Grant{}, "StartsAt"); err != nil {
				return err
			}
		}
		if err := validateGrantValiditySchema(tx); err != nil {
			return err
		}
		return tx.Create(&SchemaMigration{Version: grantValiditySchemaVersion, AppliedAt: now()}).Error
	})
}
