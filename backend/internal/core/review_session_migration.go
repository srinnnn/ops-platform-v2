package core

import (
	"errors"
	"slices"

	"gorm.io/gorm"
)

func validateReviewSessionSchema(db *gorm.DB) error {
	m := db.Migrator()
	for _, column := range []string{"Challenge", "LoginHash", "EmployeeID", "BrandID", "ApplicationID", "TaskID", "ExecutionID", "ResourceID", "CredentialHash", "RedeemBy", "ExpiresAt"} {
		if !m.HasColumn(&reviewSessionGrant{}, column) {
			return errors.New("REVIEW_SESSION_SCHEMA_INCOMPLETE")
		}
	}
	columns, err := m.ColumnTypes(&reviewSessionGrant{})
	if err != nil {
		return err
	}
	primaryColumns := 0
	for _, column := range columns {
		if yes, known := column.PrimaryKey(); yes && known {
			primaryColumns++
			if column.Name() != "challenge" {
				return errors.New("REVIEW_SESSION_SCHEMA_INCOMPLETE")
			}
		}
	}
	if primaryColumns != 1 {
		return errors.New("REVIEW_SESSION_SCHEMA_INCOMPLETE")
	}
	indexes, err := m.GetIndexes(&reviewSessionGrant{})
	if err != nil {
		return err
	}
	for _, index := range indexes {
		unique, known := index.Unique()
		if index.Name() == "ux_review_session_credential" && unique && known &&
			slices.Equal(index.Columns(), []string{"credential_hash"}) {
			return nil
		}
	}
	return errors.New("REVIEW_SESSION_SCHEMA_INCOMPLETE")
}

// MigrateReviewSessions is an explicit extension of the existing schema ledger.
func MigrateReviewSessions(db *gorm.DB) error {
	return withMigrationLock(db, func(conn *gorm.DB) error {
		if err := checkHASchema(conn); err != nil {
			return err
		}
		if err := conn.Take(&SchemaMigration{}, "version = ?", bindingSchema).Error; err != nil {
			return errors.New("TASK_BINDING_MIGRATION_REQUIRED")
		}
		return conn.Transaction(func(tx *gorm.DB) error {
			return installTaskWorkspaceSchema(tx, &reviewSessionGrant{}, reviewSessionSchema, validateReviewSessionSchema)
		})
	})
}
