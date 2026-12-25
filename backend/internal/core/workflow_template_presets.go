package core

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"

	"gorm.io/gorm"
)

const workflowTemplatePresetSchema = "0026_workflow_template_presets"
const workflowPresetMaxBytes = 64 << 10

type workflowPresetColumn struct {
	ColumnIndex *int     `json:"column_index"`
	Values      []string `json:"values"`
}
type workflowPresetFilter struct {
	SheetName  string                 `json:"sheet_name"`
	PriceFlags []string               `json:"price_flags"`
	Columns    []workflowPresetColumn `json:"columns"`
}
type workflowPresetParameters struct {
	ActivityID    string                 `json:"activity_id"`
	Sheets        []string               `json:"sheets"`
	BaselineSheet json.RawMessage        `json:"baseline_sheet,omitempty"`
	Filters       []workflowPresetFilter `json:"filters"`
	ProductSource string                 `json:"product_source"`
}
type workflowPresetHeader struct {
	SheetName   string `json:"sheet_name"`
	ColumnIndex *int   `json:"column_index"`
	Label       string `json:"label"`
}
type workflowTemplatePreset struct {
	Kind          string                   `json:"kind"`
	SchemaVersion int                      `json:"schema_version"`
	Parameters    workflowPresetParameters `json:"parameters"`
	ColumnHeaders []workflowPresetHeader   `json:"column_headers"`
}

// The old 0018 model deliberately ignores Preset. Only 0026 installs this
// nullable column; old creates/inserts keep working before and after upgrade.
type workflowTemplatePresetStorage struct {
	ID     string  `gorm:"primaryKey;size:128"`
	Preset *string `gorm:"type:text"`
}

func (workflowTemplatePresetStorage) TableName() string { return "workflow_templates" }

func validPresetText(value string, max int) bool {
	return utf8.ValidString(value) && value != "" && utf8.RuneCountInString(value) <= max && strings.IndexFunc(value, unicode.IsControl) < 0
}

func validPresetHeader(value string) bool {
	return utf8.ValidString(value) && strings.TrimSpace(value) != "" && utf8.RuneCountInString(value) <= 256 && strings.IndexFunc(value, func(r rune) bool {
		return unicode.IsControl(r) && r != '\t' && r != '\r' && r != '\n'
	}) < 0
}

var workflowPresetActivity = regexp.MustCompile(`^P[0-9]{1,79}$`)

func uniquePresetStrings(values []string, min, max int, valid func(string) bool) bool {
	if values == nil || len(values) < min || len(values) > max {
		return false
	}
	seen := map[string]bool{}
	for _, value := range values {
		if !valid(value) || seen[value] {
			return false
		}
		seen[value] = true
	}
	return true
}

// Reject duplicate JSON keys too: silently choosing one would make the saved
// intent ambiguous. This walks JSON tokens, never interprets commands or paths.
func uniquePresetJSON(raw []byte) bool {
	d := json.NewDecoder(bytes.NewReader(raw))
	var value func() bool
	value = func() bool {
		t, err := d.Token()
		if err != nil {
			return false
		}
		delim, ok := t.(json.Delim)
		if !ok {
			return true
		}
		if delim == '{' {
			seen := map[string]bool{}
			for d.More() {
				key, err := d.Token()
				if err != nil {
					return false
				}
				name, ok := key.(string)
				if !ok || seen[name] {
					return false
				}
				seen[name] = true
				if !value() {
					return false
				}
			}
			end, err := d.Token()
			return err == nil && end == json.Delim('}')
		}
		if delim == '[' {
			for d.More() {
				if !value() {
					return false
				}
			}
			end, err := d.Token()
			return err == nil && end == json.Delim(']')
		}
		return false
	}
	if !value() {
		return false
	}
	_, err := d.Token()
	return err == io.EOF
}

