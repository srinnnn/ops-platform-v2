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

type employeeFeedback struct {
	ID        string    `gorm:"primaryKey;size:36" json:"id"`
	Owner     string    `gorm:"size:128;not null;index:idx_feedback_owner_time,priority:1" json:"-"`
	Category  string    `gorm:"size:16;not null" json:"category"`
	Content   string    `gorm:"type:text;not null" json:"content"`
	Status    string    `gorm:"size:16;not null" json:"status"`
	Reply     string    `gorm:"type:text;not null" json:"reply"`
	CreatedAt time.Time `gorm:"precision:6;not null;index:idx_feedback_owner_time,priority:2;index" json:"created_at"`
}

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
		return conn.Transaction(func(tx *gorm.DB) error {
			return installTaskWorkspaceSchema(tx, &employeeFeedback{}, feedbackSchema, validateFeedbackSchema)
		})
	})
}
func feedbackText(s string) bool {
	return s != "" && utf8.RuneCountInString(s) <= 2000 && !strings.ContainsRune(s, 0)
}
func (a *App) registerEmployeeFeedback() {
	a.Auth("GET /api/core/v1/me/feedback", feedbackList(false))
	a.Auth("GET /api/core/v1/admin/feedback", feedbackList(true))
	a.Auth("POST /api/core/v1/me/feedback", createFeedback)
	a.Auth("PATCH /api/core/v1/admin/feedback/{id}", updateFeedback)
}
func feedbackList(admin bool) coreHandler {
	return func(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
		if p.Kind != "employee" {
			return nil, fail("PERMISSION_DENIED", 403)
		}
		query := tx.Model(&employeeFeedback{})
		if admin {
			if err := requireAdmin(tx, p); err != nil {
				return nil, err
			}
		} else {
			query = query.Where("owner = ?", p.EmployeeID)
		}
		cursor := r.URL.Query().Get("cursor")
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
		return map[string]any{"items": rows, "next_cursor": next}, nil
	}
}
func createFeedback(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	if p.Kind != "employee" {
		return nil, fail("PERMISSION_DENIED", 403)
	}
	var b struct{ ID, Category, Content string }
	if err := decode(r, &b); err != nil {
		return nil, err
	}
	b.Content = strings.TrimSpace(b.Content)
	if !feedbackUUID.MatchString(b.ID) || (b.Category != "problem" && b.Category != "suggestion") || !feedbackText(b.Content) {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	row := employeeFeedback{ID: b.ID, Owner: p.EmployeeID, Category: b.Category, Content: b.Content, Status: "new", CreatedAt: now()}
	if err := tx.Clauses(clause.OnConflict{DoNothing: true}).Create(&row).Error; err != nil {
		return nil, err
	}
	var saved employeeFeedback
	if err := lock(tx).Take(&saved, "id = ?", b.ID).Error; err != nil {
		return nil, err
	}
	if saved.Owner != p.EmployeeID || saved.Category != b.Category || saved.Content != b.Content {
		return nil, fail("IDEMPOTENCY_CONFLICT", 409)
	}
	return saved, nil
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
	if !feedbackUUID.MatchString(id) || !feedbackText(b.Reply) || (b.Status != "reviewing" && b.Status != "resolved") {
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
	row.Status, row.Reply = b.Status, b.Reply
	return row, nil
}
