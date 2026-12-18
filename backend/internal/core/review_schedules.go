package core

import (
	"context"
	"errors"
	"net/http"
	"time"

	"gorm.io/gorm"
)

const scheduleSchema = "0013_review_schedules"

type reviewSchedule struct {
	ID              string    `gorm:"primaryKey;size:128" json:"schedule_id"`
	EmployeeID      string    `gorm:"index;size:128;not null" json:"-"`
	TaskID          string    `gorm:"uniqueIndex;size:128;not null" json:"task_id"`
	BrandID         string    `gorm:"size:128;not null" json:"brand_id"`
	ApplicationID   string    `gorm:"size:128;not null" json:"application_id"`
	BindingRevision int64     `json:"-"`
	DueAt           time.Time `gorm:"index:schedule_due;not null" json:"due_at"`
	Status          string    `gorm:"index:schedule_due;size:24;not null" json:"status"`
	ExecutionID     string    `gorm:"size:128;not null" json:"execution_id"`
	RequestHash     string    `gorm:"size:64;not null" json:"-"`
}

func validateScheduleSchema(db *gorm.DB) error {
	for _, k := range []string{"ID", "EmployeeID", "TaskID", "BrandID", "ApplicationID", "BindingRevision", "DueAt", "Status", "ExecutionID", "RequestHash"} {
		if !db.Migrator().HasColumn(&reviewSchedule{}, k) {
			return errors.New("REVIEW_SCHEDULE_SCHEMA_INCOMPLETE")
		}
	}
	return nil
}
func (a *App) ReviewSchedulesAvailable() bool {
	return a.Config.SharedWorkload != nil && a.Config.SharedWorkload.VerifierRef != "" && a.DB.Migrator().HasTable(&reviewSchedule{})
}