func parseWorkflowTemplatePreset(raw []byte, brand, module, application string) (*workflowTemplatePreset, error) {
	bad := func() (*workflowTemplatePreset, error) { return nil, fail("VALIDATION_ERROR", 422) }
	if len(raw) == 0 {
		return nil, nil
	}
	if len(raw) > workflowPresetMaxBytes || !utf8.Valid(raw) {
		return bad()
	}
	if bytes.Equal(bytes.TrimSpace(raw), []byte("null")) {
		return nil, nil
	}
	if !uniquePresetJSON(raw) ||
		module != "P4" || application != reviewProfiles["primary"].ApplicationID ||
		(brand != reviewProfiles["primary"].BrandID && brand != reviewProfiles["partner"].BrandID) {
		return bad()
	}
	var preset workflowTemplatePreset
	d := json.NewDecoder(bytes.NewReader(raw))
	d.DisallowUnknownFields()
	if d.Decode(&preset) != nil || preset.Kind != "paired-review" || preset.SchemaVersion != 1 {
		return bad()
	}
	p := &preset.Parameters
	text := func(v string) bool { return validPresetText(v, 2048) }
	sheet := func(v string) bool { return validPresetText(v, 31) }
	if !workflowPresetActivity.MatchString(p.ActivityID) || !uniquePresetStrings(p.Sheets, 1, 255, sheet) ||
		(p.ProductSource != "DATA_QUERY" && p.ProductSource != "PAGE") || p.Filters == nil || preset.ColumnHeaders == nil {
		return bad()
	}
	sheets := map[string]bool{}
	for _, name := range p.Sheets {
		sheets[name] = true
	}
	if len(p.BaselineSheet) != 0 {
		var baseline *string
		if json.Unmarshal(p.BaselineSheet, &baseline) != nil {
			return bad()
		}
		if baseline == nil {
			// Presence is part of the saved intent. The Portal journal compares
			// the exact parameters; explicit null must not disappear on read.
			p.BaselineSheet = json.RawMessage("null")
		} else {
			if !sheet(*baseline) || sheets[*baseline] {
				return bad()
			}
			sheets[*baseline] = true
			p.BaselineSheet, _ = json.Marshal(*baseline)
		}
	}
	type location struct {
		sheet  string
		column int
	}
	columns := map[location]bool{}
	filtered := map[string]bool{}
	for _, f := range p.Filters {
		if !sheets[f.SheetName] || filtered[f.SheetName] || f.Columns == nil || len(f.Columns) > 30 ||
			!uniquePresetStrings(f.PriceFlags, 0, 100, func(v string) bool { return text(v) && strings.TrimSpace(v) == v }) {
			return bad()
		}
		filtered[f.SheetName] = true
		for _, c := range f.Columns {
			if c.ColumnIndex == nil || *c.ColumnIndex < 0 || *c.ColumnIndex > 9007199254740991 {
				return bad()
			}
			key := location{f.SheetName, *c.ColumnIndex}
			if columns[key] {
				return bad()
			}
			columns[key] = true
			if !uniquePresetStrings(c.Values, 1, 20000, func(v string) bool {
				return text(v) && (strings.HasPrefix(v, "s:") || strings.HasPrefix(v, "n:") || strings.HasPrefix(v, "d:") || strings.HasPrefix(v, "b:") || strings.HasPrefix(v, "null:"))
			}) {
				return bad()
			}
		}
	}
	if len(preset.ColumnHeaders) != len(columns) {
		return bad()
	}
	headers := map[location]bool{}
	for _, h := range preset.ColumnHeaders {
		if h.ColumnIndex == nil || !validPresetHeader(h.Label) {
			return bad()
		}
		key := location{h.SheetName, *h.ColumnIndex}
		if !columns[key] || headers[key] {
			return bad()
		}
		headers[key] = true
	}
	// This is the persisted canonical intent, also used by the original idem.
	encoded, err := json.Marshal(preset)
	if err != nil || len(encoded) > workflowPresetMaxBytes {
		return bad()
	}
	return &preset, nil
}

func validateWorkflowTemplatePresetSchema(db *gorm.DB) error {
	if err := validateWorkflowTemplateSchema(db); err != nil {
		return err
	}
	if err := db.Take(&SchemaMigration{}, "version = ?", workflowTemplateSchema).Error; err != nil {
		return fail("WORKFLOW_TEMPLATE_PRESET_SCHEMA_INCOMPLETE", 503)
	}
	columns, err := db.Migrator().ColumnTypes(&workflowTemplatePresetStorage{})
	if err != nil {
		return err
	}
	primary, preset := false, false
	for _, c := range columns {
		if c.Name() == "id" {
			value, known := c.PrimaryKey()
			primary = known && value
		}
		if c.Name() == "preset" {
			nullable, known := c.Nullable()
			preset = known && nullable && strings.EqualFold(c.DatabaseTypeName(), "text")
		}
	}
	if primary && preset {
		return nil
	}
	return fail("WORKFLOW_TEMPLATE_PRESET_SCHEMA_INCOMPLETE", 503)
}

func workflowTemplatePresetInstalled(db *gorm.DB) (bool, error) {
	err := db.Take(&SchemaMigration{}, "version = ?", workflowTemplatePresetSchema).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		if db.Migrator().HasColumn(&workflowTemplatePresetStorage{}, "Preset") {
			return false, fail("WORKFLOW_TEMPLATE_PRESET_MIGRATION_REQUIRED", 503)
		}
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return true, validateWorkflowTemplatePresetSchema(db)
}

