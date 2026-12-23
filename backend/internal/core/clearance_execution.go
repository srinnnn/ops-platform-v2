package core

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"

	"gorm.io/gorm"
)

const clearanceSessionPattern = "POST /api/core/v1/automation/resources/{resource_id}/clearance-session"
const clearanceRollbackType = "clearance-rollback"

func clearanceRollbackID(original string) string {
	return "rollback-" + digest([]string{"p3-clearance", original})
}

func (a *App) clearanceSessionEnabled() bool {
	return a.Config.ClearanceExecutionEnabled && a.Config.EmployeeDeviceBindings &&
		(a.Config.Mode == "test" || a.Config.Mode == "production")
}

func (a *App) clearanceTaskEnabled() bool {
	return a.clearanceSessionEnabled() || (a.Config.Mode == "test" && a.Identity != nil && a.Identity.Synthetic())
}

// Keep the resource used for lease fencing separate from the bound device.
// Each operation authenticates the original device and rechecks the binding.
func (a *App) useClearanceSession(tx *gorm.DB, r *http.Request, device Principal) (any, error) {
	if !a.Config.EmployeeDeviceBindings || (a.Config.Mode != "test" && a.Config.Mode != "production") || device.Kind != "resource" || !device.Scopes["device.heartbeat"] {
		return nil, fail("RESOURCE_NOT_FOUND", 404)
	}
	var input struct {
		ExecutionID string          `json:"execution_id"`
		Action      string          `json:"action"`
		Body        json.RawMessage `json:"body"`
	}
	r.Body = http.MaxBytesReader(nil, r.Body, 16<<10)
	if err := decode(r, &input); err != nil {
		return nil, err
	}
	if r.URL.RawQuery != "" || !validID(input.ExecutionID) || !contains([]string{"claim", "renew", "report", "read"}, input.Action) {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	if !a.clearanceSessionEnabled() && input.Action != "read" {
		return nil, fail("RESOURCE_NOT_FOUND", 404)
	}
	var ex Execution
	if err := authorizationLookup(tx.Take(&ex, "id = ?", input.ExecutionID).Error, "RESOURCE_NOT_FOUND", 404); err != nil {
		return nil, err
	}
	task := mapString(ex.Envelope, "task_id")
	runtimeID := "clearance-" + digest([]string{input.ExecutionID, device.ResourceID})
	scope, err := a.clearanceSessionScopeForRead(tx, device, ex.BrandID, task, ex.ID, runtimeID, input.Action == "read")
	if err != nil {
		return nil, err
	}
	runtime := Principal{Kind: "resource", Subject: runtimeID, EmployeeID: device.EmployeeID, ResourceID: runtimeID, ResourceGeneration: 1}
	call := r.Clone(r.Context())
	call.Body = io.NopCloser(bytes.NewReader(input.Body))
	call.SetPathValue("resource_id", runtimeID)
	call.SetPathValue("execution_id", ex.ID)
	if input.Action == "read" {
		var request struct {
			EventID string `json:"event_id"`
		}
		if err := decode(call, &request); err != nil || !validID(request.EventID) {
			return nil, fail("VALIDATION_ERROR", 422)
		}
		if ex.State != "EXECUTION_COMPLETED" || ex.ClosureState != "RECEIVED" {
			return nil, fail("CLEARANCE_READBACK_REQUIRED", 409)
		}
		var event ResourceEvent
		sender := digest([]any{runtimeID, int64(1)})
		if err := authorizationLookup(tx.Take(&event, "sender = ? AND event_id = ? AND execution_id = ?",
			sender, request.EventID, ex.ID).Error, "RESOURCE_NOT_FOUND", 404); err != nil {
			return nil, err
		}
		result, ok := event.Receipt["clearance_result"].(map[string]any)
		if !ok || mapString(event.Report, "status") != "EXECUTION_COMPLETED" ||
			mapString(result, "task_id") != task || mapString(result, "category_id") != ex.ResultRef ||
			event.Receipt["business_validation_required"] != false {
			return nil, fail("CLEARANCE_READBACK_REQUIRED", 409)
		}
		return map[string]any{"execution_id": ex.ID, "task_id": task, "dispatch_state": ex.State,
			"result_ref": ex.ResultRef, "receipt": event.Receipt}, nil
	}
	if input.Action != "claim" {
		assigned, _, err := armResourceExecution(tx, runtime, ex.ID, input.Action == "report")
		if err != nil {
			return nil, err
		}
		var account AccountLock
		if err := authorizationLookup(lock(tx).Take(&account, "account_ref = ?", assigned.AccountRef).Error, "LEASE_CONFLICT", 409); err != nil {
			return nil, err
		}
		if assigned.ClosureState != "RECEIVED" && (account.ExecutionID != assigned.ID || account.Fence != assigned.Fence) {
			return nil, fail("STALE_FENCE", 409)
		}
		ex = assigned
	}
	switch input.Action {
	case "renew":
		receipt, err := a.armRenew(tx, call, runtime)
		if err != nil {
			return nil, err
		}
		// The device stays bound separately. A successful renewal is also
		// liveness evidence for this execution's temporary resource.
		if _, ok := receipt.(map[string]any); ok {
			if err := tx.Model(&Resource{}).Where("id = ? AND state = ?", runtimeID, "BUSY").
				UpdateColumn("last_heartbeat", now()).Error; err != nil {
				return nil, err
			}
		}
		return receipt, nil
	case "report":
		return a.reportClearance(tx, call, runtime, ex)
	}

	var claim struct {
		Key string `json:"idempotency_key"`
	}
	if err := decode(call, &claim); err != nil || !validID(claim.Key) {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	var resource Resource
	row := lock(tx).Where("id = ?", runtimeID).Limit(1).Find(&resource)
	if row.Error != nil {
		return nil, row.Error
	}
	if row.RowsAffected == 0 {
		if ex.State != "QUEUED" || ex.ResourceID != "" {
			return nil, fail("LEASE_CONFLICT", 409)
		}
		stamp := now()
		resource = Resource{ID: runtimeID, EmployeeID: device.EmployeeID, OwnerSubject: device.EmployeeID,
			Kind: "EMPLOYEE_AGENT", RuntimeVersion: "1.0.0", Generation: 1, Revision: 1,
			State: "READY", LastHeartbeat: &stamp, Capabilities: []string{"clearance"}}
		if err := tx.Create(&resource).Error; err != nil {
			return nil, err
		}
	}
	// Claim retries must send the original request body to the shared
	// idempotency ledger even after the resource revision has advanced.
	call.Body = io.NopCloser(bytes.NewReader(mustJSON(armClaim{Generation: 1, Revision: 1, Key: claim.Key})))
	claimed, err := a.armClaimScoped(tx, call, runtime, scope)
	if err != nil {
		return nil, err
	}
	receipt, ok := claimed.(map[string]any)
	if !ok {
		return reviewStartResponse(claimed), nil
	}
	if receipt["assignment"] == nil {
		return nil, fail("CLEARANCE_LEASE_UNAVAILABLE", 409)
	}
	ws := workspaceScope{service: a.Config.SharedWorkload.ServiceID, module: "P3", app: clearanceWorkspaceApplication, brand: ex.BrandID}
	frozen, err := findWorkspace(tx, ws, task)
	if err != nil {
		return nil, err
	}
	var plan map[string]any
	if err := json.Unmarshal([]byte(frozen.Payload), &plan); err != nil || plan == nil {
		return nil, fail("CLEARANCE_SCOPE_INVALID", 403)
	}
	plan["task_id"] = task
	result := copyMap(receipt)
	result["task"] = plan
	result["resource_id"] = runtimeID
	result["resource_generation"] = 1
	if mapString(ex.Envelope, "task_type") == clearanceRollbackType {
		original, err := a.clearanceRollbackSource(tx, scope, ex.ID)
		if err != nil {
			return nil, err
		}
		result["rollback_of"] = map[string]any{"execution_id": original.ID, "category_id": original.ResultRef}
	}
	return reviewStartResponse(result), nil
}

func (a *App) reportClearance(tx *gorm.DB, r *http.Request, p Principal, ex Execution) (any, error) {
	var body map[string]any
	if err := decode(r, &body); err != nil {
		return nil, err
	}
	event, wrapped := body["event"].(map[string]any)
	if !wrapped {
		if mapString(body, "status") == "EXECUTION_COMPLETED" || ex.ClosureState != "" {
			return nil, fail("CLEARANCE_COMPLETION_PROOF_REQUIRED", 409)
		}
		r.Body = io.NopCloser(bytes.NewReader(mustJSON(body)))
		return a.armReport(tx, r, p)
	}
	result, ok := body["clearance_result"].(map[string]any)
	if !ok || len(body) != 2 || len(result) != 8 || result["bridge_stopped"] != true ||
		mapString(event, "status") != "EXECUTION_COMPLETED" ||
		!validID(mapString(result, "category_id")) || mapString(event, "result_ref") != mapString(result, "category_id") {
		return nil, fail("CLEARANCE_COMPLETION_PROOF_INVALID", 422)
	}
	task := mapString(ex.Envelope, "task_id")
	workspace := workspaceScope{service: a.Config.SharedWorkload.ServiceID, module: "P3", app: clearanceWorkspaceApplication, brand: ex.BrandID}
	frozen, err := findWorkspace(tx, workspace, task)
	if err != nil {
		return nil, err
	}
	var plan clearanceFrozenScope
	if json.Unmarshal([]byte(frozen.Payload), &plan) != nil || mapString(result, "task_id") != task ||
		mapString(result, "preview_sha256") != plan.Preview || mapString(result, "members_sha256") != plan.Members ||
		mapInt(result, "member_count") != int64(plan.MemberCount) || mapInt(result, "batch_count") != int64(len(plan.Batches)) {
		return nil, fail("CLEARANCE_COMPLETION_PROOF_INVALID", 422)
	}
	if mapString(ex.Envelope, "task_type") == clearanceRollbackType {
		var binding serviceTaskBinding
		key := bindingID(a.Config.SharedWorkload.ServiceID, task)
		if err := tx.Take(&binding, "id = ?", key).Error; err != nil {
			return nil, err
		}
		var original Execution
		if err := tx.Take(&original, "id = ?", binding.ExecutionID).Error; err != nil {
			return nil, err
		}
		if mapString(result, "sync") != "分类已回滚" || mapString(result, "category_id") != original.ResultRef {
			return nil, fail("CLEARANCE_COMPLETION_PROOF_INVALID", 422)
		}
	} else if mapString(result, "sync") != "人工确认，非程序验证" {
		return nil, fail("CLEARANCE_COMPLETION_PROOF_INVALID", 422)
	}
	sender := digest([]any{p.Subject, p.ResourceGeneration})
	if ex.ClosureState == "RECEIVED" {
		var saved ResourceEvent
		err := authorizationLookup(tx.Take(&saved, "sender = ? AND event_id = ? AND execution_id = ?", sender,
			mapString(event, "event_id"), ex.ID).Error, "LEASE_CONFLICT", 409)
		if err != nil {
			return nil, err
		}
		if saved.ContentHash != digest(event) || digest(saved.Receipt["clearance_result"]) != digest(result) {
			return nil, fail("IDEMPOTENCY_CONFLICT", 409)
		}
		reply := copyMap(saved.Receipt)
		reply["duplicate"] = true
		return reply, nil
	}
	if ex.State != "VALIDATING" {
		return nil, fail("INVALID_STATE_TRANSITION", 409)
	}
	r.Body = io.NopCloser(bytes.NewReader(mustJSON(event)))
	out, err := a.armReport(tx, r, p)
	if err != nil {
		return nil, err
	}
	var updated Execution
	if err := tx.Take(&updated, "id = ?", ex.ID).Error; err != nil {
		return nil, err
	}
	if updated.State != "EXECUTION_COMPLETED" {
		return out, nil // The common report handler recorded an expired lease.
	}
	freed := tx.Model(&AccountLock{}).Where("account_ref = ? AND execution_id = ? AND fence = ?", ex.AccountRef, ex.ID, ex.Fence).
		UpdateColumn("execution_id", "")
	if freed.Error != nil || freed.RowsAffected != 1 {
		return nil, fail("STALE_FENCE", 409)
	}
	if err := tx.Model(&updated).UpdateColumn("closure_state", "RECEIVED").Error; err != nil {
		return nil, err
	}
	if err := tx.Model(&Resource{}).Where("id = ?", p.ResourceID).
		UpdateColumns(map[string]any{"state": "OFFLINE", "revision": gorm.Expr("revision + 1")}).Error; err != nil {
		return nil, err
	}
	reply := out.(map[string]any)
	reply["business_validation_required"] = false
	reply["clearance_result"] = result
	persist := tx.Model(&ResourceEvent{}).Where("sender = ? AND event_id = ? AND execution_id = ?", sender,
		mapString(event, "event_id"), ex.ID).Update("receipt", string(mustJSON(reply)))
	if persist.Error != nil || persist.RowsAffected != 1 {
		return nil, fail("CLEARANCE_RECEIPT_INVALID", 503)
	}
	return reply, audit(tx, p, "automation.clearance.complete", ex.BrandID, task, "success",
		map[string]any{"execution_id": ex.ID, "category_id": updated.ResultRef, "member_count": plan.MemberCount, "sync": result["sync"]})
}

// clearanceSessionScope connects an authenticated bound device to a separate
// execution resource. It is internal only: the resource must be created by a
// task-specific session issuer, never accepted from an HTTP caller as authority.
func (a *App) clearanceSessionScope(tx *gorm.DB, device Principal, brand, task, executionID, runtimeResourceID string) (*isolatedExecutionScope, error) {
	return a.clearanceSessionScopeForRead(tx, device, brand, task, executionID, runtimeResourceID, false)
}

func (a *App) clearanceSessionScopeForRead(tx *gorm.DB, device Principal, brand, task, executionID, runtimeResourceID string, readOnly bool) (*isolatedExecutionScope, error) {
	denied := fail("PERMISSION_DENIED", 403)
	if (!a.clearanceTaskEnabled() && !readOnly) ||
		device.Kind != "resource" || !validID(device.EmployeeID) || !validID(executionID) || !validID(runtimeResourceID) {
		return nil, denied
	}
	owner := Principal{Kind: "employee", Subject: device.EmployeeID, EmployeeID: device.EmployeeID}
	scope, err := a.clearanceTaskScope(tx, owner, brand, task, readOnly)
	if err != nil || scope == nil || scope.ResourceID != device.ResourceID {
		return nil, denied
	}
	var bound employeeDeviceBinding
	if err := tx.Take(&bound, "resource_id = ? AND employee_id = ? AND generation = ?", device.ResourceID, device.EmployeeID, device.ResourceGeneration).Error; err != nil {
		return nil, denied
	}
	if _, err := a.activeReviewDevice(tx, bound, false); err != nil {
		return nil, denied
	}
	binding, err := readActiveReviewBinding(lock(tx), a.Config.SharedWorkload.ServiceID, SharedTaskScope{ModuleID: "P3", BrandID: brand, ApplicationID: clearanceWorkspaceApplication, TaskID: task})
	if err != nil || binding.EmployeeID != device.EmployeeID || binding.ExecutionID == "" {
		return nil, denied
	}
	var execution Execution
	if err := tx.Take(&execution, "id = ?", executionID).Error; err != nil || !scope.matches(execution) || execution.Kind != "EMPLOYEE_AGENT" || !execution.ExpiresAt.After(now()) {
		return nil, denied
	}
	if mapString(execution.Envelope, "task_type") == clearanceRollbackType {
		if _, err := a.clearanceRollbackSource(tx, scope, execution.ID); err != nil {
			return nil, err
		}
	} else if binding.ExecutionID != executionID || mapString(execution.Envelope, "task_type") != "clearance" {
		return nil, denied
	}
	if runtimeResourceID == device.ResourceID {
		return nil, denied
	}
	result := *scope
	result.ResourceID = runtimeResourceID
	result.ClearanceExecutionID = executionID
	return &result, nil
}

// queueClearanceExecution binds the immutable workspace to one Core execution.
func (a *App) queueClearanceExecution(tx *gorm.DB, p Principal, brand, task string) (any, error) {
	if !a.clearanceTaskEnabled() {
		return nil, fail("RESOURCE_NOT_FOUND", 404)
	}
	scope, err := a.clearanceTaskExecutionScope(tx, p, brand, task)
	if err != nil {
		return nil, err
	}
	bindingScope := SharedTaskScope{ModuleID: "P3", BrandID: brand, ApplicationID: clearanceWorkspaceApplication, TaskID: task}
	binding, err := readActiveReviewBinding(lock(tx), a.Config.SharedWorkload.ServiceID, bindingScope)
	if err != nil {
		return nil, err
	}
	if binding.EmployeeID != p.EmployeeID {
		return nil, fail("PERMISSION_DENIED", 403)
	}
	if binding.ExecutionID != "" {
		var existing Execution
		if err := authorizationLookup(tx.Take(&existing, "id = ?", binding.ExecutionID).Error, "RESOURCE_NOT_FOUND", 404); err != nil {
			return nil, err
		}
		if !scope.matches(existing) || existing.Kind != "EMPLOYEE_AGENT" {
			return nil, fail("TASK_BINDING_CONFLICT", 409)
		}
		return armReceipt(existing), nil
	}
	ex, err := a.createClearanceExecution(tx, scope, newID(), "clearance", *binding.ExpiresAt)
	if err != nil {
		return nil, err
	}
	updated := tx.Model(&serviceTaskBinding{}).Where("id = ? AND execution_id = ? AND revision = ?", binding.ID, "", binding.Revision).Update("execution_id", ex.ID)
	if updated.Error != nil {
		return nil, updated.Error
	}
	if updated.RowsAffected != 1 {
		return nil, fail("TASK_BINDING_CONFLICT", 409)
	}
	if err := audit(tx, p, "automation.clearance.enqueue", brand, task, "success", map[string]any{"execution_id": ex.ID}); err != nil {
		return nil, err
	}
	return armReceipt(ex), nil
}

func (a *App) createClearanceExecution(tx *gorm.DB, scope *isolatedExecutionScope, id, taskType string, deadline time.Time) (Execution, error) {
	issued := now().UTC().Truncate(time.Second)
	expires := earliestReviewSessionTime(issued.Add(2*time.Hour), deadline).UTC().Truncate(time.Second)
	if !expires.After(now()) {
		return Execution{}, fail("TASK_BINDING_CONFLICT", 409)
	}
	key := scope.TaskID
	if taskType == clearanceRollbackType {
		key = id
	}
	envelope := map[string]any{"protocol_version": "1.1-draft.1", "message_type": "EXECUTION_REQUEST", "source_application": "ops-p3-config", "task_id": scope.TaskID, "task_type": taskType, "brand_id": scope.BrandID, "application_id": clearanceWorkspaceApplication, "target_account_ref": scope.AccountRef, "execution_target": "EMPLOYEE_AGENT", "payload_schema_version": "1.0.0", "payload_ref": scope.TaskID, "issued_at": issued.Format(time.RFC3339), "expires_at": expires.Format(time.RFC3339), "idempotency_key": key, "required_runtime_capabilities": []any{"clearance"}, "required_agent_version": "1.0.0"}
	if _, err := parseEnvelope(envelope, "EXECUTION_REQUEST"); err != nil {
		return Execution{}, err
	}
	ex := Execution{ID: id, SourceApplication: "ops-p3-config", EmployeeID: scope.EmployeeID, BrandID: scope.BrandID, AccountRef: scope.AccountRef, Kind: "EMPLOYEE_AGENT", Envelope: envelope, State: "QUEUED", Revision: 1, ExpiresAt: expires, CreatedAt: now()}
	if err := armReauthorize(tx, ex); err != nil {
		return Execution{}, err
	}
	if err := tx.Create(&ex).Error; err != nil {
		return Execution{}, err
	}
	return ex, nil
}

func (a *App) clearanceRollbackSource(tx *gorm.DB, scope *isolatedExecutionScope, rollbackID string) (Execution, error) {
	var original Execution
	owner := Principal{Kind: "employee", Subject: scope.EmployeeID, EmployeeID: scope.EmployeeID}
	if err := authorize(tx, owner, scope.BrandID, "P3", clearanceWorkspaceApplication, "rollback"); err != nil {
		return original, err
	}
	key := SharedTaskScope{ModuleID: "P3", BrandID: scope.BrandID, ApplicationID: clearanceWorkspaceApplication, TaskID: scope.TaskID}
	bound, err := readActiveReviewBinding(lock(tx), a.Config.SharedWorkload.ServiceID, key)
	if err != nil {
		return original, err
	}
	if bound.EmployeeID != scope.EmployeeID || bound.ExecutionID == "" ||
		(rollbackID != "" && rollbackID != clearanceRollbackID(bound.ExecutionID)) {
		return original, fail("PERMISSION_DENIED", 403)
	}
	if err := tx.Take(&original, "id = ?", bound.ExecutionID).Error; err != nil {
		return original, err
	}
	if !scope.matches(original) || original.Kind != "EMPLOYEE_AGENT" || mapString(original.Envelope, "task_type") != "clearance" ||
		original.State != "EXECUTION_COMPLETED" || original.ClosureState != "RECEIVED" || !validID(original.ResultRef) {
		return original, fail("CLEARANCE_ROLLBACK_OWNERSHIP_REQUIRED", 409)
	}
	return original, nil
}

func (a *App) queueClearanceRollback(tx *gorm.DB, p Principal, brand, task string, deadline time.Time) (any, error) {
	scope, err := a.clearanceTaskExecutionScope(tx, p, brand, task)
	if err != nil {
		return nil, err
	}
	original, err := a.clearanceRollbackSource(tx, scope, "")
	if err != nil {
		return nil, err
	}
	var existing Execution
	id := clearanceRollbackID(original.ID)
	if err := tx.Take(&existing, "id = ?", id).Error; err == nil {
		if !scope.matches(existing) || mapString(existing.Envelope, "task_type") != clearanceRollbackType {
			return nil, fail("TASK_BINDING_CONFLICT", 409)
		}
		return armReceipt(existing), nil
	} else if !errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, err
	}
	ex, err := a.createClearanceExecution(tx, scope, id, clearanceRollbackType, deadline)
	if err != nil {
		return nil, err
	}
	return armReceipt(ex), audit(tx, p, "automation.clearance.rollback.enqueue", brand, task, "success",
		map[string]any{"execution_id": id, "original_execution_id": original.ID, "category_id": original.ResultRef})
}

func (a *App) enqueueClearanceTask(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	if !a.clearanceTaskEnabled() || p.Kind != "employee" {
		return nil, fail("RESOURCE_NOT_FOUND", 404)
	}
	login, err := readLoginSessionDB(tx, r)
	if err != nil {
		return nil, err
	}
	if login.EmployeeID != p.EmployeeID {
		return nil, fail("PERMISSION_DENIED", 403)
	}
	if err := a.checkCSRF(r, login); err != nil {
		return nil, err
	}
	var body struct {
		BrandID string `json:"brand_id"`
	}
	r.Body = http.MaxBytesReader(nil, r.Body, 4096)
	if err := decode(r, &body); err != nil {
		return nil, err
	}
	if r.URL.RawQuery != "" || !validID(body.BrandID) || !validID(r.PathValue("task_id")) {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	if strings.HasSuffix(r.URL.Path, "/rollback") {
		if !a.clearanceSessionEnabled() {
			return nil, fail("RESOURCE_NOT_FOUND", 404)
		}
		return a.queueClearanceRollback(tx, p, body.BrandID, r.PathValue("task_id"), login.ExpiresAt)
	}
	return a.queueClearanceExecution(tx, p, body.BrandID, r.PathValue("task_id"))
}
