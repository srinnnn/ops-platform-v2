package core

import (
	"errors"
	"gorm.io/gorm"
	"strings"
)

const employeeDeviceBindingSchema = "0025_employee_device_bindings"

func validateEmployeeDeviceBindingSchema(db *gorm.DB) error {
	m := db.Migrator()
	for _, field := range []string{"ID", "EmployeeID", "LoginHash", "Challenge", "DeviceName", "ResourceID", "Generation", "CredentialHash", "RuntimeVersion", "ApprovedAt", "RedeemBy", "ExpiresAt", "RedeemedAt", "Revoked", "Revision"} {
		if !m.HasColumn(&employeeDeviceBinding{}, field) {
			return errors.New("EMPLOYEE_DEVICE_SCHEMA_INCOMPLETE")
		}
	}
	columns, err := m.ColumnTypes(&employeeDeviceBinding{})
	if err != nil {
		return err
	}
	primary := false
	for _, column := range columns {
		if column.Name() == "id" {
			key, known := column.PrimaryKey()
			primary = key && known
		}
	}
	if !primary {
		return errors.New("EMPLOYEE_DEVICE_SCHEMA_INCOMPLETE")
	}
	indexes, err := m.GetIndexes(&employeeDeviceBinding{})
	if err != nil {
		return err
	}
	for name, column := range map[string]string{"ux_employee_device_challenge": "challenge", "ux_employee_device_resource": "resource_id", "ux_employee_device_credential": "credential_hash"} {
		found := false
		for _, index := range indexes {
			unique, known := index.Unique()
			cols := index.Columns()
			if index.Name() == name && known && unique && len(cols) == 1 && strings.EqualFold(cols[0], column) {
				found = true
			}
		}
		if !found {
			return errors.New("EMPLOYEE_DEVICE_SCHEMA_INCOMPLETE")
		}
	}
	return nil
}

// Explicit additive migration. Disabling device access never drops its history.
func MigrateEmployeeDeviceBindings(db *gorm.DB) error {
	return withMigrationLock(db, func(conn *gorm.DB) error {
		if err := checkHASchema(conn); err != nil {
			return err
		}
		return conn.Transaction(func(tx *gorm.DB) error {
			var ledger SchemaMigration
			err := tx.Take(&ledger, "version = ?", employeeDeviceBindingSchema).Error
			if err == nil {
				return validateEmployeeDeviceBindingSchema(tx)
			}
			if !errors.Is(err, gorm.ErrRecordNotFound) {
				return err
			}
			if tx.Migrator().HasTable(&employeeDeviceBinding{}) {
				return errors.New("EMPLOYEE_DEVICE_SCHEMA_INCOMPLETE")
			}
			if err := tx.Migrator().CreateTable(&employeeDeviceBinding{}); err != nil {
				return err
			}
			if err := validateEmployeeDeviceBindingSchema(tx); err != nil {
				return err
			}
			return tx.Create(&SchemaMigration{Version: employeeDeviceBindingSchema}).Error
		})
	})
}

func (a *App) validateEmployeeDeviceRuntime() error {
	if !a.Config.EmployeeDeviceBindings {
		return nil
	}
	if err := a.DB.Take(&SchemaMigration{}, "version = ?", employeeDeviceBindingSchema).Error; err != nil {
		return errors.New("EMPLOYEE_DEVICE_MIGRATION_REQUIRED")
	}
	return validateEmployeeDeviceBindingSchema(a.DB)
}
