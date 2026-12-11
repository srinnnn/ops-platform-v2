package core

import (
	"encoding/json"
	"net/http"
	"net/url"
	"strings"
	"time"
	"unicode/utf8"

	"gorm.io/gorm"
)

const workflowTemplateSchema = "0018_workflow_templates"

// Keep the PostgreSQL result shape stable when the explicit optional migration
// adds a column. SELECT * would invalidate a previously prepared read.
var workflowTemplateColumns = []string{"id", "owner", "visibility", "brand_id", "module_id", "application_id", "name", "description", "archived", "revision", "created_at"}

type workflowTemplate struct {
	ID            string                  `gorm:"primaryKey;size:128" json:"template_id"`
	Owner         string                  `gorm:"size:128;not null" json:"-"`
	Visibility    string                  `gorm:"size:16;not null" json:"scope"`
	BrandID       string                  `gorm:"size:128;not null;index:idx_workflow_templates_brand,priority:1" json:"brand_id"`
	ModuleID      string                  `gorm:"size:2;not null" json:"module_id"`
	ApplicationID string                  `gorm:"size:128;not null;index:idx_workflow_templates_brand,priority:2" json:"application_id"`
	Name          string                  `gorm:"size:60;not null" json:"name"`
	Description   string                  `gorm:"type:text;not null" json:"description"`
	Archived      bool                    `gorm:"not null;index:idx_workflow_templates_brand,priority:3" json:"archived"`
	Revision      int64                   `gorm:"not null" json:"revision"`
	CreatedAt     time.Time               `gorm:"not null" json:"created_at"`
	Preset        *workflowTemplatePreset `gorm:"-" json:"preset,omitempty"`
}

func validateWorkflowTemplateSchema(db *gorm.DB) error {
	m := db.Migrator()
	for _, field := range []string{"ID", "Owner", "Visibility", "BrandID", "ModuleID", "ApplicationID", "Name", "Description", "Archived", "Revision", "CreatedAt"} {
		if !m.HasColumn(&workflowTemplate{}, field) {
			return fail("WORKFLOW_TEMPLATE_SCHEMA_INCOMPLETE", 503)
		}
	}
	if !m.HasIndex(&workflowTemplate{}, "idx_workflow_templates_brand") {
		return fail("WORKFLOW_TEMPLATE_SCHEMA_INCOMPLETE", 503)
	}
	return nil
}

// MigrateWorkflowTemplates is invoked by the explicit migration command.
func MigrateWorkflowTemplates(db *gorm.DB) error {
	return withMigrationLock(db, func(conn *gorm.DB) error {
		if err := checkHASchema(conn); err != nil {
			return err
		}
		return conn.Transaction(func(tx *gorm.DB) error {
			return installTaskWorkspaceSchema(tx, &workflowTemplate{}, workflowTemplateSchema, validateWorkflowTemplateSchema)
		})
	})
}

func (a *App) registerWorkflowTemplates() {
	a.Auth("GET /api/core/v1/me/workflow-templates", workflowTemplateHandler(a.listWorkflowTemplates))
	a.Auth("GET /api/core/v1/me/workflow-templates/{template_id}", workflowTemplateHandler(readWorkflowTemplate))
	a.Auth("POST /api/core/v1/me/workflow-templates", workflowTemplateHandler(createWorkflowTemplate))
	a.Auth("GET /api/core/v1/me/workflow-template-submissions/{idempotency_key}", workflowTemplateHandler(readWorkflowTemplateSubmission))
	a.Auth("POST /api/core/v1/me/workflow-templates/{template_id}/archives", workflowTemplateHandler(archiveWorkflowTemplate))
}

func workflowTemplateHandler(handler coreHandler) coreHandler {
	return func(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
		if p.Kind != "employee" {
			return nil, fail("PERMISSION_DENIED", 403)
		}
		var version SchemaMigration
		if err := tx.Select("version").Take(&version, "version = ?", workflowTemplateSchema).Error; err != nil {
			return nil, authorizationLookup(err, "DEPENDENCY_UNAVAILABLE", 503)
		}
		return handler(tx, r, p)
	}
}

