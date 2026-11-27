package core

import (
	"bytes"
	"errors"
	"net/http"
	"net/http/httptest"
	"reflect"
	"testing"
	"time"

	"gorm.io/gorm"
)

type testRecoveryVerifier struct{ ExecutionID, Reference, State string }

func (*testRecoveryVerifier) Synthetic() bool { return true }
func (v *testRecoveryVerifier) Reconcile(ex *Execution, _ Principal, ref string) (string, error) {
	if ex.ID != v.ExecutionID || ref != v.Reference {
		return "", fail("RECOVERY_EVIDENCE_INVALID", 422)
	}
	return v.State, nil
}

type testClosureVerifier struct{ ExecutionID string }

func (*testClosureVerifier) Synthetic() bool { return true }
func (v *testClosureVerifier) Verify(ex *Execution, refs map[string]any) bool {
	return ex.ID == v.ExecutionID && refs["stop_evidence_ref"] == "stop" && refs["cleanup_evidence_ref"] == "clean"
}

func armSeed(t *testing.T) (*App, string) {
	t.Helper()
	a := testApp(t)
	bid := mgSeed(t, a)
	identity := a.Identity.(*SyntheticIdentity)
	identity.Principals["service"] = Principal{Subject: "service", Kind: "service", EmployeeID: "admin", SourceApplication: "ops-p1-data", Scopes: map[string]bool{"automation.enroll": true, "automation.execute": true}}
	a.RuntimePolicy = &SyntheticRuntimePolicy{Enrollments: map[string]Enrollment{"approval": {Subject: "service", EmployeeID: "admin", Kind: "SERVER_WORKER", Version: "1.0.0", Capabilities: []string{"report"}}}}
	return a, bid
}
func armBody(bid, key string) map[string]any {
	return map[string]any{"protocol_version": "1.1-draft.1", "message_type": "EXECUTION_REQUEST", "source_application": "ops-p1-data", "task_id": "task-" + key, "task_type": "report", "application_id": "daily", "brand_id": bid, "target_account_ref": "account", "execution_target": "SERVER_WORKER", "payload_schema_version": "1.0.0", "payload_ref": "data", "issued_at": now().Add(-time.Second).Format(time.RFC3339Nano), "expires_at": now().Add(10 * time.Minute).Format(time.RFC3339Nano), "idempotency_key": key, "required_runtime_capabilities": []string{"report"}, "required_worker_version": "1.0.0"}
}
func armReady(t *testing.T, a *App) string {
	t.Helper()
	res := mgRequest(t, a, "POST", "/automation/resources", "service", "", map[string]any{"enrollment_approval_ref": "approval", "resource_kind": "SERVER_WORKER", "runtime_version": "1.0.0", "capabilities": []string{"report"}, "idempotency_key": newID()}, 201)
	rid := res["resource_id"].(string)
	a.Identity.(*SyntheticIdentity).Principals[rid] = Principal{Subject: rid, Kind: "resource", ResourceID: rid, ResourceGeneration: 1}
	mgRequest(t, a, "POST", "/automation/resources/"+rid+"/heartbeats", rid, "", map[string]any{"resource_generation": 1, "expected_revision": 1, "event_id": newID(), "runtime_version": "1.0.0", "observed_at": now().Format(time.RFC3339Nano)}, 200)
	return rid
}
func armAssigned(t *testing.T) (*App, string, string, map[string]any) {
	t.Helper()
	a, bid := armSeed(t)
	rid := armReady(t, a)
	mgRequest(t, a, "POST", "/automation/executions", "service", "", armBody(bid, "submit"), 202)
	out := mgRequest(t, a, "POST", "/automation/resources/"+rid+"/claims", rid, "", map[string]any{"resource_generation": 1, "expected_revision": 2, "idempotency_key": "claim"}, 200)
	return a, bid, rid, out["assignment"].(map[string]any)
}
func TestAutomationClaimsReportsAndUnverifiedCleanup(t *testing.T) {
	a, _, rid, assignment := armAssigned(t)
	eid := assignment["execution_id"].(string)
	report := copyMap(assignment)
	report["message_type"] = "EXECUTION_REPORT"
	report["event_id"] = "event"
	report["event_revision"] = 1
	report["status"] = "RUNNING"
	report["progress"] = 1
	report["result_ref"] = nil
	report["error_code"] = nil
	first := mgRequest(t, a, "POST", "/automation/executions/"+eid+"/events", rid, "", report, 200)
	second := mgRequest(t, a, "POST", "/automation/executions/"+eid+"/events", rid, "", report, 200)
	if first["duplicate"] != false || second["duplicate"] != true {
		t.Fatal("report dedup failed")
	}
	report["progress"] = 2
	mgRequest(t, a, "POST", "/automation/executions/"+eid+"/events", rid, "", report, 409)
	closed := mgRequest(t, a, "POST", "/automation/executions/"+eid+"/closure-evidence", rid, "", map[string]any{"resource_id": rid, "resource_generation": 1, "lease_id": assignment["lease_id"], "fencing_token": assignment["fencing_token"], "expected_revision": 3, "idempotency_key": "close", "stop_evidence_ref": "stop", "cleanup_evidence_ref": "clean", "cleanup_state": "VERIFIED"}, 200)
	if closed["closure_state"] != "REVIEW_REQUIRED" {
		t.Fatal("unverified cleanup accepted")
	}
	var l AccountLock
	if a.DB.First(&l, "account_ref = ?", "account").Error != nil || l.ExecutionID != eid {
		t.Fatal("account lock released")
	}
}
func TestAutomationExpiredLeaseDurablyUnknown(t *testing.T) {
	a, _, rid, assignment := armAssigned(t)
	eid := assignment["execution_id"].(string)
	if e := a.DB.Model(&Execution{}).Where("id = ?", eid).Update("lease_expires_at", now().Add(-time.Second)).Error; e != nil {
		t.Fatal(e)
	}
	mgRequest(t, a, "POST", "/automation/resources/"+rid+"/claims", rid, "", map[string]any{"resource_generation": 1, "expected_revision": 2, "idempotency_key": "claim"}, 503)
	var ex Execution
	a.DB.First(&ex, "id = ?", eid)
	if ex.State != "OUTCOME_UNKNOWN" {
		t.Fatal("unknown safety transition rolled back")
	}
	var lock AccountLock
	a.DB.First(&lock, "account_ref = ?", "account")
	if lock.ExecutionID != eid {
		t.Fatal("expired account released")
	}
}
func TestAutomationSourceModuleAndB2Denied(t *testing.T) {
	a, bid := armSeed(t)
	if e := a.DB.Create(&Application{ID: "publish", ModuleID: "P3", Name: "Publish", Actions: []string{"execute"}, Active: true, Revision: 1}).Error; e != nil {
		t.Fatal(e)
	}
	a.DB.Create(&BrandApplication{BrandID: bid, ApplicationID: "publish", Active: true, Revision: 1})
	b := armBody(bid, "wrong-module")
	b["application_id"] = "publish"
	mgRequest(t, a, "POST", "/automation/executions", "service", "", b, 403)
	b = armBody(bid, "b2")
	b["execution_target"] = "SERVER_EPHEMERAL_BROWSER"
	b["security_approval_ref"] = "unverified"
	mgRequest(t, a, "POST", "/automation/executions", "service", "", b, 403)
}
func TestAutomationRevokeAndReconcileNeverReleaseLocks(t *testing.T) {
	a, _, rid, assignment := armAssigned(t)
	eid := assignment["execution_id"].(string)
	mgRequest(t, a, "POST", "/automation/resources/"+rid+"/revocations", "admin", "", map[string]any{"expected_revision": 3, "reason_code": "security", "idempotency_key": "revoke"}, 200)
	var ex Execution
	a.DB.First(&ex, "id = ?", eid)
	if ex.State != "OUTCOME_UNKNOWN" {
		t.Fatal("revoke did not isolate execution")
	}
	mgRequest(t, a, "POST", "/automation/resources/"+rid+"/claims", rid, "", map[string]any{"resource_generation": 1, "expected_revision": 4, "idempotency_key": "another"}, 403)
	var l AccountLock
	a.DB.First(&l, "account_ref = ?", "account")
	if l.ExecutionID != eid {
		t.Fatal("revocation released lock")
	}
	mgRequest(t, a, "POST", "/automation/reconciliations", "admin", "", map[string]any{"limit": 100}, 200)
}
func TestAutomationEmployeeAgentCannotClaimOthers(t *testing.T) {
	a, bid := armSeed(t)
	for _, id := range []string{"alice", "bob"} {
		if e := a.DB.Create(&Employee{ID: id, Name: id, Status: "ACTIVE", Superadmin: true, Revision: 1}).Error; e != nil {
			t.Fatal(e)
		}
		a.Identity.(*SyntheticIdentity).Principals[id] = Principal{Subject: id, Kind: "service", EmployeeID: id, SourceApplication: "ops-p1-data", Scopes: map[string]bool{"automation.enroll": true, "automation.execute": true}}
	}
	a.RuntimePolicy = &SyntheticRuntimePolicy{Enrollments: map[string]Enrollment{"alice-approval": {Subject: "alice", EmployeeID: "alice", Kind: "EMPLOYEE_AGENT", Version: "1.0.0", Capabilities: []string{"report"}}}}
	registered := mgRequest(t, a, "POST", "/automation/resources", "alice", "", map[string]any{"enrollment_approval_ref": "alice-approval", "resource_kind": "EMPLOYEE_AGENT", "runtime_version": "1.0.0", "capabilities": []string{"report"}, "idempotency_key": "register"}, 201)
	rid := registered["resource_id"].(string)
	a.Identity.(*SyntheticIdentity).Principals[rid] = Principal{Subject: rid, Kind: "resource", EmployeeID: "alice", ResourceID: rid, ResourceGeneration: 1}
	mgRequest(t, a, "POST", "/automation/resources/"+rid+"/heartbeats", rid, "", map[string]any{"resource_generation": 1, "expected_revision": 1, "event_id": "heartbeat", "runtime_version": "1.0.0", "observed_at": now().Format(time.RFC3339Nano)}, 200)
	for _, id := range []string{"bob", "alice"} {
		b := armBody(bid, id)
		b["execution_target"] = "EMPLOYEE_AGENT"
		b["required_agent_version"] = "1.0.0"
		delete(b, "required_worker_version")
		mgRequest(t, a, "POST", "/automation/executions", id, "", b, 202)
	}
	claimed := mgRequest(t, a, "POST", "/automation/resources/"+rid+"/claims", rid, "", map[string]any{"resource_generation": 1, "expected_revision": 2, "idempotency_key": "claim"}, 200)
	if claimed["assignment"].(map[string]any)["task_id"] != "task-alice" {
		t.Fatal("agent received another employee's task")
	}
}

