package core

import (
	"errors"
	"gorm.io/gorm"
)

func validateTaskBindingSchema(db *gorm.DB) error {
	m := db.Migrator()
	for _, column := range []string{"ID", "ServiceID", "ModuleID", "BrandID", "ApplicationID", "TaskID", "Report", "EmployeeID", "ExecutionID", "Revision", "ExpiresAt", "Revoked"} {
		if !m.HasColumn(&serviceTaskBinding{}, column) {
			return errors.New("TASK_BINDING_SCHEMA_INCOMPLETE")
		}
	}
	columns, err := m.ColumnTypes(&serviceTaskBinding{})
	if err != nil {
		return err
	}
	count := 0
	for _, column := range columns {
		if yes, known := column.PrimaryKey(); known && yes {
			if column.Name() != "id" {
				return errors.New("TASK_BINDING_SCHEMA_INCOMPLETE")
			}
			count++
		}
	}
	if count != 1 {
		return errors.New("TASK_BINDING_SCHEMA_INCOMPLETE")
	}
	return nil
}

func MigrateTaskBindings(db *gorm.DB) error {
	return withMigrationLock(db, func(conn *gorm.DB) error {
		if err := checkHASchema(conn); err != nil {
			return err
		}
		return conn.Transaction(func(tx *gorm.DB) error {
			if err := migrateTaskBindings(tx); err != nil {
				return err
			}
			return installTaskWorkspaceSchema(tx, &reviewSchedule{}, scheduleSchema, validateScheduleSchema)
		})
	})
}

func migrateTaskBindings(tx *gorm.DB) error {
	return installTaskWorkspaceSchema(tx, &serviceTaskBinding{}, bindingSchema, validateTaskBindingSchema)
}

func taskWorkspaceMigrationStatus(db *gorm.DB, model any, version string, validate func(*gorm.DB) error) (bool, error) {
	err := db.Take(&SchemaMigration{}, "version = ?", version).Error
	if err == nil {
		return true, validate(db)
	}
	if !errors.Is(err, gorm.ErrRecordNotFound) {
		return false, err
	}
	if db.Migrator().HasTable(model) {
		return false, errors.New("MIGRATION_PARTIAL_REQUIRES_REVIEW")
	}
	return false, nil
}

func installTaskWorkspaceSchema(tx *gorm.DB, model any, version string, validate func(*gorm.DB) error) error {
	ready, err := taskWorkspaceMigrationStatus(tx, model, version, validate)
	if err != nil || ready {
		return err
	}
	if tx.Dialector.Name() == "mysql" {
		tx = tx.Set("gorm:table_options", "ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin").Session(&gorm.Session{})
	}
	if err := tx.Migrator().CreateTable(model); err != nil {
		return err
	}
	if err := validate(tx); err != nil {
		return err
	}
	return tx.Create(&SchemaMigration{Version: version, AppliedAt: now()}).Error
}
func checkBindingEnrollment(c Config, db *gorm.DB) error {
	if c.HistoricalReviewAccess != nil {
		ready, err := taskWorkspaceMigrationStatus(db, &serviceTaskBinding{}, bindingSchema, validateTaskBindingSchema)
		if err != nil {
			return err
		}
		if !ready {
			return errors.New("TASK_BINDING_MIGRATION_REQUIRED")
		}
		return nil
	}
	if c.SharedWorkload == nil || c.SharedWorkload.VerifierRef == "" {
		return nil
	}
	var entry SchemaMigration
	if err := db.Take(&entry, "version = ?", bindingSchema).Error; err != nil {
		return errors.New("TASK_BINDING_MIGRATION_REQUIRED")
	}
	if err := validateTaskBindingSchema(db); err != nil {
		return err
	}
	if c.SharedWorkload.WorkspaceEnabled() {
		ready, err := taskWorkspaceEnrollment(db)
		if err != nil {
			return err
		}
		if !ready {
			return errors.New("TASK_WORKSPACE_MIGRATION_REQUIRED")
		}
	}
	return nil
}
