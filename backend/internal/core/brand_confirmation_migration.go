package core

import (
	"errors"
	"gorm.io/gorm"
	"strings"
)

const brandConfirmationSchemaVersion = "0017_brand_membership_confirmation"

func validateBrandConfirmationSchema(db *gorm.DB) error {
	var expected string
	switch db.Dialector.Name() {
	case "sqlite":
		expected = "numeric"
	case "postgres":
		expected = "bool"
	case "mysql":
		expected = "tinyint"
	default:
		return errors.New("BRAND_CONFIRMATION_SCHEMA_UNSUPPORTED")
	}
	for _, model := range []any{&BrandMembership{}, &ModuleMembership{}} {
		columns, err := db.Migrator().ColumnTypes(model)
		if err != nil {
			return err
		}
		found := false
		for _, column := range columns {
			if column.Name() != "confirmed" {
				continue
			}
			found = true
			nullable, known := column.Nullable()
			_, defaultExists := column.DefaultValue()
			if !safeConfirmationColumn(expected, column.DatabaseTypeName(), nullable, known, defaultExists) {
				return errors.New("BRAND_CONFIRMATION_SCHEMA_INVALID")
			}
		}
		if !found {
			return errors.New("BRAND_CONFIRMATION_SCHEMA_INCOMPLETE")
		}
	}
	return nil
}

func safeConfirmationColumn(expected, actual string, nullable, nullableKnown, defaultExists bool) bool {
	return strings.ToLower(actual) == expected && nullableKnown && nullable && !defaultExists
}

func migrateCore(db *gorm.DB) error {
	fresh := !db.Migrator().HasTable(&SchemaMigration{})
	var count int64
	if !fresh {
		if err := db.Model(&SchemaMigration{}).Where("version = ?", brandConfirmationSchemaVersion).Count(&count).Error; err != nil {
			return err
		}
		exists := db.Migrator().HasColumn(&BrandMembership{}, "Confirmed") || db.Migrator().HasColumn(&ModuleMembership{}, "Confirmed")
		if count == 0 && exists {
			return errors.New("BRAND_CONFIRMATION_PARTIAL_REQUIRES_REVIEW")
		}
		if count != 0 {
			if err := validateBrandConfirmationSchema(db); err != nil {
				return err
			}
		}
	}
	if err := migrateCoreGrant(db); err != nil {
		return err
	}
	if count != 0 {
		return validateBrandConfirmationSchema(db)
	}
	brandExists := db.Migrator().HasColumn(&BrandMembership{}, "Confirmed")
	moduleExists := db.Migrator().HasColumn(&ModuleMembership{}, "Confirmed")
	return db.Transaction(func(tx *gorm.DB) error {
		if !brandExists {
			if err := tx.Migrator().AddColumn(&BrandMembership{}, "Confirmed"); err != nil {
				return err
			}
		}
		if !moduleExists {
			if err := tx.Migrator().AddColumn(&ModuleMembership{}, "Confirmed"); err != nil {
				return err
			}
		}
		if err := validateBrandConfirmationSchema(tx); err != nil {
			return err
		}
		return tx.Create(&SchemaMigration{Version: brandConfirmationSchemaVersion, AppliedAt: now()}).Error
	})
}