func TestAutomationClosedClaimReplayRejected(t *testing.T) {
	a, _, rid, assignment := armAssigned(t)
	eid := assignment["execution_id"].(string)
	// Trusted closure of a terminal execution releases the slot and account only once.
	if err := a.DB.Model(&Execution{}).Where("id = ?", eid).Updates(map[string]any{"state": "CANCELLED", "revision": 3}).Error; err != nil {
		t.Fatal(err)
	}
	a.ClosureVerifier = &testClosureVerifier{ExecutionID: eid}
	mgRequest(t, a, "POST", "/automation/executions/"+eid+"/closure-evidence", rid, "", map[string]any{
		"resource_id": rid, "resource_generation": 1, "lease_id": assignment["lease_id"], "fencing_token": assignment["fencing_token"],
		"expected_revision": 3, "idempotency_key": "trusted-close", "stop_evidence_ref": "stop", "cleanup_evidence_ref": "clean", "cleanup_state": "VERIFIED",
	}, 200)
	mgRequest(t, a, "POST", "/automation/resources/"+rid+"/claims", rid, "", map[string]any{
		"resource_generation": 1, "expected_revision": 2, "idempotency_key": "claim",
	}, 409)
	if err := a.DB.Model(&Execution{}).Where("id = ?", eid).Update("lease_expires_at", now().Add(-time.Second)).Error; err != nil {
		t.Fatal(err)
	}
	mgRequest(t, a, "POST", "/automation/executions/"+eid+"/lease-renewals", rid, "", map[string]any{
		"resource_id": rid, "resource_generation": 1, "lease_id": assignment["lease_id"], "fencing_token": assignment["fencing_token"],
		"expected_revision": 4, "idempotency_key": "late-renew",
	}, 409)
	mgRequest(t, a, "POST", "/automation/executions/"+eid+"/closure-evidence", rid, "", map[string]any{
		"resource_id": rid, "resource_generation": 1, "lease_id": assignment["lease_id"], "fencing_token": assignment["fencing_token"],
		"expected_revision": 4, "idempotency_key": "new-close-key", "stop_evidence_ref": "stop", "cleanup_evidence_ref": "clean", "cleanup_state": "VERIFIED",
	}, 409)
	var resource Resource
	if err := a.DB.First(&resource, "id = ?", rid).Error; err != nil {
		t.Fatal(err)
	}
	if resource.State != "READY" {
		t.Fatal("replay allocated or changed resource")
	}
}