func (a *App) ReviewScheduleDispatchEnabled() bool {
	return a.ReviewSchedulesAvailable() && (!basePlatformDelivery || len(a.Config.ReleasedReviewScopes) > 0 && a.Config.validateReleasedReviews() == nil || a.hasRegisteredPilotScope())
}
func (a *App) createReviewSchedule(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	if p.Kind != "employee" {
		return nil, fail("PERMISSION_DENIED", 403)
	}
	var b struct {
		DueAt    time.Time      `json:"due_at"`
		Envelope map[string]any `json:"envelope"`
	}
	r.Body = http.MaxBytesReader(nil, r.Body, 18000)
	if err := decode(r, &b); err != nil {
		return nil, err
	}
	brand, app, task := mapString(b.Envelope, "brand_id"), mapString(b.Envelope, "application_id"), mapString(b.Envelope, "task_id")
	if basePlatformDelivery && !a.admittedReviewRequest(tx, b.Envelope, p.EmployeeID) || !basePlatformDelivery && (brand != bioreToolkitBrand || app != "p4-biore-review") {
		return nil, fail("PERMISSION_DENIED", 403)
	}
	if mapString(b.Envelope, "task_type") == browserReviewType {
		s := workspaceScope{module: "P4", brand: brand, app: app, service: a.Config.SharedWorkload.ServiceID}
		row, err := findWorkspace(lock(tx), s, task)
		if err != nil {
			return nil, err
		}
		due, err := releasedScheduleDue([]byte(row.Summary))
		if err != nil || due == nil || !due.Equal(b.DueAt) {
			return nil, fail("REVIEW_SCHEDULE_CONFLICT", 409)
		}
		if err := checkBrowserSetupDigest(row.Payload, b.Envelope); err != nil {
			return nil, err
		}
	}
	scope := SharedTaskScope{ModuleID: "P4", BrandID: brand, ApplicationID: app, TaskID: task}
	bound, err := a.activeReviewBinding(tx, scope)
	if err != nil {
		return nil, err
	}
	if bound.EmployeeID != p.EmployeeID {
		return nil, fail("PERMISSION_DENIED", 403)
	}
	if err = authorize(tx, p, brand, "P4", app, "execute"); err != nil {
		return nil, err
	}
	hash := digest(b)
	var old reviewSchedule
	err = tx.Where("task_id = ? AND employee_id = ?", task, p.EmployeeID).Take(&old).Error
	if err == nil {
		if old.RequestHash != hash {
			return nil, fail("IDEMPOTENCY_CONFLICT", 409)
		}
		return Result{Status: 201, Body: old}, nil
	}
	if !errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, err
	}
	if !b.DueAt.After(now()) || !bound.ExpiresAt.After(b.DueAt) {
		return nil, fail("REVIEW_SCHEDULE_OUTSIDE_BINDING", 422)
	}
	expiry, err := parseEnvelope(dispatchEnvelope(b.Envelope), "EXECUTION_REQUEST")
	if err != nil {
		return nil, err
	}
	if !expiry.After(b.DueAt) {
		return nil, fail("REVIEW_SCHEDULE_OUTSIDE_ENVELOPE", 422)
	}
	row := reviewSchedule{ID: newID(), EmployeeID: p.EmployeeID, TaskID: task, BrandID: brand, ApplicationID: app, BindingRevision: bound.Revision, DueAt: b.DueAt.UTC(), Status: "SCHEDULED", RequestHash: hash}
	receipt, err := a.submitExecutionWithSchedule(tx, p, true, b.Envelope, "SCHEDULED", "automation.schedule", &row)
	if err != nil {
		return nil, err
	}
	exID := mapString(receipt.(Result).Body.(map[string]any), "execution_id")
	row.ExecutionID = exID
	if err := tx.Create(&row).Error; err != nil {
		return nil, err
	}
	// Scheduled reminders must see the schedule to suppress immediate delivery.
	if raw, present := b.Envelope["browser_setup"]; present {
		if err := a.saveBrowserSetup(tx, p, exID, raw); err != nil {
			return nil, err
		}
	}
	if err := a.queueReviewAdvance(tx, row); err != nil {
		return nil, err
	}
	return Result{Status: 201, Body: row}, nil
}
func (a *App) listReviewSchedules(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	if p.Kind != "employee" {
		return nil, fail("PERMISSION_DENIED", 403)
	}
	rows := []reviewSchedule{}
	scopes := []ReviewPilotScope{{BrandID: bioreToolkitBrand, ApplicationID: "p4-biore-review"}}
	if basePlatformDelivery && a.Config.validateReleasedReviews() == nil {
		scopes = append(scopes, a.Config.ReleasedReviewScopes...)
	}
	if c := a.Config.SharedWorkload; c != nil {
		for _, scope := range c.ReviewPilots {
			if scope.ApplicationID != ritualsPriceAuditApp && a.registeredPilotScope(scope.BrandID, scope.ApplicationID) {
				if scope.ApplicationID != bioreToolkitApp {
					scopes = append(scopes, scope)
				}
			}
		}
	}
	for _, scope := range scopes {
		if err := authorize(tx, p, scope.BrandID, "P4", scope.ApplicationID, "view"); err != nil {
			var denied *APIError
			if errors.As(err, &denied) && (denied.Status == 403 || denied.Status == 404) {
				continue
			}
			return nil, err
		}
		var found []reviewSchedule
		if err := tx.Where("employee_id = ? AND brand_id = ? AND application_id = ?", p.EmployeeID, scope.BrandID, scope.ApplicationID).Order("due_at desc,id").Find(&found).Error; err != nil {
			return nil, err
		}
		rows = append(rows, found...)
	}
	return map[string]any{"items": rows}, nil
}
func (a *App) cancelReviewSchedule(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	if p.Kind != "employee" {
		return nil, fail("PERMISSION_DENIED", 403)
	}
	var row reviewSchedule
	if err := authorizationLookup(lock(tx).Where("employee_id = ?", p.EmployeeID).Take(&row, "id = ?", r.PathValue("schedule_id")).Error, "RESOURCE_NOT_FOUND", 404); err != nil {
		return nil, err
	}
	if row.Status == "CANCELLED" {
		return row, nil
	}
	if row.Status != "SCHEDULED" {
		return nil, fail("REVIEW_SCHEDULE_CONFLICT", 409)
	}
	var ex Execution
	if err := lock(tx).Take(&ex, "id = ?", row.ExecutionID).Error; err != nil {
		return nil, err
	}
	err := transitionReviewSchedule(tx, &row, ex, p, "CANCELLED", "CANCELLED", "")
	return row, err
}
func transitionSchedule(tx *gorm.DB, row *reviewSchedule, status, state string) error {
	result := tx.Model(&Execution{}).Where("id = ? AND state = ?", row.ExecutionID, "SCHEDULED").Updates(map[string]any{"state": state, "revision": gorm.Expr("revision + 1")})
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected != 1 {
		return fail("REVIEW_SCHEDULE_CONFLICT", 409)
	}
	row.Status = status
	return tx.Model(row).Update("status", status).Error
}
func (a *App) DispatchReviewSchedules(ctx context.Context) error {
	if !a.ReviewScheduleDispatchEnabled() {
		return nil
	}
	db := a.DB.WithContext(ctx)
	if err := a.expireWorkspaceExecutions(db); err != nil {
		return err
	}
	query := db.Model(&reviewSchedule{}).Where("status = ? AND due_at <= ?", "SCHEDULED", now())
	if basePlatformDelivery {
		allowed := db.Where("1 = 0")
		for _, scope := range a.Config.ReleasedReviewScopes {
			if a.releasedReviewScope(scope.BrandID, scope.ApplicationID) {
				allowed = allowed.Or("brand_id = ? AND application_id = ?", scope.BrandID, scope.ApplicationID)
			}
		}
		for _, scope := range a.Config.SharedWorkload.ReviewPilots {
			if scope.ApplicationID != ritualsPriceAuditApp && a.registeredPilotScope(scope.BrandID, scope.ApplicationID) {
				allowed = allowed.Or("brand_id = ? AND application_id = ?", scope.BrandID, scope.ApplicationID)
			}
		}
		query = query.Where(allowed)
	}
	processed := 0
	var after time.Time
	afterID := ""
	for {
		batchQuery := query
		if afterID != "" {
			batchQuery = batchQuery.Where("due_at > ? OR (due_at = ? AND id > ?)", after, after, afterID)
		}
		var candidates []reviewSchedule
		if err := batchQuery.Order("due_at,id").Limit(100).Find(&candidates).Error; err != nil {
			return err
		}
		for _, candidate := range candidates {
			id := candidate.ID
			eligible := false
			err := coreTransaction(db, func(tx *gorm.DB) error {
				var row reviewSchedule
				if err := lock(tx).First(&row, "id = ?", id).Error; err != nil {
					return err
				}
				if row.Status != "SCHEDULED" || row.DueAt.After(now()) {
					return nil
				}
				var ex Execution
				if err := lock(tx).First(&ex, "id = ?", row.ExecutionID).Error; err != nil {
					return err
				}
				if basePlatformDelivery {
					// Historical schedules have no new execution contract and stay intact.
					scope := workspaceScope{service: a.Config.SharedWorkload.ServiceID, module: "P4", brand: row.BrandID, app: row.ApplicationID}
					var workspace serviceTaskWorkspace
					if err := tx.Take(&workspace, "task_key = ?", scope.key("task", row.TaskID)).Error; err != nil {
						if errors.Is(err, gorm.ErrRecordNotFound) {
							return nil
						}
						return err
					}
					if a.releasedReviewScope(scope.brand, scope.app) {
						if !releasedSummaryMatches(workspace.Summary, scope, row.TaskID, row.EmployeeID) || !releasedPayloadMatches(workspace.Payload, scope, row.TaskID, row.EmployeeID) {
							return nil
						}
					} else if !a.registeredPilotScope(scope.brand, scope.app) || !registeredPilotMatches(workspace.Summary, workspace.Payload, scope, row.TaskID, row.EmployeeID) {
						return nil
					}
				}
				eligible = true
				system := Principal{Kind: "system", Subject: "ops-core"}
				if ex.State != "SCHEDULED" {
					row.Status = "BLOCKED"
					if err := tx.Model(&row).Update("status", row.Status).Error; err != nil {
						return err
					}
					return auditScheduleChange(tx, system, row, ex, "EXECUTION_STATE_CONFLICT")
				}
				reason := "BINDING_UNAVAILABLE"
				b, err := a.activeReviewBinding(tx, SharedTaskScope{ModuleID: "P4", BrandID: row.BrandID, ApplicationID: row.ApplicationID, TaskID: row.TaskID})
				if err == nil && (b.EmployeeID != row.EmployeeID || b.Revision != row.BindingRevision || b.ExecutionID != ex.ID || !b.matchesExecution(ex) || !ex.ExpiresAt.After(now())) {
					reason = "BINDING_MISMATCH"
					if !ex.ExpiresAt.After(now()) {
						reason = "EXECUTION_EXPIRED"
					}
					err = fail("PERMISSION_DENIED", 403)
				}
				if err == nil {
					reason = "AUTHORIZATION_DENIED"
					err = armReauthorize(tx, ex)
				}
				if err == nil && basePlatformDelivery {
					reason = "SCOPE_NOT_ADMITTED"
					if workspaceServerExecution(ex) {
						s := workspaceScope{service: a.Config.SharedWorkload.ServiceID, module: "P4", brand: row.BrandID, app: row.ApplicationID}
						_, bound, e := a.serviceExecutionWorkspace(tx, s, row.TaskID)
						err = e
						if err == nil && bound.ExecutionID != ex.ID {
							err = fail("PERMISSION_DENIED", 403)
						}
					} else if ex.Kind == browserReviewKind {
						if !a.releasedReviewRequest(tx, ex.Envelope, ex.EmployeeID) || mapString(ex.Envelope, "task_type") != browserReviewType {
							err = fail("PERMISSION_DENIED", 403)
						}
					} else if !a.admittedReviewExecution(tx, ex) {
						err = fail("PERMISSION_DENIED", 403)
					}
				}
				if err != nil {
					var ae *APIError
					if errors.As(err, &ae) && (ae.Status == 403 || ae.Status == 404) {
						return transitionReviewSchedule(tx, &row, ex, system, "BLOCKED", "CANCELLED", reason)
					}
					return err
				}
				return transitionReviewSchedule(tx, &row, ex, system, "DISPATCHED", "QUEUED", "")
			})
			if err != nil {
				return err
			}
			if eligible {
				processed++
				if processed >= 100 {
					return nil
				}
			}
		}
		if len(candidates) < 100 {
			return nil
		}
		last := candidates[len(candidates)-1]
		after, afterID = last.DueAt, last.ID
	}
}

