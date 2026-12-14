package core

import (
	"bytes"
	"context"
	"errors"
	"net/http"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

const platformValidationSource = "ops-platform-validation"
const platformValidationApplication = "platform-validation"

// PlatformValidationConfig admits one synthetic acceptance module, not legacy
// business Functions. Neither the scope nor a URL/script is employee input.
type PlatformValidationConfig struct {
	BrandID                 string `json:"brand_id"`
	EmployeeID              string `json:"employee_id"`
	NotificationRecipientID string `json:"notification_recipient_id,omitempty"`
}

type validationNotificationInput struct {
	RecipientID string     `json:"recipient_id"`
	RemindAt    *time.Time `json:"remind_at,omitempty"`
}
type platformValidationCreate struct {
	TaskID              string                       `json:"task_id"`
	DisplayName         string                       `json:"display_name"`
	RunAt               *time.Time                   `json:"run_at,omitempty"`
	RequireConfirmation bool                         `json:"require_confirmation"`
	Notification        *validationNotificationInput `json:"notification,omitempty"`
}
type platformValidationConfirm struct {
	ExpectedRevision int64 `json:"expected_revision"`
}

func (c Config) validatePlatformValidation() error {
	if c.PlatformValidation == nil {
		return nil
	}
	s := c.PlatformValidation
	if c.Mode != "production" || c.PublicOrigin != "https://rscsiyu-sit.baozun.com" ||
		c.HA == nil || c.HA.DeploymentEnvironment != "sit" || !validID(s.BrandID) || !validID(s.EmployeeID) || !c.OperationReceipts {
		return errors.New("PLATFORM_VALIDATION_CONFIGURATION_INVALID")
	}
	if c.TaskNotifications != nil && !recipientUUID.MatchString(s.NotificationRecipientID) {
		return errors.New("PLATFORM_VALIDATION_RECIPIENT_REQUIRED")
	}
	return nil
}

func (a *App) registerPlatformValidation() {
	// Historical object verification survives disabling execution/notification
	// configuration. This read never admits work or starts a worker.
	a.Auth("GET /api/core/v1/me/platform-validation/tasks/{execution_id}", a.readPlatformValidationTask)
	if a.Config.PlatformValidation == nil {
		return
	}
	for _, pattern := range []string{"POST /api/core/v1/me/platform-validation/tasks", "POST /api/core/v1/me/platform-validation/tasks/{execution_id}/confirmation"} {
		if _, protected := receiptRouteFor(pattern); !protected {
			return
		}
	}
	a.Auth("POST /api/core/v1/me/platform-validation/tasks", a.createPlatformValidationTask)
	a.Auth("GET /api/core/v1/me/platform-validation/tasks", a.listPlatformValidationTasks)
	a.Auth("POST /api/core/v1/me/platform-validation/tasks/{execution_id}/confirmation", a.confirmPlatformValidationTask)
}

func (a *App) ValidatePlatformValidationRuntime() error {
	if a.Config.PlatformValidation == nil {
		return nil
	}
	if err := a.Config.validatePlatformValidation(); err != nil {
		return err
	}
	for _, pattern := range []string{"POST /api/core/v1/me/platform-validation/tasks", "POST /api/core/v1/me/platform-validation/tasks/{execution_id}/confirmation"} {
		if _, protected := receiptRouteFor(pattern); !protected {
			return fail("PLATFORM_VALIDATION_RECEIPTS_REQUIRED", 503)
		}
	}
	for _, model := range []any{&Execution{}, &Resource{}, &AccountLock{}, &ResourceEvent{}, &reviewSchedule{}, &executionDisplayName{}} {
		if !a.DB.Migrator().HasTable(model) {
			return fail("PLATFORM_VALIDATION_MIGRATION_REQUIRED", 503)
		}
	}
	// Authorization can be revoked after deployment. It disables this module on
	// each request/pass; it must not prevent login, feedback or the base Core
	// from starting after a restart.
	return nil
}

func (a *App) platformValidationScope() *isolatedExecutionScope {
	c := a.Config.PlatformValidation
	if c == nil {
		return nil
	}
	suffix := digest([]string{c.BrandID, c.EmployeeID, platformValidationApplication})[:32]
	return &isolatedExecutionScope{BrandID: c.BrandID, EmployeeID: c.EmployeeID, ApplicationID: platformValidationApplication,
		SourceApplication: platformValidationSource, AccountRef: "validation-account-" + suffix, ResourceID: "validation-worker-" + suffix}
}

func (a *App) platformValidationOwner(tx *gorm.DB, p Principal) (*isolatedExecutionScope, error) {
	tx = tx.Session(&gorm.Session{NewDB: true})
	s := a.platformValidationScope()
	if s == nil || !s.valid() || p.Kind != "employee" || p.EmployeeID != s.EmployeeID {
		return nil, fail("PERMISSION_DENIED", 403)
	}
	if err := checkPrincipalEmployee(tx, p); err != nil {
		return nil, err
	}
	var app Application
	if err := authorizationLookup(tx.Take(&app, "id = ?", s.ApplicationID).Error, "RESOURCE_NOT_FOUND", 404); err != nil {
		return nil, err
	}
	if app.ModuleID != "P1" {
		return nil, fail("PERMISSION_DENIED", 403)
	}
	for _, action := range []string{"view", "execute"} {
		if err := authorizeAccess(tx, p, s.BrandID, "P1", s.ApplicationID, action, false); err != nil {
			return nil, err
		}
	}
	return s, nil
}

func (a *App) platformValidationExecution(tx *gorm.DB, p Principal, id string) (Execution, error) {
	s, err := a.platformValidationOwner(tx, p)
	if err != nil {
		return Execution{}, err
	}
	var ex Execution
	err = authorizationLookup(s.executions(tx).Take(&ex, "id = ?", id).Error, "RESOURCE_NOT_FOUND", 404)
	return ex, err
}

type platformValidationTaskView map[string]any

func validationTaskView(ex Execution) platformValidationTaskView {
	out := platformValidationTaskView(armReceipt(ex))
	out["synthetic_acceptance"] = true
	out["employee_id"] = ex.EmployeeID
	out["brand_id"] = ex.BrandID
	out["application_id"] = mapString(ex.Envelope, "application_id")
	out["result_ref"] = nullable(ex.ResultRef)
	out["closure_state"] = ex.ClosureState
	out["event_revision"] = ex.EventRevision
	out["lease_id"] = nullable(ex.LeaseID)
	out["fencing_token"] = ex.Fence
	out["lease_expires_at"] = ex.LeaseExpiresAt
	if ex.State == "EXECUTION_COMPLETED" {
		out["result"] = map[string]any{"algorithm": "sha256", "input": mapString(ex.Envelope, "task_id"), "sha256": textHash(mapString(ex.Envelope, "task_id"))}
	}
	return out
}

func (a *App) readPlatformValidationTask(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	ex, err := historicalPlatformValidationExecution(tx, p, r.PathValue("execution_id"))
	if err != nil {
		return nil, err
	}
	return validationTaskViewWithNotification(tx, ex)
}

func historicalPlatformValidationExecution(tx *gorm.DB, p Principal, id string) (Execution, error) {
	if p.Kind != "employee" || !validID(id) {
		return Execution{}, fail("RESOURCE_NOT_FOUND", 404)
	}
	if err := checkPrincipalEmployee(tx, p); err != nil {
		return Execution{}, err
	}
	var ex Execution
	if err := authorizationLookup(tx.Take(&ex, "id = ? AND employee_id = ?", id, p.EmployeeID).Error, "RESOURCE_NOT_FOUND", 404); err != nil {
		return ex, err
	}
	if !validHistoricalPlatformValidationExecution(ex, p.EmployeeID) {
		return ex, fail("RESOURCE_NOT_FOUND", 404)
	}
	for _, action := range []string{"view", "execute"} {
		if err := authorizeAccess(tx, p, ex.BrandID, "P1", platformValidationApplication, action, false); err != nil {
			return ex, err
		}
	}
	return ex, nil
}

func validHistoricalPlatformValidationExecution(ex Execution, employeeID string) bool {
	account := "validation-account-" + digest([]string{ex.BrandID, employeeID, platformValidationApplication})[:32]
	if ex.EmployeeID != employeeID || ex.SourceApplication != platformValidationSource || ex.Kind != "SERVER_WORKER" || ex.AccountRef != account ||
		mapString(ex.Envelope, "source_application") != platformValidationSource || mapString(ex.Envelope, "brand_id") != ex.BrandID ||
		mapString(ex.Envelope, "application_id") != platformValidationApplication || mapString(ex.Envelope, "target_account_ref") != account ||
		mapString(ex.Envelope, "execution_target") != "SERVER_WORKER" || !contains([]string{"validation-digest", "validation-confirmation"}, mapString(ex.Envelope, "task_type")) ||
		mapString(ex.Envelope, "payload_ref") != "validation-"+textHash(mapString(ex.Envelope, "task_id"))[:32] {
		return false
	}
	if _, err := parseEnvelope(ex.Envelope, "EXECUTION_REQUEST"); err != nil {
		return false
	}
	return true
}

func validationTaskViewWithNotification(tx *gorm.DB, ex Execution) (platformValidationTaskView, error) {
	view := validationTaskView(ex)
	// Old optional notification schemas may be absent when no preference exists.
	if !tx.Migrator().HasTable(&TaskNotification{}) {
		view["notification"] = nil
		return view, nil
	}
	var row TaskNotification
	err := tx.Session(&gorm.Session{NewDB: true}).Take(&row, "execution_id = ? AND trigger = ?", ex.ID, "REMINDER").Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		view["notification"] = nil
		return view, nil
	}
	if err != nil {
		return nil, err
	}
	if row.EmployeeID != ex.EmployeeID {
		return nil, fail("DEPENDENCY_UNAVAILABLE", 503)
	}
	if _, err = notificationRequestSnapshot(tx.Session(&gorm.Session{NewDB: true}), &row); err != nil {
		return nil, err
	}
	view["notification"] = row
	return view, nil
}

