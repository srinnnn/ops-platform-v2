package core

import (
	"errors"
	"net/http"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"gorm.io/gorm"
)

const executionDisplayNameSchema = "0024_execution_display_names"

// Display metadata has its own revision; execution coordination is untouched.
type executionDisplayName struct {
	ExecutionID string    `gorm:"primaryKey;size:128" json:"execution_id"`
	DisplayName string    `gorm:"size:360;not null" json:"display_name"`
	Revision    int64     `gorm:"not null" json:"revision"`
	UpdatedAt   time.Time `gorm:"not null" json:"updated_at"`
}

type executionDisplayNameInput struct {
	DisplayName string `json:"display_name"`
}

func normalizeExecutionDisplayName(value string) (string, error) {
	// Reject controls even when TrimSpace would remove them.
	if !utf8.ValidString(value) || strings.IndexFunc(value, unicode.IsControl) >= 0 {
		return "", fail("VALIDATION_ERROR", 422)
	}
	value = strings.TrimSpace(value)
	if n := utf8.RuneCountInString(value); n < 1 || n > 90 {
		return "", fail("VALIDATION_ERROR", 422)
	}
	return value, nil
}

func validateExecutionDisplayNameSchema(db *gorm.DB) error {
	if !db.Migrator().HasTable(&executionDisplayName{}) {
		return fail("EXECUTION_DISPLAY_NAME_SCHEMA_INCOMPLETE", 503)
	}
	for _, field := range []string{"ExecutionID", "DisplayName", "Revision", "UpdatedAt"} {
		if !db.Migrator().HasColumn(&executionDisplayName{}, field) {
			return fail("EXECUTION_DISPLAY_NAME_SCHEMA_INCOMPLETE", 503)
		}
	}
	columns, err := db.Migrator().ColumnTypes(&executionDisplayName{})
	if err != nil {
		return err
	}
	for _, column := range columns {
		if column.Name() == "execution_id" {
			primary, known := column.PrimaryKey()
			if primary && known {
				return nil
			}
		}
	}
	return fail("EXECUTION_DISPLAY_NAME_SCHEMA_INCOMPLETE", 503)
}

func MigrateExecutionDisplayNames(db *gorm.DB) error {
	return withMigrationLock(db, func(conn *gorm.DB) error {
		if err := checkHASchema(conn); err != nil {
			return err
		}
		return conn.Transaction(func(tx *gorm.DB) error {
			err := tx.Take(&SchemaMigration{}, "version = ?", executionDisplayNameSchema).Error
			if err == nil {
				return validateExecutionDisplayNameSchema(tx)
			}
			if !errors.Is(err, gorm.ErrRecordNotFound) {
				return err
			}
			if tx.Migrator().HasTable(&executionDisplayName{}) {
				return fail("EXECUTION_DISPLAY_NAME_SCHEMA_INCOMPLETE", 503)
			}
			if err := tx.Migrator().CreateTable(&executionDisplayName{}); err != nil {
				return err
			}
			if err := validateExecutionDisplayNameSchema(tx); err != nil {
				return err
			}
			return tx.Create(&SchemaMigration{Version: executionDisplayNameSchema, AppliedAt: now()}).Error
		})
	})
}

// A missing optional migration preserves old read contracts; partial installs fail.
func readExecutionDisplayNames(db *gorm.DB, ids []string) (map[string]executionDisplayName, error) {
	// Callers may carry Execution filters; use their transaction and context,
	// without applying execution columns or WHERE clauses to metadata tables.
	db = db.Session(&gorm.Session{NewDB: true})
	result := map[string]executionDisplayName{}
	err := db.Take(&SchemaMigration{}, "version = ?", executionDisplayNameSchema).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		if db.Migrator().HasTable(&executionDisplayName{}) {
			return nil, fail("EXECUTION_DISPLAY_NAME_MIGRATION_REQUIRED", 503)
		}
		return result, nil
	}
	if err != nil {
		return nil, err
	}
	var rows []executionDisplayName
	if err := db.Where("execution_id IN ?", ids).Find(&rows).Error; err != nil {
		return nil, err
	}
	for _, row := range rows {
		result[row.ExecutionID] = row
	}
	return result, nil
}

