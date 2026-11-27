package core

import (
	"errors"
	"slices"

	"gorm.io/gorm"
)

const workspaceSchema = "0011_service_task_workspaces"

func validateTaskWorkspaceSchema(db *gorm.DB) error {
	m := db.Migrator()
	for _, column := range []string{"SequenceID", "TaskKey", "OwnerKey", "EmployeeScope", "CreationNonce", "TaskID", "EmployeeID", "IdempotencyKey", "RequestSHA256", "Revision", "Payload", "Summary"} {
		if !m.HasColumn(&serviceTaskWorkspace{}, column) {
			return errors.New("TASK_WORKSPACE_SCHEMA_INCOMPLETE")
		}
	}
	indexes, err := m.GetIndexes(&serviceTaskWorkspace{})
	if err != nil {
		return err
	}
	task, owner, listing := false, false, false
	for _, index := range indexes {
		unique, known := index.Unique()
		switch index.Name() {
		case "ux_task_workspace_task":
			task = known && unique && slices.Equal(index.Columns(), []string{"task_key"})
		case "ux_task_workspace_owner":
			owner = known && unique && slices.Equal(index.Columns(), []string{"owner_key"})
		case "ix_task_workspace_list":
			// The PostgreSQL driver's catalog query does not order compound columns.
			columns := index.Columns()
			listing = len(columns) == 2 && slices.Contains(columns, "employee_scope") && slices.Contains(columns, "sequence_id")
		}
	}
	if !task || !owner || !listing {
		return errors.New("TASK_WORKSPACE_SCHEMA_INCOMPLETE")
	}
	return nil
}

func taskWorkspaceEnrollment(db *gorm.DB) (bool, error) {
	err := db.Take(&SchemaMigration{}, "version = ?", workspaceSchema).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if err := validateTaskWorkspaceSchema(db); err != nil {
		return false, err
	}
	return true, nil
}

func MigrateTaskWorkspaces(db *gorm.DB) error {
	return withMigrationLock(db, func(conn *gorm.DB) error {
		if err := checkHASchema(conn); err != nil {
			return err
		}
		if err := conn.Take(&SchemaMigration{}, "version = ?", bindingSchema).Error; err != nil {
			return errors.New("TASK_BINDING_MIGRATION_REQUIRED")
		}
		return conn.Transaction(migrateTaskWorkspaces)
	})
}

func migrateTaskWorkspaces(tx *gorm.DB) error {
	return installTaskWorkspaceSchema(tx, &serviceTaskWorkspace{}, workspaceSchema, validateTaskWorkspaceSchema)
}
