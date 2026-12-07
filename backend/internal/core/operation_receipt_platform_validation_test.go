package core

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestPlatformValidationReceiptHTTPAndConfirmation(t *testing.T) {
	a := validationFixture(t)
	a.Config.OperationReceipts = true
	a.Mux = http.NewServeMux()
	a.registerOperationReceiptReads()
	a.Auth("POST /api/core/v1/me/platform-validation/tasks", a.createPlatformValidationTask)
	a.Auth("POST /api/core/v1/me/platform-validation/tasks/{execution_id}/confirmation", a.confirmPlatformValidationTask)
	path := "/api/core/v1/me/platform-validation/tasks"
	body := `{"task_id":"receipt-http-one","display_name":"合成验收","require_confirmation":true}`
	requireReceiptHTTP(t, receiptHTTP(a, "POST", path, "admin", "", receiptTestKey, body), 422, "OPERATION_ID_REQUIRED")
	requireReceiptHTTP(t, receiptHTTP(a, "POST", path, "user", receiptTestOperation, receiptTestKey, body), 403, "")
	created := receiptHTTP(a, "POST", path, "admin", receiptTestOperation, receiptTestKey, body)

	requireReceiptHTTP(t, created, 202, "")
	var result map[string]any
	if err := json.Unmarshal(created.Body.Bytes(), &result); err != nil {
		t.Fatal(err)
	}
	id := result["execution_id"].(string)
	requireReceiptHTTP(t, receiptHTTP(a, "POST", path, "admin", receiptTestOperation, receiptTestKey, body), 200, "COMMITTED")
	requireReceiptHTTP(t, receiptHTTP(a, "POST", path, "admin", receiptTestOperation, receiptTestKey, strings.Replace(body, "合成验收", "不同输入", 1)), 409, "OPERATION_ID_CONFLICT")
	ack := "/api/core/v1/operations/" + strings.ToLower(receiptTestOperation) + "/acknowledgement"
	requireReceiptHTTP(t, receiptReadRequest(a, "user", "PUT", ack, `{"mode":"OBJECT_VERIFIED"}`), 404, "")
	requireReceiptHTTP(t, receiptReadRequest(a, "admin", "PUT", ack, `{"mode":"OBJECT_VERIFIED"}`), 200, "ACKNOWLEDGED")
	for i := 0; i < 3; i++ {
		if err := a.RunPlatformValidationPass(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	var ex Execution
	if err := a.DB.Take(&ex, "id = ?", id).Error; err != nil {
		t.Fatal(err)
	}
	if ex.State != "WAITING_FOR_USER" {
		t.Fatal(ex.State)
	}
	confirmation := path + "/" + id + "/confirmation"
	operation := "550e8400-e29b-41d4-a716-44665544a002"
	body = fmt.Sprintf(`{"expected_revision":%d}`, ex.Revision)
	requireReceiptHTTP(t, receiptHTTP(a, "POST", confirmation, "admin", operation, "confirm-key", body), 200, "")
	ack = "/api/core/v1/operations/" + operation + "/acknowledgement"
	requireReceiptHTTP(t, receiptReadRequest(a, "admin", "PUT", ack, `{"mode":"OBJECT_VERIFIED"}`), 200, "ACKNOWLEDGED")
	requireReceiptHTTP(t, receiptHTTP(a, "POST", confirmation, "admin", operation, "confirm-key", body), 200, "COMMITTED")
}

func validationReceiptInput(t *testing.T, body, actor, execution string) (*receiptRequest, error) {
	t.Helper()
	path, pattern := "/api/core/v1/me/platform-validation/tasks", "POST /api/core/v1/me/platform-validation/tasks"
	if execution != "" {
		path += "/" + execution + "/confirmation"
		pattern += "/{execution_id}/confirmation"
	}
	r := httptest.NewRequest("POST", path, strings.NewReader(body))
	r.Pattern = pattern
	if execution != "" {
		r.SetPathValue("execution_id", execution)
	}
	r.Header.Set("Operation-Id", receiptTestOperation)
	r.Header.Set("Idempotency-Key", receiptTestKey)
	return operationReceiptInput(r, actor)
}

func TestPlatformValidationReceiptDigestIsolation(t *testing.T) {
	const body = `{"task_id":"validation-one","display_name":"合成验收","run_at":"2030-01-01T08:00:00+08:00","require_confirmation":false}`
	a, err := validationReceiptInput(t, body, "actor-one", "")
	if err != nil {
		t.Fatal(err)
	}
	b, err := validationReceiptInput(t, strings.Replace(body, "2030-01-01T08:00:00+08:00", "2030-01-01T00:00:00Z", 1), "actor-one", "")
	if err != nil {
		t.Fatal(err)
	}
	if a.RequestHash != b.RequestHash {
		t.Fatal("same scheduled instant produced a different canonical request")
	}
	for _, changed := range []string{strings.Replace(body, "validation-one", "validation-two", 1), strings.Replace(body, "合成验收", "不同任务", 1), strings.Replace(body, "false", "true", 1)} {
		c, err := validationReceiptInput(t, changed, "actor-one", "")
		if err != nil {
			t.Fatal(err)
		}
		if c.RequestHash == a.RequestHash {
			t.Fatal("different task accepted same digest")
		}
	}
	c, err := validationReceiptInput(t, body, "actor-two", "")
	if err != nil {
		t.Fatal(err)
	}
	if c.RequestHash == a.RequestHash || c.IdempotencyKeyHash == a.IdempotencyKeyHash {
		t.Fatal("receipt crossed actor")
	}
	for _, bad := range []string{`{"task_id":"validation-one","display_name":"合成","brand_id":"other"}`, `{"task_id":"validation-one","display_name":"合成","owner":"other"}`, `{"task_id":"validation-one","display_name":"合成","source_application":"ops-p1-data"}`} {
		if _, err := validationReceiptInput(t, bad, "actor-one", ""); err == nil {
			t.Fatal("client supplied authority accepted")
		}
	}
}

func TestPlatformValidationConfirmationDigestBindsRevisionAndExecution(t *testing.T) {
	a, err := validationReceiptInput(t, `{"expected_revision":3}`, "actor-one", "execution-one")
	if err != nil {
		t.Fatal(err)
	}
	b, err := validationReceiptInput(t, `{"expected_revision":4}`, "actor-one", "execution-one")
	if err != nil {
		t.Fatal(err)
	}
	c, err := validationReceiptInput(t, `{"expected_revision":3}`, "actor-one", "execution-two")
	if err != nil {
		t.Fatal(err)
	}
	if a.RequestHash == b.RequestHash || a.ScopeHash != b.ScopeHash || a.ScopeHash == c.ScopeHash {
		t.Fatal("confirmation revision or object binding missing")
	}
	if _, err := validationReceiptInput(t, `{"expected_revision":0}`, "actor-one", "execution-one"); err == nil {
		t.Fatal("zero revision accepted")
	}
}

func TestPlatformValidationReceiptReadbackIdentityAndProgression(t *testing.T) {
	a := receiptReadTestApp(t)
	brand := Brand{ID: "validation-brand", Name: "Synthetic", Status: "ACTIVE", Epoch: 1, Revision: 1}
	app := Application{ID: platformValidationApplication, ModuleID: "P1", Name: "Synthetic", Active: true, Actions: []string{"view", "execute"}, Revision: 1}
	opening := BrandApplication{BrandID: brand.ID, ApplicationID: app.ID, Active: true, Revision: 1}
	ex := Execution{ID: "validation-execution", EmployeeID: "admin", BrandID: brand.ID, SourceApplication: platformValidationSource, Kind: "SERVER_WORKER", LeaseID: "validation-lease", Fence: 1, AccountRef: "validation-account-" + digest([]string{brand.ID, "admin", platformValidationApplication})[:32], Envelope: map[string]any{"application_id": app.ID, "source_application": platformValidationSource, "brand_id": brand.ID, "target_account_ref": "validation-account-" + digest([]string{brand.ID, "admin", platformValidationApplication})[:32]}, State: "QUEUED", Revision: 1}
	ex.Envelope = armBody(brand.ID, "receipt-validation")
	ex.Envelope["application_id"] = platformValidationApplication
	ex.Envelope["source_application"] = platformValidationSource
	ex.Envelope["target_account_ref"] = ex.AccountRef
	ex.Envelope["task_type"] = "validation-digest"
	ex.Envelope["payload_ref"] = "validation-" + textHash(mapString(ex.Envelope, "task_id"))[:32]
	receiptReadInsert(t, a.DB, &brand, &app, &opening, &ex)
	receiptReadInsert(t, a.DB, &BrandMembership{EmployeeID: "admin", BrandID: brand.ID, Active: true, Confirmed: true, Epoch: 1, Revision: 1},
		&ModuleMembership{EmployeeID: "admin", BrandID: brand.ID, ModuleID: "P1", Active: true, Confirmed: true, Epoch: 1, Revision: 1},
		&Grant{ID: "validation-grant", EmployeeID: "admin", BrandID: brand.ID, ModuleID: "P1", ApplicationID: app.ID, Epoch: 1, Status: "ACTIVE", Actions: []string{"view", "execute"}, StartsAt: syntheticGrantStart(), Revision: 1})
	var actor Employee
	if err := a.DB.Take(&actor, "id = ?", "admin").Error; err != nil {
		t.Fatal(err)
	}
	row := receiptReadSeed(t, a, 22, actor.ID, receiptCommitted, now())
	row.OperationType = "platform-validation.task.create"
	row.ResultType = receiptString("platform-validation-task")
	row.ResultID = &ex.ID
	row.ResultEmployeeID = receiptString(ex.EmployeeID)
	row.ResultBrandID = receiptString(ex.BrandID)
	row.ResultApplicationID = &app.ID
	row.ResultModuleID = &app.ModuleID
	revision := ex.Revision
	row.ResultRevision = &revision
	if err := captureOperationReadback(a.DB, &row, actor); err != nil {
		t.Fatal(err)
	}
	confirmation := row
	confirmation.OperationType = "platform-validation.task.confirm"
	decision, _, err := inspectOperationReadback(a.DB, confirmation, actor, false)
	if err != nil || decision != receiptReadbackMismatch {
		t.Fatalf("confirmation without audit accepted: %v %v", decision, err)
	}
	principal := Principal{Kind: "employee", EmployeeID: actor.ID, Subject: actor.ID}
	if err := audit(a.DB, principal, "platform-validation.confirm", brand.ID, app.ID, "success", map[string]any{"execution_id": ex.ID + "-other", "requested_revision": ex.Revision, "accepted_revision": ex.Revision, "lease_id": ex.LeaseID, "fencing_token": ex.Fence, "event_revision": 2}); err != nil {
		t.Fatal(err)
	}
	decision, _, err = inspectOperationReadback(a.DB, confirmation, actor, false)
	if err != nil || decision != receiptReadbackMismatch {
		t.Fatal("another task's decision qualified ACK")
	}
	if err := audit(a.DB, principal, "platform-validation.confirm", brand.ID, app.ID, "success", map[string]any{"execution_id": ex.ID, "requested_revision": ex.Revision, "accepted_revision": ex.Revision, "lease_id": ex.LeaseID, "fencing_token": ex.Fence, "event_revision": 2}); err != nil {
		t.Fatal(err)
	}
	decision, _, err = inspectOperationReadback(a.DB, confirmation, actor, false)
	if err != nil || decision != receiptAccessAllowed {
		t.Fatalf("exact durable decision rejected: %v %v", decision, err)
	}
	if err := a.DB.Model(&ex).Updates(map[string]any{"state": "RUNNING", "revision": 2}).Error; err != nil {
		t.Fatal(err)
	}
	decision, facts, err := inspectOperationReadback(a.DB, row, actor, false)
	if err != nil || decision != receiptAccessAllowed || facts.executionID != ex.ID {
		t.Fatalf("progression lost object: %v %v", decision, err)
	}
	for _, mutation := range []map[string]any{{"employee_id": "other"}, {"source_application": "ops-p1-data"}, {"account_ref": "foreign-account"}, {"brand_id": "foreign-brand"}} {
		var original Execution
		if err := a.DB.Take(&original, "id = ?", ex.ID).Error; err != nil {
			t.Fatal(err)
		}
		if err := a.DB.Model(&ex).Updates(mutation).Error; err != nil {
			t.Fatal(err)
		}
		decision, _, err = inspectOperationReadback(a.DB, row, actor, false)
		if err != nil || decision != receiptReadbackMismatch {
			t.Fatalf("foreign binding accepted: %v %v", decision, err)
		}
		if err := a.DB.Save(&original).Error; err != nil {
			t.Fatal(err)
		}
	}
	if err := a.DB.Model(&app).Update("active", false).Error; err != nil {
		t.Fatal(err)
	}
	decision, _, err = inspectOperationReadback(a.DB, row, actor, false)
	if err != nil || decision != receiptAccessRevoked {
		t.Fatalf("revocation not recognized: %v %v", decision, err)
	}
	if err := a.DB.Model(&app).Update("active", true).Error; err != nil {
		t.Fatal(err)
	}
	if err := a.DB.Model(&Grant{}).Where("id = ?", "validation-grant").Update("status", "REVOKED").Error; err != nil {
		t.Fatal(err)
	}
	decision, _, err = inspectOperationReadback(a.DB, row, actor, false)
	if err != nil || decision != receiptAccessRevoked {
		t.Fatalf("superadmin without employee grant qualified ACK: %v %v", decision, err)
	}
}