func TestAutomationTrustedUnknownRecoveryThenSeparateCleanup(t *testing.T) {
	a, bid, rid, assignment := armAssigned(t)
	eid := assignment["execution_id"].(string)
	if err := a.DB.Model(&Execution{}).Where("id = ?", eid).Update("lease_expires_at", now().Add(-time.Second)).Error; err != nil {
		t.Fatal(err)
	}
	mgRequest(t, a, "POST", "/automation/resources/"+rid+"/claims", rid, "", map[string]any{"resource_generation": 1, "expected_revision": 2, "idempotency_key": "claim"}, 503)
	// Disabled business access must not prevent controlled management coordination.
	if err := a.DB.Model(&Brand{}).Where("id = ?", bid).Update("status", "INACTIVE").Error; err != nil {
		t.Fatal(err)
	}
	mgRequest(t, a, "GET", "/automation/executions/"+eid+"?brand_id="+bid, "admin", "", nil, 403)
	mgRequest(t, a, "GET", "/automation/executions/"+eid+"/coordination-evidence?brand_id="+bid, "admin", "", nil, 200)
	body := map[string]any{"brand_id": bid, "expected_revision": 3, "verified_outcome_ref": "approved", "idempotency_key": "recovery"}
	mgRequest(t, a, "POST", "/automation/executions/"+eid+"/reconciliations", "admin", "", body, 503)
	a.RecoveryVerifier = &testRecoveryVerifier{ExecutionID: eid, Reference: "approved", State: "CANCELLED"}
	mgRequest(t, a, "POST", "/automation/executions/"+eid+"/reconciliations", "service", "", body, 403)
	mgRequest(t, a, "POST", "/automation/executions/"+eid+"/reconciliations", "admin", "", body, 200)
	if err := a.DB.Transaction(func(tx *gorm.DB) error {
		var account AccountLock
		var resource Resource
		var ex Execution
		if err := tx.First(&account, "account_ref = ?", "account").Error; err != nil {
			return err
		}
		if err := tx.First(&resource, "id = ?", rid).Error; err != nil {
			return err
		}
		if err := tx.First(&ex, "id = ?", eid).Error; err != nil {
			return err
		}
		if account.ExecutionID != eid || resource.State != "QUARANTINED" || ex.State != "CANCELLED" || ex.RecoveryRef != "approved" {
			t.Fatal("reconciliation released lock or lost outcome")
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	a.ClosureVerifier = &testClosureVerifier{ExecutionID: eid}
	mgRequest(t, a, "POST", "/automation/executions/"+eid+"/closure-evidence", rid, "", map[string]any{
		"resource_id": rid, "resource_generation": 1, "lease_id": assignment["lease_id"], "fencing_token": assignment["fencing_token"],
		"expected_revision": 4, "idempotency_key": "trusted-close", "stop_evidence_ref": "stop", "cleanup_evidence_ref": "clean", "cleanup_state": "VERIFIED",
	}, 200)
	var account AccountLock
	if err := a.DB.First(&account, "account_ref = ?", "account").Error; err != nil {
		t.Fatal(err)
	}
	if account.ExecutionID != "" {
		t.Fatal("verified terminal cleanup did not release account")
	}
}

func TestAutomationClosureAccountLockQueryFailureRollsBack(t *testing.T) {
	app, _, resourceID, assignment := armAssigned(t)
	executionID := assignment["execution_id"].(string)
	if err := app.DB.Model(&Execution{}).Where("id = ?", executionID).Updates(map[string]any{"state": "CANCELLED", "revision": 3}).Error; err != nil {
		t.Fatal(err)
	}
	app.ClosureVerifier = &testClosureVerifier{ExecutionID: executionID}
	path := "/automation/executions/" + executionID + "/closure-evidence"
	body := map[string]any{
		"resource_id": resourceID, "resource_generation": 1, "lease_id": assignment["lease_id"], "fencing_token": assignment["fencing_token"],
		"expected_revision": 3, "idempotency_key": "trusted-close", "stop_evidence_ref": "stop", "cleanup_evidence_ref": "clean", "cleanup_state": "VERIFIED",
	}

	type snapshot struct {
		execution       Execution
		resource        Resource
		account         AccountLock
		auditRows       int64
		idempotencyRows int64
	}
	readState := func() snapshot {
		t.Helper()
		var state snapshot
		for _, err := range []error{
			app.DB.First(&state.execution, "id = ?", executionID).Error,
			app.DB.First(&state.resource, "id = ?", resourceID).Error,
			app.DB.First(&state.account, "account_ref = ?", "account").Error,
			app.DB.Model(&AuditEvent{}).Where("action = ?", "automation.execution.closure").Count(&state.auditRows).Error,
			app.DB.Model(&IdempotencyRecord{}).Count(&state.idempotencyRows).Error,
		} {
			if err != nil {
				t.Fatal(err)
			}
		}
		return state
	}
	before := readState()
	injected := 0
	const callback = "test:closure_account_dependency"
	if err := app.DB.Callback().Query().Before("gorm:query").Register(callback, func(tx *gorm.DB) {
		if tx.Statement.Table == app.DB.NamingStrategy.TableName("AccountLock") {
			injected++
			tx.AddError(errors.New("synthetic-private-driver-detail"))
		}
	}); err != nil {
		t.Fatal(err)
	}

	req := httptest.NewRequest(http.MethodPost, "/api/core/v1"+path, bytes.NewReader(mustJSON(body)))
	req.Header.Set("X-Synthetic-Identity", resourceID)
	response := httptest.NewRecorder()
	app.ServeHTTP(response, req)
	if err := app.DB.Callback().Query().Remove(callback); err != nil {
		t.Fatal(err)
	}
	after := readState()
	if injected != 1 {
		t.Fatalf("expected one account-lock fault, got %d", injected)
	}
	if !reflect.DeepEqual(before, after) {
		t.Errorf("closure modified persisted state: execution=%s rev=%d resource=%s rev=%d audit delta=%d idempotency delta=%d",
			after.execution.ClosureState, after.execution.Revision, after.resource.State, after.resource.Revision,
			after.auditRows-before.auditRows, after.idempotencyRows-before.idempotencyRows)
	}
	if response.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected dependency error 503, got %d: %s", response.Code, response.Body)
	}
	assertAuthError(t, response, "DEPENDENCY_UNAVAILABLE")
	if t.Failed() {
		return
	}

	retry := mgRequest(t, app, "POST", path, resourceID, "", body, 200)
	if retry["closure_state"] != "RECEIVED" {
		t.Fatalf("same-key retry did not close execution: %v", retry)
	}
	closed := readState()
	if closed.account.ExecutionID != "" || closed.resource.State != "READY" || closed.auditRows != before.auditRows+1 || closed.idempotencyRows != before.idempotencyRows+1 {
		t.Fatal("retry did not close exactly once and release the verified account lock")
	}
	mgRequest(t, app, "POST", path, resourceID, "", body, 200)
	if !reflect.DeepEqual(readState(), closed) {
		t.Fatal("completed closure replay changed persisted state")
	}
}

func TestAutomationClosureMissingOrMismatchedAccountLockRequiresReview(t *testing.T) {
	for _, missing := range []bool{true, false} {
		name := "mismatched-fence"
		if missing {
			name = "missing-account"
		}
		t.Run(name, func(t *testing.T) {
			app, _, resourceID, assignment := armAssigned(t)
			executionID := assignment["execution_id"].(string)
			if err := app.DB.Model(&Execution{}).Where("id = ?", executionID).Updates(map[string]any{"state": "CANCELLED", "revision": 3}).Error; err != nil {
				t.Fatal(err)
			}
			if missing {
				if err := app.DB.Delete(&AccountLock{}, "account_ref = ?", "account").Error; err != nil {
					t.Fatal(err)
				}
			} else if err := app.DB.Model(&AccountLock{}).Where("account_ref = ?", "account").Update("fence", gorm.Expr("fence + 1")).Error; err != nil {
				t.Fatal(err)
			}
			app.ClosureVerifier = &testClosureVerifier{ExecutionID: executionID}
			result := mgRequest(t, app, "POST", "/automation/executions/"+executionID+"/closure-evidence", resourceID, "", map[string]any{
				"resource_id": resourceID, "resource_generation": 1, "lease_id": assignment["lease_id"], "fencing_token": assignment["fencing_token"],
				"expected_revision": 3, "idempotency_key": "trusted-close", "stop_evidence_ref": "stop", "cleanup_evidence_ref": "clean", "cleanup_state": "VERIFIED",
			}, 200)
			var resource Resource
			if err := app.DB.First(&resource, "id = ?", resourceID).Error; err != nil {
				t.Fatal(err)
			}
			if result["closure_state"] != "REVIEW_REQUIRED" || resource.State != "QUARANTINED" {
				t.Fatalf("unmatched lock did not retain isolation: %v, %s", result, resource.State)
			}
			if !missing {
				var account AccountLock
				if err := app.DB.First(&account, "account_ref = ?", "account").Error; err != nil || account.ExecutionID != executionID {
					t.Fatal("mismatched lock was not retained", err)
				}
			}
		})
	}
}

func TestAutomationCleanupPendingRequiresTrustedClosure(t *testing.T) {
	for _, recoverUnknown := range []bool{false, true} {
		name := "cancelled-by-trusted-closure"
		if recoverUnknown {
			name = "unknown-resolved-before-closure"
		}
		t.Run(name, func(t *testing.T) {
			app, brand, resourceID, assignment := armAssigned(t)
			executionID := mapString(assignment, "execution_id")
			path := "/automation/executions/" + executionID
			readState := func() (Execution, Resource, AccountLock) {
				t.Helper()
				var execution Execution
				var resource Resource
				var account AccountLock
				for _, err := range []error{
					app.DB.First(&execution, "id = ?", executionID).Error,
					app.DB.First(&resource, "id = ?", resourceID).Error,
					app.DB.First(&account, "account_ref = ?", "account").Error,
				} {
					if err != nil {
						t.Fatal(err)
					}
				}
				return execution, resource, account
			}
			checkAccount := func(account AccountLock, expectedOwner string) {
				t.Helper()
				if account.ExecutionID != expectedOwner || account.Fence != mapInt(assignment, "fencing_token") {
					t.Fatalf("unexpected account owner/fence: %+v, want owner %q and fence %d", account, expectedOwner, mapInt(assignment, "fencing_token"))
				}
			}
			cancel := func(revision int64) map[string]any {
				t.Helper()
				return mgRequest(t, app, "POST", path+"/cancellations", "admin", "", map[string]any{
					"brand_id": brand, "expected_revision": revision, "reason_code": "operator-request", "idempotency_key": newID(),
				}, http.StatusOK)
			}
			report := func(state string, eventRevision int, expectedStatus int) map[string]any {
				t.Helper()
				body := copyMap(assignment)
				body["message_type"] = "EXECUTION_REPORT"
				body["event_id"] = newID()
				body["event_revision"] = eventRevision
				body["status"] = state
				body["progress"] = 0
				body["result_ref"] = nil
				body["error_code"] = nil
				if state != "CANCELLED" {
					body["error_code"] = "SYNTHETIC_EXECUTION_ERROR"
				}
				return mgRequest(t, app, "POST", path+"/events", resourceID, "", body, expectedStatus)
			}
			closure := func(revision int64, cleanupState, cleanupRef string) map[string]any {
				t.Helper()
				return mgRequest(t, app, "POST", path+"/closure-evidence", resourceID, "", map[string]any{
					"resource_id": resourceID, "resource_generation": 1, "lease_id": assignment["lease_id"],
					"fencing_token": assignment["fencing_token"], "expected_revision": revision,
					"idempotency_key": newID(), "stop_evidence_ref": "stop", "cleanup_evidence_ref": cleanupRef, "cleanup_state": cleanupState,
				}, http.StatusOK)
			}

			execution, _, _ := readState()
			if got := cancel(execution.Revision)["dispatch_state"]; got != "CANCEL_REQUESTED" {
				t.Fatalf("cancel returned %v", got)
			}
			report("CLEANUP_PENDING", 1, http.StatusOK)
			execution, _, account := readState()
			if execution.State != "CLEANUP_PENDING" || execution.ClosureState == "RECEIVED" {
				t.Fatalf("expected separate pending execution and unresolved closure, got %s/%s", execution.State, execution.ClosureState)
			}
			checkAccount(account, executionID)

			for _, state := range []string{"CANCELLED", "FAILED"} {
				response := report(state, 2, http.StatusConflict)
				if detail, ok := response["error"].(map[string]any); !ok || detail["code"] != "INVALID_STATE_TRANSITION" {
					t.Fatalf("untrusted %s report returned %v", state, response)
				}
			}
			unchanged, _, account := readState()
			if unchanged.State != execution.State || unchanged.Revision != execution.Revision || unchanged.EventRevision != execution.EventRevision {
				t.Fatal("rejected reports advanced pending execution")
			}
			checkAccount(account, executionID)
			if got := cancel(execution.Revision)["dispatch_state"]; got != "CLEANUP_PENDING" {
				t.Fatalf("repeated cancellation regressed cleanup to %v", got)
			}

			app.ClosureVerifier = &testClosureVerifier{ExecutionID: executionID}
			expectedFinalState := "CANCELLED"
			if recoverUnknown {
				report("OUTCOME_UNKNOWN", 2, http.StatusOK)
				execution, _, account = readState()
				if execution.State != "OUTCOME_UNKNOWN" {
					t.Fatalf("unknown report persisted %s", execution.State)
				}
				checkAccount(account, executionID)
				if got := cancel(execution.Revision)["dispatch_state"]; got != "OUTCOME_UNKNOWN" {
					t.Fatalf("repeated cancellation regressed unknown to %v", got)
				}
				execution, _, _ = readState()
				if got := closure(execution.Revision, "VERIFIED", "clean")["closure_state"]; got == "RECEIVED" {
					t.Fatal("trusted cleanup alone resolved unknown execution")
				}
				execution, _, account = readState()
				if execution.State != "OUTCOME_UNKNOWN" {
					t.Fatalf("cleanup changed unknown outcome to %s", execution.State)
				}
				checkAccount(account, executionID)
				app.RecoveryVerifier = &testRecoveryVerifier{ExecutionID: executionID, Reference: "verified-failure", State: "FAILED"}
				mgRequest(t, app, "POST", path+"/reconciliations", "admin", "", map[string]any{
					"brand_id": brand, "expected_revision": execution.Revision, "verified_outcome_ref": "verified-failure", "idempotency_key": newID(),
				}, http.StatusOK)
				execution, resource, account := readState()
				if execution.State != "FAILED" || resource.State != "QUARANTINED" {
					t.Fatalf("outcome recovery changed execution/resource to %s/%s", execution.State, resource.State)
				}
				checkAccount(account, executionID)
				expectedFinalState = "FAILED"
			} else {
				for _, request := range []struct{ state, ref, receipt string }{
					{"PENDING", "clean", "CLEANUP_PENDING"},
					{"VERIFIED", "unverified", "REVIEW_REQUIRED"},
				} {
					execution, _, _ = readState()
					if got := closure(execution.Revision, request.state, request.ref)["closure_state"]; got != request.receipt {
						t.Fatalf("%s cleanup returned %v, want %s", request.state, got, request.receipt)
					}
					execution, resource, account := readState()
					if execution.State != "CLEANUP_PENDING" || resource.State != "QUARANTINED" {
						t.Fatalf("untrusted cleanup changed execution/resource to %s/%s", execution.State, resource.State)
					}
					checkAccount(account, executionID)
				}
			}

			execution, _, _ = readState()
			if got := closure(execution.Revision, "VERIFIED", "clean")["closure_state"]; got != "RECEIVED" {
				t.Fatalf("trusted closure returned %v", got)
			}
			execution, resource, account := readState()
			if execution.State != expectedFinalState || execution.ClosureState != "RECEIVED" || resource.State != "READY" {
				t.Fatalf("trusted closure left execution/closure/resource %s/%s/%s", execution.State, execution.ClosureState, resource.State)
			}
			checkAccount(account, "")
		})
	}
}
