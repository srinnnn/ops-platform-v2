package core

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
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
	if basePlatformDelivery && !a.admittedReviewRequest(tx, b.Envelope, p.EmployeeID) || !basePlatformDelivery && (brand != reviewProfiles["legacy"].BrandID || app != reviewProfiles["legacy"].ApplicationID) {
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
		if registeredPilotPair(brand, app) || registeredPilotPair(old.BrandID, old.ApplicationID) {
			if old.BrandID != brand || old.ApplicationID != app {
				return nil, fail("PERMISSION_DENIED", 403)
			}
			if err := a.requireScheduleRead(tx, old); err != nil {
				return nil, err
			}
		}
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
	receipt, err := a.submitExecutionBody(tx, p, true, b.Envelope, "SCHEDULED", "automation.schedule")
	if err != nil {
		return nil, err
	}
	exID := mapString(receipt.(Result).Body.(map[string]any), "execution_id")
	row := reviewSchedule{ID: newID(), EmployeeID: p.EmployeeID, TaskID: task, BrandID: brand, ApplicationID: app, BindingRevision: bound.Revision, DueAt: b.DueAt.UTC(), Status: "SCHEDULED", ExecutionID: exID, RequestHash: hash}
	if err := a.requireScheduleRead(tx, row); err != nil {
		return nil, err
	}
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

// Each query or replay belongs to one employee and one application. A scope
// can be re-enrolled without changing any task or schedule keys.
func (a *App) visibleSchedules(tx *gorm.DB, rows []reviewSchedule) ([]reviewSchedule, error) {
	if len(rows) == 0 || !registeredPilotPair(rows[0].BrandID, rows[0].ApplicationID) {
		return rows, nil
	}
	first := rows[0]
	if first.ApplicationID == reviewProfiles["document"].ApplicationID || !a.registeredPilotScope(first.BrandID, first.ApplicationID) {
		return nil, nil
	}
	s := workspaceScope{service: a.Config.SharedWorkload.ServiceID, module: "P4", app: first.ApplicationID, brand: first.BrandID}
	if err := releasedReviewOwner(tx, s, first.EmployeeID); err != nil {
		if isAuthorizationDenial(err) {
			return nil, nil
		}
		return nil, err
	}
	visible := make([]reviewSchedule, 0, len(rows))
	for batch := range slices.Chunk(rows, 100) {
		allowed, err := a.scheduleReadBatch(tx, s, first.EmployeeID, batch)
		if err != nil {
			return nil, err
		}
		for _, row := range batch {
			if allowed[row.ID] {
				visible = append(visible, row)
			}
		}
	}
	return visible, nil
}

// Stream each original once, without loading a list of private payloads into memory.
func (a *App) scheduleReadBatch(tx *gorm.DB, s workspaceScope, owner string, batch []reviewSchedule) (map[string]bool, error) {
	keys := make([]string, 0, len(batch))
	bindingKeys := make([]string, 0, len(batch))
	byKey := make(map[string]reviewSchedule, len(batch))
	for _, row := range batch {
		if row.BrandID != s.brand || row.ApplicationID != s.app || row.EmployeeID != owner || row.BindingRevision < 1 {
			continue
		}
		key := s.key("task", row.TaskID)
		keys = append(keys, key)
		bindingKeys = append(bindingKeys, bindingID(s.service, row.TaskID))
		byKey[key] = row
	}
	stream, err := tx.Table("service_task_workspaces AS w").
		Select("w.task_key,w.task_id,w.employee_id,w.employee_scope,w.owner_key,w.idempotency_key,w.summary,w.payload,b.id,b.revision,e.id,e.brand_id,e.account_ref,e.envelope").
		Joins("JOIN service_task_bindings AS b ON b.task_id=w.task_id AND b.employee_id=w.employee_id").
		Joins("JOIN executions AS e ON e.id=b.execution_id AND e.employee_id=b.employee_id AND e.brand_id=b.brand_id").
		Where("w.task_key IN ? AND b.id IN ? AND w.employee_id=? AND b.service_id=? AND b.brand_id=? AND b.module_id=? AND b.application_id=? AND b.report=?", keys, bindingKeys, owner, s.service, s.brand, s.module, s.app, s.report).
		Where("b.revoked=? AND b.expires_at>? AND e.source_application=?", false, now(), "ops-p4-review").Rows()
	if err != nil {
		return nil, err
	}
	defer stream.Close()
	allowed := make(map[string]bool, len(batch))
	for stream.Next() {
		var w serviceTaskWorkspace
		var ex Execution
		var binding string
		var revision int64
		var envelope []byte
		if err := stream.Scan(&w.TaskKey, &w.TaskID, &w.EmployeeID, &w.EmployeeScope, &w.OwnerKey, &w.IdempotencyKey, &w.Summary, &w.Payload, &binding, &revision, &ex.ID, &ex.BrandID, &ex.AccountRef, &envelope); err != nil {
			return nil, err
		}
		row, ok := byKey[w.TaskKey]
		if !ok || row.TaskID != w.TaskID || binding != bindingID(s.service, row.TaskID) || revision != row.BindingRevision || ex.ID != row.ExecutionID ||
			!strictReceiptJSON(envelope) || json.Unmarshal(envelope, &ex.Envelope) != nil || mapString(ex.Envelope, "task_id") != row.TaskID || mapString(ex.Envelope, "application_id") != s.app ||
			!a.registeredExecutionAccount(ex) || !a.workspaceMatchesShop(s, w, owner) {
			continue
		}
		allowed[row.ID] = true
	}
	if err := stream.Err(); err != nil {
		return nil, err
	}
	return allowed, stream.Close()
}

func (a *App) requireScheduleRead(tx *gorm.DB, row reviewSchedule) error {
	visible, err := a.visibleSchedules(tx, []reviewSchedule{row})
	if err != nil {
		return err
	}
	if len(visible) == 0 {
		return fail("PERMISSION_DENIED", 403)
	}
	return nil
}

func (a *App) listReviewSchedules(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	if p.Kind != "employee" {
		return nil, fail("PERMISSION_DENIED", 403)
	}
	rows := []reviewSchedule{}
	scopes := []ReviewPilotScope{{BrandID: reviewProfiles["legacy"].BrandID, ApplicationID: reviewProfiles["legacy"].ApplicationID}}
	if basePlatformDelivery && a.Config.validateReleasedReviews() == nil {
		scopes = append(scopes, a.Config.ReleasedReviewScopes...)
	}
	if c := a.Config.SharedWorkload; c != nil {
		for _, scope := range c.ReviewPilots {
			if scope.ApplicationID != reviewProfiles["document"].ApplicationID && a.registeredPilotScope(scope.BrandID, scope.ApplicationID) {
				scopes = append(scopes, scope)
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
		visible, err := a.visibleSchedules(tx, found)
		if err != nil {
			return nil, err
		}
		rows = append(rows, visible...)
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
	visible, err := a.visibleSchedules(tx, []reviewSchedule{row})
	if err != nil {
		return nil, err
	}
	if row.Status != "SCHEDULED" && row.Status != "CANCELLED" {
		if len(visible) == 0 {
			return nil, fail("RESOURCE_NOT_FOUND", 404)
		}
		return nil, fail("REVIEW_SCHEDULE_CONFLICT", 409)
	}
	if row.Status == "SCHEDULED" {
		// Withdrawal must not prevent the original owner from stopping a plan.
		if len(visible) == 0 {
			var ex Execution
			if err := authorizationLookup(lock(tx).Take(&ex, "id = ? AND employee_id = ? AND brand_id = ?", row.ExecutionID, p.EmployeeID, row.BrandID).Error, "RESOURCE_NOT_FOUND", 404); err != nil {
				return nil, err
			}
			if ex.SourceApplication != "ops-p4-review" || mapString(ex.Envelope, "task_id") != row.TaskID || mapString(ex.Envelope, "application_id") != row.ApplicationID || ex.State != "SCHEDULED" {
				return nil, fail("RESOURCE_NOT_FOUND", 404)
			}
		}
		if err := transitionSchedule(tx, &row, "CANCELLED", "CANCELLED"); err != nil {
			return nil, err
		}
	}
	if len(visible) == 0 {
		return map[string]string{"status": "CANCELLED"}, nil
	}
	return row, nil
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
			if scope.ApplicationID != reviewProfiles["document"].ApplicationID && a.registeredPilotScope(scope.BrandID, scope.ApplicationID) {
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
					} else if !a.registeredPilotScope(scope.brand, scope.app) || !a.registeredPilotMatches(workspace.Summary, workspace.Payload, scope, row.TaskID, row.EmployeeID) {
						return nil
					}
				}
				eligible = true
				if ex.State != "SCHEDULED" {
					return tx.Model(&row).Update("status", "BLOCKED").Error
				}
				b, err := a.activeReviewBinding(tx, SharedTaskScope{ModuleID: "P4", BrandID: row.BrandID, ApplicationID: row.ApplicationID, TaskID: row.TaskID})
				if err == nil && (b.EmployeeID != row.EmployeeID || b.Revision != row.BindingRevision || b.ExecutionID != ex.ID || !b.matchesExecution(ex) || !ex.ExpiresAt.After(now())) {
					err = fail("PERMISSION_DENIED", 403)
				}
				if err == nil {
					err = armReauthorize(tx, ex)
				}
				if err == nil && basePlatformDelivery {
					if workspaceServerExecution(ex) {
						s := workspaceScope{service: a.Config.SharedWorkload.ServiceID, module: "P4", brand: row.BrandID, app: row.ApplicationID}
						_, bound, e := a.serviceExecutionWorkspace(tx, s, row.TaskID)
						err = e
						if err == nil && (bound.ExecutionID != ex.ID || !a.registeredExecutionAccount(ex)) {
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
						return transitionSchedule(tx, &row, "BLOCKED", "CANCELLED")
					}
					return err
				}
				return transitionSchedule(tx, &row, "DISPATCHED", "QUEUED")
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