// Only immutable registration facts enter a task-create receipt's evidence.
// Delivery/status/revision may advance while the browser is disconnected.
type validationNotificationEvidence struct {
	ID, ExecutionID, EmployeeID, RecipientID, ProviderApplicationID, ProviderID, Kind, RequestHash string
	RemindAt                                                                                       time.Time
}

func readValidationNotificationEvidence(tx *gorm.DB, ex Execution) (*validationNotificationEvidence, error) {
	q := tx.Session(&gorm.Session{NewDB: true})
	if !q.Migrator().HasTable(&TaskNotification{}) {
		return nil, nil
	}
	var row TaskNotification
	err := q.Take(&row, "execution_id = ? AND trigger = ?", ex.ID, "REMINDER").Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if row.EmployeeID != ex.EmployeeID {
		return nil, fail("DEPENDENCY_UNAVAILABLE", 503)
	}
	request, err := notificationRequestSnapshot(tx.Session(&gorm.Session{NewDB: true}), &row)
	if err != nil {
		return nil, err
	}
	return &validationNotificationEvidence{ID: row.ID, ExecutionID: row.ExecutionID, EmployeeID: row.EmployeeID, RecipientID: row.RecipientID, ProviderApplicationID: row.ProviderApplicationID, ProviderID: row.ProviderID, Kind: row.Kind, RequestHash: request.RequestHash, RemindAt: row.RemindAt.UTC()}, nil
}
func (a *App) listPlatformValidationTasks(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	s, err := a.platformValidationOwner(tx, p)
	if err != nil {
		return nil, err
	}
	var rows []Execution
	if err = s.executions(tx).Order("created_at desc,id desc").Limit(100).Find(&rows).Error; err != nil {
		return nil, err
	}
	items := make([]map[string]any, 0, len(rows))
	for _, ex := range rows {
		view, err := validationTaskViewWithNotification(tx, ex)
		if err != nil {
			return nil, err
		}
		items = append(items, view)
	}
	return map[string]any{"items": items, "next_cursor": nil}, nil
}