func (a *App) listWorkflowTemplates(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	params, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	for key, values := range params {
		if len(values) != 1 || (key != "brand_id" && key != "application_id" && key != "scope" && key != "limit" && key != "cursor") {
			return nil, fail("VALIDATION_ERROR", 422)
		}
	}
	brand, application, scope := params.Get("brand_id"), params.Get("application_id"), params.Get("scope")
	if (params.Has("brand_id") && !validID(brand)) || (params.Has("application_id") && !validID(application)) || (params.Has("scope") && scope != "personal" && scope != "company") {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	query := tx.Where("archived = ? AND (visibility = ? OR (visibility = ? AND owner = ?))", false, "company", "personal", p.EmployeeID)
	if brand != "" {
		if _, err := mgBrandAccess(tx, p, brand); err != nil {
			return nil, err
		}
		query = query.Where("brand_id = ?", brand)
	}
	if application != "" {
		query = query.Where("application_id = ?", application)
	}
	if scope != "" {
		query = query.Where("visibility = ?", scope)
	}
	var candidates []workflowTemplate
	if err := query.Select(workflowTemplateColumns).Order("created_at DESC, id DESC").Find(&candidates).Error; err != nil {
		return nil, err
	}
	if err := readWorkflowTemplatePresets(tx, candidates); err != nil {
		return nil, err
	}
	type listedTemplate struct {
		workflowTemplate
		CanUse bool `json:"can_use"`
	}
	type templateAccess struct{ visible, usable bool }
	items := make([]listedTemplate, 0, len(candidates))
	type applicationScope struct {
		brand, module, application string
		preset                     bool
	}
	accessByScope := make(map[applicationScope]templateAccess)
	for _, item := range candidates {
		key := applicationScope{item.BrandID, item.ModuleID, item.ApplicationID, item.Preset != nil}
		access, cached := accessByScope[key]
		if !cached {
			err := authorizeAccess(tx, p, item.BrandID, item.ModuleID, item.ApplicationID, "view", false)
			if err == nil {
				access.visible = true
				err = authorizeWorkbenchUse(tx, p, item.BrandID, item.ModuleID, item.ApplicationID)
				if err == nil && item.Preset != nil {
					err = authorizeAccess(tx, p, item.BrandID, item.ModuleID, item.ApplicationID, "file.upload", false)
				}
				access.usable = err == nil
			} else if isAuthorizationDenial(err) {
				// Administrative inspection can expose a template without employee use rights.
				err = authorize(tx, p, item.BrandID, item.ModuleID, item.ApplicationID, "view")
				access.visible = err == nil
			}
			if err != nil && !isAuthorizationDenial(err) {
				return nil, err
			}
			accessByScope[key] = access
		}
		if access.visible {
			items = append(items, listedTemplate{item, access.usable})
		}
	}
	return a.mgPage(r, p, digest([]string{"workflow_templates", brand, application, scope}), items)
}

func lockWorkflowTemplateActor(tx *gorm.DB, p Principal) (Employee, error) {
	var employee Employee
	err := lock(tx).Select("id", "status", "superadmin").Take(&employee, "id = ?", p.EmployeeID).Error
	if err != nil {
		return employee, authorizationLookup(err, "PERMISSION_DENIED", 403)
	}
	if employee.Status != "ACTIVE" {
		return employee, fail("PERMISSION_DENIED", 403)
	}
	return employee, nil
}

func createWorkflowTemplate(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	var input struct {
		Name          string          `json:"name"`
		Description   string          `json:"description"`
		Scope         string          `json:"scope"`
		BrandID       string          `json:"brand_id"`
		ApplicationID string          `json:"application_id"`
		Preset        json.RawMessage `json:"preset,omitempty"`
	}
	if err := decode(r, &input); err != nil {
		return nil, err
	}
	input.Name, input.Description = strings.TrimSpace(input.Name), strings.TrimSpace(input.Description)
	if input.Scope == "" {
		input.Scope = "personal"
	}
	if input.Name == "" || utf8.RuneCountInString(input.Name) > 60 || utf8.RuneCountInString(input.Description) > 500 ||
		strings.ContainsRune(input.Name+input.Description, 0) || !validID(input.BrandID) || !validID(input.ApplicationID) ||
		(input.Scope != "personal" && input.Scope != "company") {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	actor, err := lockWorkflowTemplateActor(tx, p)
	if err != nil {
		return nil, err
	}
	if input.Scope == "company" && !actor.Superadmin {
		return nil, fail("PERMISSION_DENIED", 403)
	}
	var app Application
	if err := authorizationLookup(tx.Select("module_id").Take(&app, "id = ?", input.ApplicationID).Error, "BRAND_NOT_ENABLED", 403); err != nil {
		return nil, err
	}
	if err := authorize(tx, p, input.BrandID, app.ModuleID, input.ApplicationID, "view"); err != nil {
		return nil, err
	}
	preset, err := parseWorkflowTemplatePreset(input.Preset, input.BrandID, app.ModuleID, input.ApplicationID)
	if err != nil {
		return nil, err
	}
	input.Preset = nil
	if preset != nil {
		installed, err := workflowTemplatePresetInstalled(tx)
		if err != nil {
			return nil, err
		}
		if !installed {
			return nil, fail("WORKFLOW_TEMPLATE_PRESET_MIGRATION_REQUIRED", 503)
		}
		input.Preset, err = json.Marshal(preset)
		if err != nil {
			return nil, err
		}
	}
	return idem(tx, p, r.Header.Get("Idempotency-Key"), "workflow-template:create", input, func() (any, error) {
		item := workflowTemplate{ID: newID(), Owner: p.EmployeeID, Visibility: input.Scope, BrandID: input.BrandID,
			ModuleID: app.ModuleID, ApplicationID: input.ApplicationID, Name: input.Name, Description: input.Description, Revision: 1, CreatedAt: now()}
		if err := tx.Create(&item).Error; err != nil {
			return nil, err
		}
		if preset != nil {
			result := tx.Model(&workflowTemplatePresetStorage{}).Where("id = ?", item.ID).Update("preset", string(input.Preset))
			if result.Error != nil {
				return nil, result.Error
			}
			if result.RowsAffected != 1 {
				return nil, fail("DEPENDENCY_UNAVAILABLE", 503)
			}
			item.Preset = preset
		}
		return item, audit(tx, p, "workflow-template.create", item.BrandID, item.ApplicationID, "success", map[string]any{"template_id": item.ID, "scope": item.Visibility})
	})
}

func archiveWorkflowTemplate(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	var input struct {
		ExpectedRevision int64 `json:"expected_revision"`
	}
	if err := decode(r, &input); err != nil {
		return nil, err
	}
	id := r.PathValue("template_id")
	if !validID(id) || input.ExpectedRevision < 1 {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	actor, err := lockWorkflowTemplateActor(tx, p)
	if err != nil {
		return nil, err
	}
	query := lock(tx).Where("id = ?", id)
	if actor.Superadmin {
		query = query.Where("visibility = ? OR (visibility = ? AND owner = ?)", "company", "personal", actor.ID)
	} else {
		query = query.Where("visibility = ? AND owner = ?", "personal", actor.ID)
	}
	var item workflowTemplate
	if err := authorizationLookup(query.Select(workflowTemplateColumns).Take(&item).Error, "RESOURCE_NOT_FOUND", 404); err != nil {
		return nil, err
	}
	return idem(tx, p, r.Header.Get("Idempotency-Key"), "workflow-template:archive:"+id, input, func() (any, error) {
		if item.Archived {
			return nil, fail("WORKFLOW_TEMPLATE_ARCHIVED", 409)
		}
		if err := revision(item.Revision, input.ExpectedRevision); err != nil {
			return nil, err
		}
		update := tx.Model(&workflowTemplate{}).Where("id = ? AND revision = ? AND archived = ?", id, input.ExpectedRevision, false).
			Updates(map[string]any{"archived": true, "revision": item.Revision + 1})
		if update.Error != nil {
			return nil, update.Error
		}
		if update.RowsAffected != 1 {
			return nil, fail("VERSION_CONFLICT", 409)
		}
		out := map[string]any{"template_id": id, "archived": true, "revision": item.Revision + 1}
		return out, audit(tx, p, "workflow-template.archive", item.BrandID, item.ApplicationID, "success", map[string]any{"template_id": id, "scope": item.Visibility})
	})
}
