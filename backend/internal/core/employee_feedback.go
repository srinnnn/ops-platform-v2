package core

import (
	"errors"
	"net/http"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

const feedbackSchema = "0014_employee_feedback"

var feedbackUUID = regexp.MustCompile("^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$")

const feedbackScopeSchema = "0015_employee_feedback_scope"

type employeeFeedback struct {
	FeedbackRecord
	BrandID         string `gorm:"size:128" json:"brand_id,omitempty"`
	ApplicationID   string `gorm:"size:128" json:"application_id,omitempty"`
	BrandName       string `gorm:"size:200" json:"brand_name,omitempty"`
	ApplicationName string `gorm:"size:200" json:"application_name,omitempty"`
}

// FeedbackRecord is the original 0014 table layout.
type FeedbackRecord struct {
	ID        string    `gorm:"primaryKey;size:36" json:"id"`
	Owner     string    `gorm:"size:128;not null;index:idx_feedback_owner_time,priority:1" json:"-"`
	Category  string    `gorm:"size:16;not null" json:"category"`
	Content   string    `gorm:"type:text;not null" json:"content"`
	Status    string    `gorm:"size:16;not null" json:"status"`
	Reply     string    `gorm:"type:text;not null" json:"reply"`
	CreatedAt time.Time `gorm:"precision:6;not null;index:idx_feedback_owner_time,priority:2;index" json:"created_at"`
}

func (FeedbackRecord) TableName() string { return "employee_feedbacks" }

func validateFeedbackSchema(db *gorm.DB) error {
	m := db.Migrator()
	for _, col := range []string{"ID", "Owner", "Category", "Content", "Status", "Reply", "CreatedAt"} {
		if !m.HasColumn(&employeeFeedback{}, col) {
			return errors.New("FEEDBACK_SCHEMA_INCOMPLETE")
		}
	}
	if !m.HasIndex(&employeeFeedback{}, "idx_feedback_owner_time") {
		return errors.New("FEEDBACK_SCHEMA_INCOMPLETE")
	}
	return nil
}
func MigrateEmployeeFeedback(db *gorm.DB) error {
	return withMigrationLock(db, func(conn *gorm.DB) error {
		if err := checkHASchema(conn); err != nil {
			return err
		}
		return conn.Transaction(migrateEmployeeFeedback)
	})
}

func migrateEmployeeFeedback(tx *gorm.DB) error {
	if err := installTaskWorkspaceSchema(tx, &FeedbackRecord{}, feedbackSchema, validateFeedbackSchema); err != nil {
		return err
	}
	return migrateFeedbackScope(tx)
}

var feedbackScopeColumns = []string{"BrandID", "ApplicationID", "BrandName", "ApplicationName"}

func validateFeedbackScope(db *gorm.DB) error {
	for _, name := range feedbackScopeColumns {
		if !db.Migrator().HasColumn(&employeeFeedback{}, name) {
			return errors.New("FEEDBACK_SCOPE_SCHEMA_INCOMPLETE")
		}
	}
	return nil
}
func migrateFeedbackScope(tx *gorm.DB) error {
	err := tx.Take(&SchemaMigration{}, "version = ?", feedbackScopeSchema).Error
	if err == nil {
		return validateFeedbackScope(tx)
	}
	if !errors.Is(err, gorm.ErrRecordNotFound) {
		return err
	}
	m := tx.Migrator()
	for _, name := range feedbackScopeColumns {
		if m.HasColumn(&employeeFeedback{}, name) {
			return errors.New("MIGRATION_PARTIAL_REQUIRES_REVIEW")
		}
	}
	for _, name := range feedbackScopeColumns {
		if err := m.AddColumn(&employeeFeedback{}, name); err != nil {
			return err
		}
	}
	return tx.Create(&SchemaMigration{Version: feedbackScopeSchema, AppliedAt: now()}).Error
}
func feedbackText(s string) bool {
	return s != "" && utf8.RuneCountInString(s) <= 2000 && !strings.ContainsRune(s, 0)
}
func (a *App) registerEmployeeFeedback() {
	a.Auth("GET /api/core/v1/me/feedback/applications", feedbackApplications)
	a.Auth("GET /api/core/v1/me/feedback", feedbackList(false))
	a.Auth("GET /api/core/v1/admin/feedback", feedbackList(true))
	a.Auth("POST /api/core/v1/me/feedback", createFeedback)
	a.Auth("PATCH /api/core/v1/admin/feedback/{id}", updateFeedback)
}
func feedbackApplications(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	if p.Kind != "employee" {
		return nil, fail("PERMISSION_DENIED", 403)
	}
	q := r.URL.Query()
	brand := q.Get("brand_id")
	if len(q) != 1 || len(q["brand_id"]) != 1 || !validID(brand) {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	opened := tx.Model(&BrandApplication{}).Select("application_id").Where("brand_id = ? AND active = ?", brand, true)
	var apps []Application
	if err := tx.Where("active = ? AND id IN (?)", true, opened).Order("name, id").Find(&apps).Error; err != nil {
		return nil, err
	}
	items := []map[string]string{}
	for _, app := range apps {
		if err := authorizeAccess(tx, p, brand, app.ModuleID, app.ID, "view", false); err != nil {
			if isAuthorizationDenial(err) {
				continue
			}
			return nil, err
		}
		items = append(items, map[string]string{"application_id": app.ID, "name": app.Name})
	}
	return map[string]any{"items": items}, nil
}

// feedbackForOwner retains status without disclosing the former scope or reply
// after the owner loses access. Operational failures must fail the request.
func feedbackForOwner(tx *gorm.DB, p Principal, row employeeFeedback) (any, error) {
	if row.BrandID == "" && row.ApplicationID == "" {
		return row, nil
	}
	var employee Employee
	if err := tx.First(&employee, "id = ?", p.EmployeeID).Error; err != nil {
		return nil, err
	}
	if employee.Superadmin {
		return row, nil
	}
	var err error
	if row.BrandID == "" {
		err = fail("PERMISSION_DENIED", 403)
	} else if row.ApplicationID == "" {
		_, err = mgBrandAccess(tx, p, row.BrandID)
	} else {
		var app Application
		err = authorizationLookup(tx.First(&app, "id = ?", row.ApplicationID).Error, "PERMISSION_DENIED", 403)
		if err == nil {
			err = authorizeAccess(tx, p, row.BrandID, app.ModuleID, row.ApplicationID, "view", false)
		}
	}
	if err == nil {
		return row, nil
	}
	if !isAuthorizationDenial(err) {
		return nil, err
	}
	return map[string]any{"id": row.ID, "status": row.Status, "created_at": row.CreatedAt, "scope_redacted": true}, nil
}

func feedbackList(admin bool) coreHandler {
	return func(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
		if p.Kind != "employee" {
			return nil, fail("PERMISSION_DENIED", 403)
		}
		query := tx.Model(&employeeFeedback{})
		params := r.URL.Query()
		if admin {
			if err := requireAdmin(tx, p); err != nil {
				return nil, err
			}
			if values, exists := params["status"]; exists {
				if len(values) != 1 {
					return nil, fail("VALIDATION_ERROR", 422)
				}
				switch values[0] {
				case "new", "reviewing", "resolved":
					query = query.Where("status = ?", values[0])
				default:
					return nil, fail("VALIDATION_ERROR", 422)
				}
			}
		} else {
			query = query.Where("owner = ?", p.EmployeeID)
		}
		cursor := params.Get("cursor")
		if cursor != "" {
			if !feedbackUUID.MatchString(cursor) {
				return nil, fail("VALIDATION_ERROR", 422)
			}
			var prior employeeFeedback
			if err := query.Session(&gorm.Session{}).Take(&prior, "id = ?", cursor).Error; err != nil {
				return nil, authorizationLookup(err, "VALIDATION_ERROR", 422)
			}
			query = query.Where("(created_at < ? OR (created_at = ? AND id < ?))", prior.CreatedAt, prior.CreatedAt, prior.ID)
		}
		rows := []employeeFeedback{}
		if err := query.Order("created_at DESC, id DESC").Limit(51).Find(&rows).Error; err != nil {
			return nil, err
		}
		next := ""
		if len(rows) > 50 {
			rows = rows[:50]
			next = rows[49].ID
		}
		if admin {
			return map[string]any{"items": rows, "next_cursor": next}, nil
		}
		items := make([]any, 0, len(rows))
		for _, row := range rows {
			item, err := feedbackForOwner(tx, p, row)
			if err != nil {
				return nil, err
			}
			items = append(items, item)
		}
		return map[string]any{"items": items, "next_cursor": next}, nil
	}
}
func createFeedback(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	if p.Kind != "employee" {
		return nil, fail("PERMISSION_DENIED", 403)
	}
	var b struct {
		ID, Category, Content string
		BrandID               *string `json:"brand_id"`
		ApplicationID         *string `json:"application_id"`
	}
	if err := decode(r, &b); err != nil {
		return nil, err
	}
	b.Content = strings.TrimSpace(b.Content)
	if !feedbackUUID.MatchString(b.ID) || (b.Category != "problem" && b.Category != "suggestion") || !feedbackText(b.Content) {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	if b.ApplicationID != nil && b.BrandID == nil || b.BrandID != nil && !validID(*b.BrandID) || b.ApplicationID != nil && !validID(*b.ApplicationID) {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	row := employeeFeedback{FeedbackRecord: FeedbackRecord{ID: b.ID, Owner: p.EmployeeID, Category: b.Category, Content: b.Content, Status: "new", CreatedAt: now()}}
	if b.BrandID != nil {
		row.BrandID = *b.BrandID
		if b.ApplicationID != nil {
			row.ApplicationID = *b.ApplicationID
		}
	}
	replay := func(saved employeeFeedback) (any, error) {
		if saved.Owner != row.Owner || saved.Category != row.Category || saved.Content != row.Content || saved.BrandID != row.BrandID || saved.ApplicationID != row.ApplicationID {
			return nil, fail("IDEMPOTENCY_CONFLICT", 409)
		}
		return feedbackForOwner(tx, p, saved)
	}
	var prior employeeFeedback
	err := tx.Take(&prior, "id = ?", b.ID).Error
	if err == nil {
		return replay(prior)
	}
	if !errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, err
	}
	if row.BrandID != "" && row.ApplicationID == "" {
		brand, err := mgBrandAccess(tx, p, row.BrandID)
		if err != nil {
			if isAuthorizationDenial(err) {
				return nil, fail("PERMISSION_DENIED", 403)
			}
			return nil, err
		}
		row.BrandName = brand.Name
	}
	if row.ApplicationID != "" {
		var app Application
		if err := authorizationLookup(tx.Take(&app, "id = ?", row.ApplicationID).Error, "PERMISSION_DENIED", 403); err != nil {
			return nil, err
		}
		if err := authorizeAccess(tx, p, row.BrandID, app.ModuleID, row.ApplicationID, "view", false); err != nil {
			if isAuthorizationDenial(err) {
				return nil, fail("PERMISSION_DENIED", 403)
			}
			return nil, err
		}
		var brand Brand
		if err := tx.Take(&brand, "id = ?", row.BrandID).Error; err != nil {
			return nil, err
		}
		row.BrandName, row.ApplicationName = brand.Name, app.Name
	}
	created := tx.Clauses(clause.OnConflict{DoNothing: true}).Create(&row)
	if created.Error != nil {
		return nil, created.Error
	}
	if created.RowsAffected == 1 {
		if err := audit(tx, p, "feedback.create", row.BrandID, row.ApplicationID, "success", map[string]any{"feedback_id": row.ID}); err != nil {
			return nil, err
		}
	}
	var saved employeeFeedback
	if err := lock(tx).Take(&saved, "id = ?", b.ID).Error; err != nil {
		return nil, err
	}
	return replay(saved)
}
func updateFeedback(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	if err := requireAdmin(tx, p); err != nil {
		return nil, err
	}
	var b struct{ Status, Reply string }
	if err := decode(r, &b); err != nil {
		return nil, err
	}
	b.Reply = strings.TrimSpace(b.Reply)
	id := r.PathValue("id")
	if !feedbackUUID.MatchString(id) || (b.Reply != "" && !feedbackText(b.Reply)) || (b.Status != "reviewing" && b.Status != "resolved") {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	var row employeeFeedback
	if err := lock(tx).Take(&row, "id = ?", id).Error; err != nil {
		return nil, authorizationLookup(err, "FEEDBACK_NOT_FOUND", 404)
	}
	if row.Status == b.Status && row.Reply == b.Reply {
		return row, nil
	}
	if row.Status == "resolved" || row.Status == b.Status {
		return nil, fail("REVISION_CONFLICT", 409)
	}
	result := tx.Model(&row).Where("status = ?", row.Status).Updates(map[string]any{"status": b.Status, "reply": b.Reply})
	if result.Error != nil {
		return nil, result.Error
	}
	if result.RowsAffected != 1 {
		return nil, fail("REVISION_CONFLICT", 409)
	}
	if err := audit(tx, p, "feedback.update", row.BrandID, row.ApplicationID, "success", map[string]any{"feedback_id": row.ID, "status": b.Status}); err != nil {
		return nil, err
	}
	row.Status, row.Reply = b.Status, b.Reply
	return row, nil
}
