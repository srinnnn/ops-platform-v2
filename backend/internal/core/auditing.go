package core

import (
	"errors"
	"net/http"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

type auditInput struct {
	EventID       string    `json:"event_id"`
	EventType     string    `json:"event_type"`
	OccurredAt    time.Time `json:"occurred_at"`
	ActorID       string    `json:"actor_id"`
	BrandID       string    `json:"brand_id"`
	ModuleID      string    `json:"module_id"`
	ApplicationID string    `json:"application_id"`
	Action        string    `json:"action"`
	ResourceType  string    `json:"resource_type"`
	ResourceID    string    `json:"resource_id"`
	TaskID        *string   `json:"task_id"`
	CorrelationID string    `json:"correlation_id"`
	Status        string    `json:"status"`
	Duration      *int64    `json:"duration_ms"`
	ErrorCode     *string   `json:"error_code"`
	ErrorSummary  *string   `json:"error_summary"`
	Source        string    `json:"source_application"`
	Schema        int       `json:"event_schema_version"`
}

func (a *App) registerAuditing() {
	a.managementReadAuth("GET /api/core/v1/admin/review-collections", a.reviewCollections)
	a.managementReadAuth("GET /api/core/v1/admin/review-collections/summary", a.reviewCollectionSummary)
	a.managementReadAuth("GET /api/core/v1/admin/review-collections/{task_id}", a.reviewCollectionDetail)

	a.managementReadAuth("GET /api/core/v1/me/task-notification-last", a.taskNotificationLast)
	a.managementReadAuth("GET /api/core/v1/me/task-notification-self", a.taskNotificationSelf)
	a.managementReadAuth("GET /api/core/v1/me/task-notification-employees", a.taskNotificationEmployees)
	a.managementReadAuth("GET /api/core/v1/me/task-notification-recipients", a.taskNotificationRecipients)
	a.managementReadAuth("GET /api/core/v1/me/platform-tasks/{execution_id}", a.platformTaskDetail)
	a.Auth("GET /api/core/v1/me/platform-tasks", a.platformTasks)
	a.managementReadAuth("GET /api/core/v1/admin/business-exceptions", a.businessExceptions)
	a.managementReadAuth("GET /api/core/v1/admin/employee-activity", a.employeeActivity)
	a.managementReadAuth("GET /api/core/v1/admin/brand-business-outcomes", a.brandBusinessOutcomes)
	a.managementReadAuth("GET /api/core/v1/admin/business-outcome-trend", a.businessOutcomeTrend)
	a.managementReadAuth("GET /api/core/v1/admin/business-outcomes", a.businessOutcomes)
	a.managementReadAuth("GET /api/core/v1/admin/platform-task-summary", a.platformTaskSummary)
	a.managementReadAuth("GET /api/core/v1/admin/effort-operation-samples", a.effortOperationSamples)
	a.managementReadAuth("GET /api/core/v1/admin/execution-timing", a.readExecutionTiming)
	a.managementReadAuth("GET /api/core/v1/admin/runtime-status", a.readRuntimeStatus)
	a.Auth("POST /api/core/v1/audit-events", func(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
		if e := requireService(p, "audit.event.append"); e != nil {
			return nil, e
		}
		var b auditInput
		if e := decode(r, &b); e != nil {
			return nil, e
		}
		if b.Source != p.SourceApplication || b.ActorID != p.EmployeeID {
			return nil, fail("PERMISSION_DENIED", 403)
		}
		if b.Schema != 1 || (b.Duration != nil && *b.Duration < 0) || b.OccurredAt.IsZero() || b.OccurredAt.After(now()) || !checkModule(b.ModuleID) || !contains([]string{"success", "failed", "cancelled", "partial"}, b.Status) {
			return nil, fail("VALIDATION_ERROR", 422)
		}
		for _, v := range []string{b.EventID, b.EventType, b.ActorID, b.BrandID, b.ApplicationID, b.Action, b.ResourceType, b.ResourceID, b.CorrelationID} {
			if !validID(v) {
				return nil, fail("VALIDATION_ERROR", 422)
			}
		}
		if (b.TaskID != nil && !validID(*b.TaskID)) || (b.ErrorCode != nil && !validID(*b.ErrorCode)) || b.ErrorSummary != nil {
			return nil, fail("ERROR_SUMMARY_MUST_BE_REDACTED_TO_CODE", 422)
		}
		if serviceModules[p.SourceApplication] != b.ModuleID {
			return nil, fail("PERMISSION_DENIED", 403)
		}
		var app Application
		if err := authorizationLookup(tx.First(&app, "id = ?", b.ApplicationID).Error, "VALIDATION_ERROR", 422); err != nil {
			return nil, err
		}
		if app.ModuleID != b.ModuleID {
			return nil, fail("VALIDATION_ERROR", 422)
		}
		if e := authorize(tx, p, b.BrandID, b.ModuleID, b.ApplicationID, b.Action); e != nil {
			return nil, e
		}
		difference := b.EventType == "review.result.difference"
		if difference && (b.ModuleID != "P4" || b.Source != "ops-p4-review" || b.TaskID == nil || b.ResourceType != "review" || *b.TaskID != b.ResourceID || b.Action != "execute" || b.Status != "success") {
			return nil, fail("VALIDATION_ERROR", 422)
		}
		hash := digest(b)
		var existing AuditEvent
		err := lock(tx).First(&existing, "source = ? AND event_id = ?", b.Source, b.EventID).Error
		duplicate := err == nil
		if duplicate && existing.ContentHash != hash {
			return nil, fail("IDEMPOTENCY_CONFLICT", 409)
		}
		if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, err
		}
		if !duplicate {
			existing = AuditEvent{ID: newID(), Source: b.Source, EventID: b.EventID, ActorID: b.ActorID, BrandID: b.BrandID, ApplicationID: b.ApplicationID, Action: b.Action, Status: b.Status, Category: "BUSINESS", ContentHash: hash, Details: map[string]any{"event_type": b.EventType, "module_id": b.ModuleID, "resource_type": b.ResourceType, "resource_id": b.ResourceID, "task_id": b.TaskID, "correlation_id": b.CorrelationID, "duration_ms": b.Duration, "error_code": b.ErrorCode, "event_schema_version": b.Schema}, OccurredAt: b.OccurredAt.UTC(), ReceivedAt: now()}
			if difference {
				existing.Details["review_outcome"] = "FAIL"
			}
			createdID := existing.ID
			if e := tx.Clauses(clause.OnConflict{Columns: []clause.Column{{Name: "source"}, {Name: "event_id"}}, DoNothing: true}).Create(&existing).Error; e != nil {
				return nil, e
			}
			if e := lock(tx).First(&existing, "source = ? AND event_id = ?", b.Source, b.EventID).Error; e != nil {
				return nil, e
			}
			duplicate = existing.ID != createdID
			if existing.ContentHash != hash {
				return nil, fail("IDEMPOTENCY_CONFLICT", 409)
			}
		}
		status := 202
		if duplicate {
			status = 200
		}
		return Result{Status: status, Body: map[string]any{"event_id": existing.EventID, "receipt_id": existing.ID, "received_at": existing.ReceivedAt, "duplicate": duplicate}}, nil
	})
	a.Auth("GET /api/core/v1/audit-events", a.readAuditEvents)
	a.managementReadAuth("GET /api/core/v1/statistics/audit-summary", a.readAuditSummary)
	a.Auth("GET /api/core/v1/statistics/usage", func(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
		if e := requireAdmin(tx, p); e != nil {
			return nil, e
		}
		if r.URL.RawQuery != "" {
			return dailyAuditUsage(tx, r.URL.RawQuery, a.Config.AuditDashboard != nil && a.Config.AuditDashboard.VerifiedBusinessActors)
		}
		type usage struct {
			Category      string `json:"category"`
			ActorID       string `json:"actor_id"`
			BrandID       string `json:"brand_id"`
			ApplicationID string `json:"application_id"`
			Status        string `json:"status"`
			Count         int64  `json:"count"`
		}
		rows := []usage{}
		err := tx.Model(&AuditEvent{}).Select("category, actor_id, brand_id, application_id, status, count(*) AS count").Group("category, actor_id, brand_id, application_id, status").Order("category, actor_id, brand_id, application_id, status").Scan(&rows).Error
		return map[string]any{"items": rows}, err
	})
}