func MigrateWorkflowTemplatePresets(db *gorm.DB) error {
	return withMigrationLock(db, func(conn *gorm.DB) error {
		if err := checkHASchema(conn); err != nil {
			return err
		}
		return conn.Transaction(func(tx *gorm.DB) error {
			installed, err := workflowTemplatePresetInstalled(tx)
			if err != nil {
				return err
			}
			if installed {
				return nil
			}
			if err := validateWorkflowTemplateSchema(tx); err != nil {
				return err
			}
			if err := tx.Take(&SchemaMigration{}, "version = ?", workflowTemplateSchema).Error; err != nil {
				return fail("WORKFLOW_TEMPLATE_MIGRATION_REQUIRED", 503)
			}
			if err := tx.Migrator().AddColumn(&workflowTemplatePresetStorage{}, "Preset"); err != nil {
				return err
			}
			if err := validateWorkflowTemplatePresetSchema(tx); err != nil {
				return err
			}
			return tx.Create(&SchemaMigration{Version: workflowTemplatePresetSchema, AppliedAt: now()}).Error
		})
	})
}

func readWorkflowTemplatePresets(tx *gorm.DB, items []workflowTemplate) error {
	db := tx.Session(&gorm.Session{NewDB: true})
	installed, err := workflowTemplatePresetInstalled(db)
	if err != nil || !installed || len(items) == 0 {
		return err
	}
	ids := make([]string, 0, len(items))
	for _, item := range items {
		ids = append(ids, item.ID)
	}
	var rows []workflowTemplatePresetStorage
	if err := db.Select("id", "preset").Where("id IN ?", ids).Find(&rows).Error; err != nil {
		return err
	}
	if len(rows) != len(items) {
		return fail("DEPENDENCY_UNAVAILABLE", 503)
	}
	values := map[string]*string{}
	for _, row := range rows {
		values[row.ID] = row.Preset
	}
	for i := range items {
		if raw := values[items[i].ID]; raw != nil {
			preset, err := parseWorkflowTemplatePreset([]byte(*raw), items[i].BrandID, items[i].ModuleID, items[i].ApplicationID)
			if err != nil || preset == nil {
				return fail("DEPENDENCY_UNAVAILABLE", 503)
			}
			items[i].Preset = preset
		}
	}
	return nil
}

func workflowTemplateUsability(tx *gorm.DB, p Principal, item workflowTemplate) (bool, error) {
	err := authorizeAccess(tx, p, item.BrandID, item.ModuleID, item.ApplicationID, "view", false)
	if err == nil {
		err = authorizeWorkbenchUse(tx, p, item.BrandID, item.ModuleID, item.ApplicationID)
		if err == nil && item.Preset != nil {
			err = authorizeAccess(tx, p, item.BrandID, item.ModuleID, item.ApplicationID, "file.upload", false)
		}
		if err == nil {
			return !item.Archived, nil
		}
		if isAuthorizationDenial(err) {
			return false, nil
		}
		return false, err
	}
	if !isAuthorizationDenial(err) {
		return false, err
	}
	return false, authorize(tx, p, item.BrandID, item.ModuleID, item.ApplicationID, "view")
}

type workflowTemplateView struct {
	workflowTemplate
	CanUse bool `json:"can_use"`
}

func currentWorkflowTemplate(tx *gorm.DB, p Principal, id string, ownCreation bool) (workflowTemplateView, error) {
	var item workflowTemplate
	query := tx.Where("id = ?", id)
	if ownCreation {
		query = query.Where("owner = ?", p.EmployeeID)
	} else {
		query = query.Where("visibility = ? OR (visibility = ? AND owner = ?)", "company", "personal", p.EmployeeID)
	}
	if err := query.Select(workflowTemplateColumns).Take(&item).Error; err != nil {
		return workflowTemplateView{}, authorizationLookup(err, "RESOURCE_NOT_FOUND", 404)
	}
	// Check visibility before reading preset contents; re-evaluate use rights
	// below once the optional immutable saved intent is available.
	if _, err := workflowTemplateUsability(tx, p, item); err != nil {
		return workflowTemplateView{}, err
	}
	items := []workflowTemplate{item}
	if err := readWorkflowTemplatePresets(tx, items); err != nil {
		return workflowTemplateView{}, err
	}
	canUse, err := workflowTemplateUsability(tx, p, items[0])
	return workflowTemplateView{items[0], canUse}, err
}

func readWorkflowTemplate(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	id := r.PathValue("template_id")
	if !validID(id) || r.URL.RawQuery != "" {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	return currentWorkflowTemplate(tx, p, id, false)
}

func readWorkflowTemplateSubmission(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	key := r.PathValue("idempotency_key")
	if !validID(key) || r.URL.RawQuery != "" {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	var record IdempotencyRecord
	err := tx.Take(&record, "key_hash = ?", digest([]any{p.Kind, p.Subject, "workflow-template:create", key})).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return map[string]any{"status": "NOT_FOUND", "template": nil}, nil
	}
	if err != nil {
		return nil, err
	}
	var original struct {
		ID string `json:"template_id"`
	}
	if json.Unmarshal([]byte(record.Response), &original) != nil || !validID(original.ID) {
		return nil, fail("DEPENDENCY_UNAVAILABLE", 503)
	}
	item, err := currentWorkflowTemplate(tx, p, original.ID, true)
	if err != nil {
		return nil, err
	}
	return map[string]any{"status": "FOUND", "template": item}, nil
}