// A schedule is a phase of one execution, not a second submitted task.
func scheduleAuditFields(row reviewSchedule) map[string]any {
	return map[string]any{"schedule_id": row.ID, "scheduled_for": row.DueAt.UTC().Format(time.RFC3339Nano), "schedule_state": row.Status}
}

func auditScheduleChange(tx *gorm.DB, p Principal, row reviewSchedule, ex Execution, reason string) error {
	if ex.ID != row.ExecutionID || ex.EmployeeID != row.EmployeeID || ex.BrandID != row.BrandID || mapString(ex.Envelope, "task_id") != row.TaskID || mapString(ex.Envelope, "application_id") != row.ApplicationID {
		return fail("REVIEW_SCHEDULE_CONFLICT", 409)
	}
	fields := scheduleAuditFields(row)
	fields["state"] = ex.State
	action, outcome := "automation.schedule.dispatch", "success"
	switch row.Status {
	case "CANCELLED":
		action = "automation.schedule.cancel"
	case "BLOCKED":
		action, outcome = "automation.schedule.block", "failed"
		fields["reason_code"] = reason
	case "DISPATCHED":
	default:
		return fail("REVIEW_SCHEDULE_CONFLICT", 409)
	}
	return auditExecution(tx, p, action, ex, outcome, fields)
}

func transitionReviewSchedule(tx *gorm.DB, row *reviewSchedule, ex Execution, p Principal, status, state, reason string) error {
	if err := transitionSchedule(tx, row, status, state); err != nil {
		return err
	}
	ex.State = state
	ex.Revision++
	return auditScheduleChange(tx, p, *row, ex, reason)
}
