package core

import (
	"errors"
	"time"

	"gorm.io/gorm"
)

const feishuIdentitySchema = "0027_feishu_employee_identities"

// TrustedEmployeeNumber is populated only by an authorized HR source.
// Neither a login name, an OIDC display claim nor an admin form is evidence.
type TrustedEmployeeNumber struct {
	EmployeeID     string    `gorm:"primaryKey;size:128;not null"`
	EmployeeNumber string    `gorm:"size:64;not null;index:ix_trusted_employee_number"`
	VerifiedAt     time.Time `gorm:"not null"`
	Active         bool      `gorm:"not null"`
}

// ID is the digest of (provider app, employee). The nullable unique claim
// prevents simultaneous successful matches of two employees to one open ID.
type FeishuIdentityState struct {
	ID                    string  `gorm:"primaryKey;size:64;not null"`
	EmployeeID            string  `gorm:"size:128;not null"`
	ProviderApplicationID string  `gorm:"size:128;not null"`
	ProviderKey           *string `gorm:"size:64;uniqueIndex:ux_feishu_identity_provider"`
	NumberKey             string  `gorm:"size:64;not null"`
	BindingID             string  `gorm:"size:36;not null"`
	Status                string  `gorm:"size:24;not null"`
	Revision              int64   `gorm:"not null"`
}

func hasFeishuIdentitySchema(db *gorm.DB) (bool, error) {
	var count int64
	err := db.Model(&SchemaMigration{}).Where("version = ?", feishuIdentitySchema).Count(&count).Error
	return count == 1, err
}

func validateFeishuIdentitySchema(db *gorm.DB) error {
	if err := db.Take(&SchemaMigration{}, "version = ?", taskNotificationRequestSchema).Error; err != nil {
		return errors.New("MIGRATION_LEDGER_INVALID")
	}
	for _, model := range []any{&TrustedEmployeeNumber{}, &FeishuIdentityState{}} {
		stmt := &gorm.Statement{DB: db}
		if err := stmt.Parse(model); err != nil {
			return err
		}
		columns, err := db.Migrator().ColumnTypes(model)
		if err != nil {
			return err
		}
		found := map[string]bool{}
		for _, column := range columns {
			found[column.Name()] = true
			if pk, known := column.PrimaryKey(); known && pk != (stmt.Schema.PrioritizedPrimaryField.DBName == column.Name()) {
				return errors.New("SCHEMA_INCOMPLETE")
			}
		}
		for _, column := range stmt.Schema.DBNames {
			if !found[column] {
				return errors.New("SCHEMA_INCOMPLETE")
			}
		}
	}
	return validateFullColumnUniqueKey(db, "feishu_identity_states", "ux_feishu_identity_provider", "provider_key")
}

func MigrateFeishuEmployeeIdentities(db *gorm.DB) error {
	return withMigrationLock(db, func(conn *gorm.DB) error {
		if err := checkHASchema(conn); err != nil {
			return err
		}
		return conn.Transaction(func(tx *gorm.DB) error {
			present, err := hasFeishuIdentitySchema(tx)
			if err != nil {
				return err
			}
			if present {
				return validateFeishuIdentitySchema(tx)
			}
			if err := tx.Take(&SchemaMigration{}, "version = ?", taskNotificationRequestSchema).Error; err != nil {
				return errors.New("MIGRATION_LEDGER_INVALID")
			}
			if tx.Migrator().HasTable(&TrustedEmployeeNumber{}) || tx.Migrator().HasTable(&FeishuIdentityState{}) {
				return errors.New("MIGRATION_PARTIAL_REQUIRES_REVIEW")
			}
			if err := tx.Migrator().CreateTable(&TrustedEmployeeNumber{}, &FeishuIdentityState{}); err != nil {
				return err
			}
			if err := validateFeishuIdentitySchema(tx); err != nil {
				return err
			}
			return tx.Create(&SchemaMigration{Version: feishuIdentitySchema, AppliedAt: now()}).Error
		})
	})
}