func (a *App) createPlatformValidationTask(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	s, err := a.platformValidationOwner(tx, p)
	if err != nil {
		return nil, err
	}
	var b platformValidationCreate
	if err = decode(r, &b); err != nil {
		return nil, err
	}
	if b.RunAt != nil {
		normalized := b.RunAt.UTC().Truncate(time.Microsecond)
		b.RunAt = &normalized
	}
	if !validID(b.TaskID) || !checkName(b.DisplayName) || (b.RunAt != nil && !b.RunAt.After(now())) {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	var binding TaskNotificationRecipientBinding
	if b.Notification != nil {
		if a.Config.TaskNotifications == nil {
			return nil, fail("TASK_NOTIFICATION_NOT_AVAILABLE", 503)
		}
		if !recipientUUID.MatchString(b.Notification.RecipientID) || (b.Notification.RemindAt != nil && b.Notification.RemindAt.IsZero()) {
			return nil, fail("VALIDATION_ERROR", 422)
		}
		if err = validateTaskNotificationRequestSchema(tx); err != nil {
			return nil, err
		}
		binding, err = a.notificationBinding(tx, Execution{EmployeeID: s.EmployeeID, BrandID: s.BrandID,
			SourceApplication: s.SourceApplication, AccountRef: s.AccountRef,
			Envelope: map[string]any{"application_id": s.ApplicationID}}, b.Notification.RecipientID)
		if err != nil {
			return nil, err
		}
	}
	state, kind := "QUEUED", "validation-digest"
	if b.RunAt != nil {
		state = "SCHEDULED"
	}
	if b.RequireConfirmation {
		kind = "validation-confirmation"
	}
	at := now().UTC().Truncate(time.Microsecond)
	expires := at.Add(24 * time.Hour)
	if b.RunAt != nil {
		expires = b.RunAt.UTC().Add(24 * time.Hour)
	}
	body := map[string]any{"protocol_version": "1.1-draft.1", "message_type": "EXECUTION_REQUEST", "source_application": platformValidationSource,
		"task_id": b.TaskID, "task_type": kind, "brand_id": s.BrandID, "application_id": s.ApplicationID, "target_account_ref": s.AccountRef,
		"execution_target": "SERVER_WORKER", "payload_schema_version": "1.0.0", "payload_ref": "validation-" + textHash(b.TaskID)[:32],
		"issued_at": at.Format(time.RFC3339Nano), "expires_at": expires.Format(time.RFC3339Nano), "idempotency_key": r.Header.Get("Idempotency-Key"),
		"required_runtime_capabilities": []any{"validation-digest"}, "required_worker_version": "1.0.0"}
	principal := p
	principal.SourceApplication = platformValidationSource // Internal logical source, never a service identity.
	out, err := a.submitExecutionBody(tx, principal, false, body, state, "platform-validation.submit:"+b.TaskID)
	if err != nil {
		return nil, err
	}
	res := out.(Result)
	v := res.Body.(map[string]any)
	id := mapString(v, "execution_id")
	if b.RunAt != nil {
		row := reviewSchedule{ID: newID(), EmployeeID: s.EmployeeID, TaskID: b.TaskID, BrandID: s.BrandID, ApplicationID: s.ApplicationID, DueAt: *b.RunAt, Status: "SCHEDULED", ExecutionID: id, RequestHash: digest(b)}
		if err = tx.Create(&row).Error; err != nil {
			return nil, err
		}
	}
	name := executionDisplayName{ExecutionID: id, DisplayName: b.DisplayName, Revision: 1, UpdatedAt: now()}
	if err = tx.Create(&name).Error; err != nil {
		return nil, err
	}
	var ex Execution
	if err = tx.Take(&ex, "id = ?", id).Error; err != nil {
		return nil, err
	}
	if b.Notification != nil {
		if _, err = a.persistTaskNotification(tx, p, ex, binding, taskNotificationInput{RecipientID: b.Notification.RecipientID, RemindAt: b.Notification.RemindAt}); err != nil {
			return nil, err
		}
	}
	view, err := validationTaskViewWithNotification(tx, ex)
	if err != nil {
		return nil, err
	}
	return Result{Status: 202, Body: view}, nil
}

func (a *App) confirmPlatformValidationTask(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	ex, err := a.platformValidationExecution(lock(tx), p, r.PathValue("execution_id"))
	if err != nil {
		return nil, err
	}
	var b platformValidationConfirm
	if err = decode(r, &b); err != nil {
		return nil, err
	}
	lower, err := a.platformValidationWaitRevision(tx, ex)
	if err != nil {
		return nil, err
	}
	if b.ExpectedRevision < lower || b.ExpectedRevision > ex.Revision {
		return nil, fail("REVISION_CONFLICT", 409)
	}
	// A durable owner decision is an audit fact, not an invented resource event.
	return idem(tx, p, r.Header.Get("Idempotency-Key"), "platform-validation.confirm:"+ex.ID, b, func() (any, error) {
		if err = audit(tx, p, "platform-validation.confirm", ex.BrandID, platformValidationApplication, "success", map[string]any{"execution_id": ex.ID, "requested_revision": b.ExpectedRevision, "accepted_revision": ex.Revision, "lease_id": ex.LeaseID, "fencing_token": ex.Fence, "event_revision": ex.EventRevision}); err != nil {
			return nil, err
		}
		return validationTaskViewWithNotification(tx, ex)
	})
}

func (a *App) platformValidationWaitRevision(tx *gorm.DB, ex Execution) (int64, error) {
	s := a.platformValidationScope()
	if s == nil || !s.matches(ex) || ex.ResourceID != s.ResourceID || ex.State != "WAITING_FOR_USER" || ex.EventRevision != 2 {
		return 0, fail("REVISION_CONFLICT", 409)
	}
	trusted, err := trustedTaskNotificationWait(tx, ex, 2)
	if err != nil {
		return 0, err
	}
	if !trusted {
		return 0, fail("REVISION_CONFLICT", 409)
	}
	var resource Resource
	if err = tx.Take(&resource, "id = ?", ex.ResourceID).Error; err != nil {
		return 0, err
	}
	if resource.OwnerSubject != s.ResourceID || resource.EmployeeID != s.EmployeeID || resource.Kind != "SERVER_WORKER" || resource.Generation != 1 {
		return 0, fail("REVISION_CONFLICT", 409)
	}
	var events []ResourceEvent
	if err = tx.Where("execution_id = ?", ex.ID).Find(&events).Error; err != nil {
		return 0, err
	}
	for _, event := range events {
		if mapInt(event.Report, "event_revision") != 2 {
			continue
		}
		lower := mapInt(event.Receipt, "execution_revision")
		if event.Sender != digest([]any{resource.ID, resource.Generation}) || event.ContentHash != digest(event.Report) || lower < 1 || lower > ex.Revision {
			return 0, fail("REVISION_CONFLICT", 409)
		}
		return lower, nil
	}
	return 0, fail("REVISION_CONFLICT", 409)
}

func platformValidationConfirmationExists(tx *gorm.DB, ex Execution, expectedRevision int64) (bool, error) {
	if ex.LeaseID == "" || ex.Fence < 1 {
		return false, nil
	}
	var rows []AuditEvent
	if err := tx.Where("action = ? AND actor_id = ? AND brand_id = ? AND application_id = ? AND status = ?", "platform-validation.confirm", ex.EmployeeID, ex.BrandID, platformValidationApplication, "success").Find(&rows).Error; err != nil {
		return false, err
	}
	for _, row := range rows {
		d := row.Details
		if row.ContentHash == digest(d) && mapString(d, "execution_id") == ex.ID && mapString(d, "lease_id") == ex.LeaseID && mapInt(d, "fencing_token") == ex.Fence && mapInt(d, "event_revision") == 2 && (expectedRevision == 0 || mapInt(d, "accepted_revision") == expectedRevision) {
			return true, nil
		}
	}
	return false, nil
}

func validationRequest(pathKey, id string, body any) *http.Request {
	r, _ := http.NewRequest(http.MethodPost, "https://internal.invalid", bytes.NewReader(mustJSON(body)))
	r.SetPathValue(pathKey, id)
	return r
}

// This verifier is limited to the in-process pure digest algorithm. It is not
// evidence of an external browser, device, or business system being cleaned up.
type validationClosure struct{ scope *isolatedExecutionScope }

func (validationClosure) Synthetic() bool { return false }
func (v validationClosure) Verify(ex *Execution, refs map[string]any) bool {
	return v.scope.matches(*ex) && ex.Kind == "SERVER_WORKER" && ex.State == "EXECUTION_COMPLETED" &&
		contains([]string{"validation-digest", "validation-confirmation"}, mapString(ex.Envelope, "task_type")) &&
		ex.ResultRef == "validation-result-"+textHash(mapString(ex.Envelope, "task_id"))[:32] &&
		refs["stop_evidence_ref"] == "validation-stop-"+ex.ID && refs["cleanup_evidence_ref"] == "validation-clean-"+ex.ID
}

// RunPlatformValidationWorker executes only the closed deterministic module.
// No credentials, arbitrary scripts, network targets, or legacy queues are used.
func (a *App) RunPlatformValidationWorker(ctx context.Context) error {
	if a.Config.PlatformValidation == nil {
		return fail("PLATFORM_VALIDATION_NOT_AVAILABLE", 503)
	}
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	for {
		if err := a.RunPlatformValidationPass(ctx); err != nil {
			return err
		}
		select {
		case <-ctx.Done():
			return nil
		case <-ticker.C:
		}
	}
}

func (a *App) RunPlatformValidationPass(ctx context.Context) error {
	s := a.platformValidationScope()
	if s == nil || !s.valid() {
		return fail("PLATFORM_VALIDATION_NOT_AVAILABLE", 503)
	}
	return coreTransaction(a.DB.WithContext(ctx), func(tx *gorm.DB) error {
		p := Principal{Kind: "employee", EmployeeID: s.EmployeeID, Subject: s.EmployeeID}
		if _, err := a.platformValidationOwner(tx, p); err != nil {
			return err
		}
		at := now()
		resource := Resource{ID: s.ResourceID, OwnerSubject: s.ResourceID, EmployeeID: s.EmployeeID, Kind: "SERVER_WORKER", Generation: 1, RuntimeVersion: "1.0.0", Capabilities: []string{"validation-digest"}, State: "READY", Revision: 1, LastHeartbeat: &at}
		if err := tx.Clauses(clause.OnConflict{DoNothing: true}).Create(&resource).Error; err != nil {
			return err
		}
		if err := lock(tx).Take(&resource, "id = ?", s.ResourceID).Error; err != nil {
			return err
		}
		if resource.OwnerSubject != s.ResourceID || resource.EmployeeID != s.EmployeeID || resource.Kind != "SERVER_WORKER" || resource.Generation != 1 {
			return fail("PERMISSION_DENIED", 403)
		}
		if !contains([]string{"READY", "BUSY"}, resource.State) {
			return nil
		}
		if err := tx.Model(&resource).Update("last_heartbeat", at).Error; err != nil {
			return err
		}
		var schedules []reviewSchedule
		if err := lock(tx).Where("brand_id = ? AND application_id = ? AND employee_id = ? AND status = ? AND due_at <= ?", s.BrandID, s.ApplicationID, s.EmployeeID, "SCHEDULED", at).Order("due_at,id").Limit(20).Find(&schedules).Error; err != nil {
			return err
		}
		for _, row := range schedules {
			var ex Execution
			if err := s.executions(lock(tx)).Take(&ex, "id = ?", row.ExecutionID).Error; err != nil {
				return err
			}
			if ex.State != "SCHEDULED" || mapString(ex.Envelope, "task_id") != row.TaskID {
				return fail("PLATFORM_VALIDATION_STATE_CONFLICT", 409)
			}
			if !ex.ExpiresAt.After(at) {
				if err := transitionSchedule(tx, &row, "EXPIRED", "EXPIRED"); err != nil {
					return err
				}
				continue
			}
			if err := lockNotificationAuthorization(tx, ex); err != nil {
				return err
			}
			if _, err := a.platformValidationOwner(tx, p); err != nil {
				return err
			}
			if err := armReauthorize(tx, ex); err != nil {
				return err
			}
			if err := transitionSchedule(tx, &row, "DISPATCHED", "QUEUED"); err != nil {
				return err
			}
		}
		rp := Principal{Kind: "resource", Subject: s.ResourceID, ResourceID: s.ResourceID, ResourceGeneration: resource.Generation}
		var ex Execution
		err := s.executions(lock(tx)).Where("resource_id = ? AND closure_state = ?", s.ResourceID, "").First(&ex).Error
		if errors.Is(err, gorm.ErrRecordNotFound) {
			var candidate Execution
			err = s.executions(tx).Where("state = ? AND expires_at > ?", "QUEUED", at).Order("created_at,id").First(&candidate).Error
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return nil
			}
			if err != nil {
				return err
			}
			if err := lockNotificationAuthorization(tx, candidate); err != nil {
				return err
			}
			if _, err := a.platformValidationOwner(tx, p); err != nil {
				return err
			}
			if _, err = a.armClaimScoped(tx, validationRequest("resource_id", s.ResourceID, map[string]any{"resource_generation": resource.Generation, "expected_revision": resource.Revision, "idempotency_key": newID()}), rp, s); err != nil {
				return err
			}
			return nil
		}
		if err != nil {
			return err
		}
		if err := lockNotificationAuthorization(tx, ex); err != nil {
			return err
		}
		if _, err := a.platformValidationOwner(tx, p); err != nil {
			return err
		}
		if ex.State == "OUTCOME_UNKNOWN" {
			return nil
		}
		if ex.LeaseExpiresAt == nil || !ex.LeaseExpiresAt.After(at) {
			_, err := armUnknown(tx, rp, &ex, &resource, "")
			return err
		}
		lease := armLease{ResourceID: resource.ID, Generation: resource.Generation, LeaseID: ex.LeaseID, Fence: ex.Fence, Revision: ex.Revision, Key: newID()}
		if ex.State == "EXECUTION_COMPLETED" {
			lease.Revision = ex.Revision
			lease.Key = newID()
			lease.StopRef = "validation-stop-" + ex.ID
			lease.CleanupRef = "validation-clean-" + ex.ID
			lease.CleanupState = "VERIFIED"
			_, err = a.armCloseWithVerifier(tx, validationRequest("execution_id", ex.ID, lease), rp, validationClosure{scope: s})
			return err
		}
		if ex.State == "OUTCOME_UNKNOWN" || armTerminal(ex.State) {
			return nil
		}
		if ex.LeaseExpiresAt.Sub(at) <= time.Duration(a.Config.LeaseSeconds)*time.Second/2 {
			if _, err = a.armRenew(tx, validationRequest("execution_id", ex.ID, lease), rp); err != nil {
				return err
			}
			if err = tx.Take(&ex, "id = ?", ex.ID).Error; err != nil {
				return err
			}
		}
		next := ""
		switch ex.State {
		case "CLAIMED":
			next = "RUNNING"
		case "RUNNING":
			if mapString(ex.Envelope, "task_type") == "validation-confirmation" && ex.EventRevision == 1 {
				next = "WAITING_FOR_USER"
			} else {
				next = "UPLOAD_PENDING"
			}
		case "WAITING_FOR_USER":
			var confirmed bool
			if confirmed, err = platformValidationConfirmationExists(tx, ex, 0); err != nil {
				return err
			}
			if confirmed {
				next = "RUNNING"
			}
		case "UPLOAD_PENDING":
			next = "VALIDATING"
		case "VALIDATING":
			next = "EXECUTION_COMPLETED"
		}
		if next == "" {
			return nil
		}
		report := copyMap(ex.Envelope)
		report["message_type"] = "EXECUTION_REPORT"
		report["execution_id"] = ex.ID
		report["lease_id"] = ex.LeaseID
		report["fencing_token"] = ex.Fence
		report["event_id"] = "validation-event-" + ex.ID + "-" + string(rune('a'+ex.EventRevision))
		report["event_revision"] = ex.EventRevision + 1
		report["status"] = next
		report["progress"] = 0
		report["result_ref"] = nil
		report["error_code"] = nil
		if next == "EXECUTION_COMPLETED" {
			report["progress"] = 100
			report["result_ref"] = "validation-result-" + textHash(mapString(ex.Envelope, "task_id"))[:32]
		}
		_, err = a.armReport(tx, validationRequest("execution_id", ex.ID, report), rp)
		return err
	})
}