func (a *App) registerExecutionDisplayNames() {
	a.Auth("GET /api/core/v1/me/executions/{execution_id}/display-name", a.getExecutionDisplayName)
	a.Auth("PUT /api/core/v1/me/executions/{execution_id}/display-name", a.putExecutionDisplayName)
}

func executionDisplayNameOwner(tx *gorm.DB, p Principal, id string) (Execution, Application, error) {
	var ex Execution
	var app Application
	if p.Kind != "employee" {
		return ex, app, fail("PERMISSION_DENIED", 403)
	}
	if !validID(id) {
		return ex, app, fail("VALIDATION_ERROR", 422)
	}
	if _, err := lockWorkflowTemplateActor(tx, p); err != nil {
		return ex, app, err
	}
	if err := authorizationLookup(lock(tx).Take(&ex, "id = ? AND employee_id = ?", id, p.EmployeeID).Error, "RESOURCE_NOT_FOUND", 404); err != nil {
		return ex, app, err
	}
	if err := authorizationLookup(tx.Take(&app, "id = ?", mapString(ex.Envelope, "application_id")).Error, "RESOURCE_NOT_FOUND", 404); err != nil {
		return ex, app, err
	}
	for _, action := range []string{"view", "execute"} {
		if err := authorizeAccess(tx, p, ex.BrandID, app.ModuleID, app.ID, action, false); err != nil {
			return ex, app, err
		}
	}
	return ex, app, nil
}

func (a *App) getExecutionDisplayName(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	ex, _, err := executionDisplayNameOwner(tx, p, r.PathValue("execution_id"))
	if err != nil {
		return nil, err
	}
	var row executionDisplayName
	if err := authorizationLookup(tx.Take(&row, "execution_id = ?", ex.ID).Error, "RESOURCE_NOT_FOUND", 404); err != nil {
		return nil, err
	}
	return row, nil
}

func (a *App) putExecutionDisplayName(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	var input executionDisplayNameInput
	if err := decode(r, &input); err != nil {
		return nil, err
	}
	value, err := normalizeExecutionDisplayName(input.DisplayName)
	if err != nil {
		return nil, err
	}
	input.DisplayName = value
	ex, app, err := executionDisplayNameOwner(tx, p, r.PathValue("execution_id"))
	if err != nil {
		return nil, err
	}
	if err := tx.Take(&SchemaMigration{}, "version = ?", executionDisplayNameSchema).Error; err != nil {
		return nil, fail("EXECUTION_DISPLAY_NAME_MIGRATION_REQUIRED", 503)
	}
	return idem(tx, p, r.Header.Get("Idempotency-Key"), "execution-display-name:update:"+ex.ID, input, func() (any, error) {
		return persistExecutionDisplayName(tx, p, ex, app, value)
	})
}

func persistExecutionDisplayName(tx *gorm.DB, p Principal, ex Execution, app Application, value string) (any, error) {
	var row executionDisplayName
	err := lock(tx).Take(&row, "execution_id = ?", ex.ID).Error
	if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, err
	}
	if err == nil && row.DisplayName == value {
		return row, nil
	}
	if errors.Is(err, gorm.ErrRecordNotFound) {
		row = executionDisplayName{ExecutionID: ex.ID, DisplayName: value, Revision: 1, UpdatedAt: now()}
		if err := tx.Create(&row).Error; err != nil {
			return nil, err
		}
	} else {
		row.DisplayName, row.Revision, row.UpdatedAt = value, row.Revision+1, now()
		if err := tx.Model(&executionDisplayName{}).Where("execution_id = ?", ex.ID).Updates(map[string]any{"display_name": row.DisplayName, "revision": row.Revision, "updated_at": row.UpdatedAt}).Error; err != nil {
			return nil, err
		}
	}
	return row, audit(tx, p, "execution.display-name.update", ex.BrandID, app.ID, "success", map[string]any{"execution_id": ex.ID, "revision": row.Revision})
}
