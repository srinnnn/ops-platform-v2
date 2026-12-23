//go:build baseplatform

package core

import (
	"bytes"
	"encoding/json"
	"gorm.io/gorm"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestClearanceEnqueueRequiresBindingAndP3Scope(t *testing.T) {
	c, _, task := clearanceScopeFixture(t)
	c.a.Identity = &SyntheticIdentity{Principals: map[string]Principal{}}
	actor := Principal{Kind: "employee", Subject: "user", EmployeeID: "user"}
	if err := c.a.DB.Where("employee_id = ? AND module_id = ?", "user", "P4").Delete(&Grant{}).Error; err != nil {
		t.Fatal(err)
	}
	run := func(p Principal, brand, id string) (out any, err error) {
		err = coreTransaction(c.a.DB, func(tx *gorm.DB) error {
			var e error
			out, e = c.a.queueClearanceExecution(tx, p, brand, id)
			return e
		})
		return
	}
	if _, err := run(actor, c.brand, task.TaskID); err == nil {
		t.Fatal("missing binding accepted")
	}
	expiry := now().Add(time.Hour)
	b := serviceTaskBinding{ID: bindingID(c.a.Config.SharedWorkload.ServiceID, task.TaskID), ServiceID: c.a.Config.SharedWorkload.ServiceID, SharedTaskScope: SharedTaskScope{ModuleID: "P3", BrandID: c.brand, ApplicationID: clearanceWorkspaceApplication, TaskID: task.TaskID}, EmployeeID: "user", Revision: 1, ExpiresAt: &expiry}
	if err := c.a.DB.Create(&b).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := run(Principal{Kind: "employee", EmployeeID: "other"}, c.brand, task.TaskID); err == nil {
		t.Fatal("other employee accepted")
	}
	first, err := run(actor, c.brand, task.TaskID)
	if err != nil {
		t.Fatal(err)
	}
	receipt := first.(map[string]any)
	if receipt["dispatch_state"] != "QUEUED" || receipt["source_application"] != "ops-p3-config" {
		t.Fatal(receipt)
	}
	credentialRequest := httptest.NewRequest("POST", "/api/core/v1/service-credentials", bytes.NewReader(mustJSON(b.SharedTaskScope)))
	credentialRequest.Header.Set("Authorization", "Bearer "+c.workload)
	credentialResponse := httptest.NewRecorder()
	c.a.issueSharedCredential(credentialResponse, credentialRequest)
	if credentialResponse.Code != 200 {
		t.Fatalf("P3 task credential after enqueue: %d %s", credentialResponse.Code, credentialResponse.Body)
	}
	second, err := run(actor, c.brand, task.TaskID)
	if err != nil || second.(map[string]any)["execution_id"] != receipt["execution_id"] {
		t.Fatalf("replay: %v %v", second, err)
	}
	var count int64
	if err := c.a.DB.Model(&Execution{}).Where("source_application = ?", "ops-p3-config").Count(&count).Error; err != nil || count != 1 {
		t.Fatalf("executions: %d %v", count, err)
	}
	if err := c.a.DB.Model(&employeeDeviceBinding{}).Where("id = ?", c.device.ID).Update("revoked", true).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := run(actor, c.brand, task.TaskID); err == nil {
		t.Fatal("revoked device accepted")
	}
}

func TestClearanceEnqueueHTTPAndOwnerReadback(t *testing.T) {
	c, _, task := clearanceScopeFixture(t)
	c.a.Identity = &SyntheticIdentity{Principals: map[string]Principal{"user": {Kind: "employee", Subject: "user", EmployeeID: "user"}}}
	expiry := now().Add(time.Hour)
	b := serviceTaskBinding{ID: bindingID(c.a.Config.SharedWorkload.ServiceID, task.TaskID), ServiceID: c.a.Config.SharedWorkload.ServiceID, SharedTaskScope: SharedTaskScope{ModuleID: "P3", BrandID: c.brand, ApplicationID: clearanceWorkspaceApplication, TaskID: task.TaskID}, EmployeeID: "user", Revision: 1, ExpiresAt: &expiry}
	if err := c.a.DB.Create(&b).Error; err != nil {
		t.Fatal(err)
	}
	send := func(method, path string, body any, csrf bool) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, "/api/core/v1"+path, bytes.NewReader(mustJSON(body)))
		r.Header.Set("X-Synthetic-Identity", "user")
		r.AddCookie(&http.Cookie{Name: sessionCookie, Value: c.login})
		if csrf {
			r.AddCookie(&http.Cookie{Name: csrfCookie, Value: "fixture-csrf"})
			r.Header.Set("X-CSRF-Token", "fixture-csrf")
			r.Header.Set("Origin", c.a.Config.PublicOrigin)
		}
		w := httptest.NewRecorder()
		c.a.ServeHTTP(w, r)
		return w
	}
	path := "/me/clearance-tasks/" + task.TaskID + "/execution"
	if got := send("POST", path, map[string]any{"brand_id": c.brand}, false); got.Code == 200 {
		t.Fatal("missing csrf accepted")
	}
	got := send("POST", path, map[string]any{"brand_id": c.brand}, true)
	if got.Code != 200 {
		t.Fatalf("enqueue: %d %s", got.Code, got.Body)
	}
	var execution map[string]any
	if err := json.Unmarshal(got.Body.Bytes(), &execution); err != nil {
		t.Fatal(err)
	}
	read := send("GET", "/me/clearance-tasks/"+task.TaskID+"/binding?brand_id="+c.brand, nil, true)
	if read.Code != 200 {
		t.Fatalf("read: %d %s", read.Code, read.Body)
	}
	var result map[string]any
	if err := json.Unmarshal(read.Body.Bytes(), &result); err != nil {
		t.Fatal(err)
	}
	view, ok := result["execution"].(map[string]any)
	if !ok || view["execution_id"] != execution["execution_id"] || view["dispatch_state"] != "QUEUED" {
		t.Fatal(result)
	}
	if err := c.a.DB.Model(&employeeDeviceBinding{}).Where("id = ?", c.device.ID).Update("revoked", true).Error; err != nil {
		t.Fatal(err)
	}
	read = send("GET", "/me/clearance-tasks/"+task.TaskID+"/binding?brand_id="+c.brand, nil, true)
	if read.Code != 200 {
		t.Fatalf("readback after revocation: %d %s", read.Code, read.Body)
	}
}

func TestClearanceSessionScopeBindsOwnerTaskAndSeparateResource(t *testing.T) {
	c, _, task := clearanceScopeFixture(t)
	c.a.Identity = &SyntheticIdentity{Principals: map[string]Principal{}}
	expiry := now().Add(time.Hour)
	b := serviceTaskBinding{ID: bindingID(c.a.Config.SharedWorkload.ServiceID, task.TaskID), ServiceID: c.a.Config.SharedWorkload.ServiceID, SharedTaskScope: SharedTaskScope{ModuleID: "P3", BrandID: c.brand, ApplicationID: clearanceWorkspaceApplication, TaskID: task.TaskID}, EmployeeID: "user", Revision: 1, ExpiresAt: &expiry}
	if err := c.a.DB.Create(&b).Error; err != nil {
		t.Fatal(err)
	}
	owner := Principal{Kind: "employee", Subject: "user", EmployeeID: "user"}
	var receipt any
	if err := coreTransaction(c.a.DB, func(tx *gorm.DB) error {
		var err error
		receipt, err = c.a.queueClearanceExecution(tx, owner, c.brand, task.TaskID)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	executionID := receipt.(map[string]any)["execution_id"].(string)
	device := Principal{Kind: "resource", Subject: c.device.ResourceID, EmployeeID: "user", ResourceID: c.device.ResourceID, ResourceGeneration: 1}
	scope, err := c.a.clearanceSessionScope(c.a.DB, device, c.brand, task.TaskID, executionID, "runtime-resource")
	if err != nil || scope.ResourceID != "runtime-resource" || scope.TaskID != task.TaskID {
		t.Fatalf("scope %v: %v", scope, err)
	}
	for _, tc := range []struct {
		device                          Principal
		brand, task, execution, runtime string
	}{
		{device, c.brand, task.TaskID, executionID, c.device.ResourceID},
		{device, c.brand, task.TaskID, "other-execution", "runtime-resource"},
		{device, c.brand, "other-task", executionID, "runtime-resource"},
		{Principal{Kind: "resource", EmployeeID: "other", ResourceID: c.device.ResourceID, ResourceGeneration: 1}, c.brand, task.TaskID, executionID, "runtime-resource"},
		{Principal{Kind: "resource", EmployeeID: "user", ResourceID: c.device.ResourceID, ResourceGeneration: 2}, c.brand, task.TaskID, executionID, "runtime-resource"},
	} {
		if _, err := c.a.clearanceSessionScope(c.a.DB, tc.device, tc.brand, tc.task, tc.execution, tc.runtime); err == nil {
			t.Fatal("incorrect session scope accepted")
		}
	}
	if err := c.a.DB.Model(&employeeDeviceBinding{}).Where("id = ?", c.device.ID).Update("revoked", true).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := c.a.clearanceSessionScope(c.a.DB, device, c.brand, task.TaskID, executionID, "runtime-resource"); err == nil {
		t.Fatal("revoked device accepted")
	}
}

func TestClearanceDeviceHTTPSession(t *testing.T) {
	t.Run("lost-lease", func(t *testing.T) { testClearanceDeviceHTTPSession(t, anfToolkitBrand, false) })
	t.Run("complete", func(t *testing.T) { testClearanceDeviceHTTPSession(t, anfToolkitBrand, true) })
	t.Run("hco-complete", func(t *testing.T) { testClearanceDeviceHTTPSession(t, hcoToolkitBrand, true) })
}

func testClearanceDeviceHTTPSession(t *testing.T, brand string, complete bool) {
	c, _, task := clearanceScopeFixtureBrand(t, brand)
	if c.a.Identity.Synthetic() {
		t.Fatal("test requires the normal employee session authenticator")
	}
	// Exercise the configured path with a real Core login session, while the
	// employee agent's report stands in for Pioneer in this Core test.
	for _, field := range []string{"payload", "summary"} {
		var document map[string]any
		raw := task.Payload
		if field == "summary" {
			raw = task.Summary
		}
		if err := json.Unmarshal([]byte(raw), &document); err != nil {
			t.Fatal(err)
		}
		document["synthetic"] = false
		shop := "ANF0S01"
		if brand == hcoToolkitBrand {
			shop = "HCO0S01"
		}
		document["execution_scope"].(map[string]any)["shop_id"] = shop
		if err := c.a.DB.Model(&task).Update(field, string(mustJSON(document))).Error; err != nil {
			t.Fatal(err)
		}
	}
	expires := now().Add(time.Hour)
	binding := serviceTaskBinding{
		ID:        bindingID(c.a.Config.SharedWorkload.ServiceID, task.TaskID),
		ServiceID: c.a.Config.SharedWorkload.ServiceID, EmployeeID: "user", Revision: 1, ExpiresAt: &expires,
		SharedTaskScope: SharedTaskScope{ModuleID: "P3", BrandID: c.brand, ApplicationID: clearanceWorkspaceApplication, TaskID: task.TaskID},
	}
	if err := c.a.DB.Create(&binding).Error; err != nil {
		t.Fatal(err)
	}
	queuePath := "/me/clearance-tasks/" + task.TaskID + "/execution"
	c.send(t, "POST", queuePath, c.login, "", map[string]any{"brand_id": c.brand}, 404)
	c.a.Config.ClearanceExecutionEnabled = true
	queued := c.send(t, "POST", queuePath, c.login, "", map[string]any{"brand_id": c.brand}, 200)
	id := queued["execution_id"].(string)
	path := "/automation/resources/" + c.device.ResourceID + "/clearance-session"
	call := func(action string, body any, status int) map[string]any {
		t.Helper()
		return c.send(t, "POST", path, "", c.token, map[string]any{"execution_id": id, "action": action, "body": body}, status)
	}
	claim := map[string]any{"idempotency_key": newID()}
	c.a.Config.ClearanceExecutionEnabled = false
	call("claim", claim, 404)
	c.a.Config.ClearanceExecutionEnabled = true
	other := c.bindClient(t)
	other.send(t, "POST", "/automation/resources/"+other.device.ResourceID+"/clearance-session", "", other.token,
		map[string]any{"execution_id": id, "action": "claim", "body": claim}, 403)
	first := call("claim", claim, 200)
	assignment := first["assignment"].(map[string]any)
	if assignment["execution_id"] != id || first["task"].(map[string]any)["task_id"] != task.TaskID {
		t.Fatal("wrong task assignment")
	}
	retry := call("claim", claim, 200)["assignment"].(map[string]any)
	if retry["lease_id"] != assignment["lease_id"] {
		t.Fatal("retry allocated another lease")
	}
	lease := map[string]any{"resource_id": first["resource_id"], "resource_generation": 1, "lease_id": assignment["lease_id"],
		"fencing_token": assignment["fencing_token"], "expected_revision": first["execution_revision"], "idempotency_key": newID()}
	if renewed := call("renew", lease, 200); renewed["lease_id"] != assignment["lease_id"] {
		t.Fatal("wrong renewed lease")
	}
	event := copyMap(assignment)
	event["message_type"], event["event_id"], event["event_revision"] = "EXECUTION_REPORT", newID(), 1
	event["status"], event["progress"], event["result_ref"], event["error_code"] = "RUNNING", 0, nil, nil
	if ack := call("report", event, 200); ack["event_id"] != event["event_id"] {
		t.Fatal("wrong report receipt")
	}
	c.a.Config.ClearanceExecutionEnabled = false
	ownerRead := c.send(t, "GET", "/me/clearance-tasks/"+task.TaskID+"/binding?brand_id="+c.brand, c.login, "", nil, 200)
	if ownerRead["execution_enabled"] != false || ownerRead["execution"].(map[string]any)["execution_id"] != id {
		t.Fatalf("disabled execution must retain owner readback: %v", ownerRead)
	}
	c.a.Config.ClearanceExecutionEnabled = true
	call("read", map[string]any{"event_id": event["event_id"]}, 409)
	if complete {
		for i, status := range []string{"UPLOAD_PENDING", "VALIDATING"} {
			event["event_id"], event["event_revision"], event["status"] = newID(), i+2, status
			call("report", event, 200)
		}
		event["event_id"], event["event_revision"], event["status"], event["progress"] = newID(), 4, "EXECUTION_COMPLETED", 100
		event["result_ref"] = "owned-category"
		call("report", event, 409)
		result := map[string]any{
			"task_id": task.TaskID, "category_id": "owned-category", "member_count": 1, "batch_count": 1,
			"preview_sha256": task.RequestSHA256, "members_sha256": textHash("KIC_1-1-1-1"),
			"sync": "人工确认，非程序验证", "bridge_stopped": true,
		}
		result["member_count"] = 2
		call("report", map[string]any{"event": event, "clearance_result": result}, 422)
		result["member_count"] = 1
		final := map[string]any{"event": event, "clearance_result": result}
		receipt := call("report", final, 200)
		if receipt["business_validation_required"] != false || call("report", final, 200)["receipt_id"] != receipt["receipt_id"] {
			t.Fatal("invalid completion receipt")
		}
		readReceipt := call("read", map[string]any{"event_id": event["event_id"]}, 200)
		if readReceipt["execution_id"] != id || readReceipt["task_id"] != task.TaskID ||
			readReceipt["result_ref"] != "owned-category" || readReceipt["receipt"].(map[string]any)["receipt_id"] != receipt["receipt_id"] {
			t.Fatalf("completion readback mismatch: %v", readReceipt)
		}
		c.a.Config.ClearanceExecutionEnabled = false
		disabledRead := call("read", map[string]any{"event_id": event["event_id"]}, 200)
		if disabledRead["receipt"].(map[string]any)["receipt_id"] != receipt["receipt_id"] {
			t.Fatal("disabled readback changed receipt")
		}
		call("claim", claim, 404)
		call("renew", lease, 404)
		call("report", final, 404)
		call("read", map[string]any{"event_id": "unknown-event"}, 404)
		other.send(t, "POST", "/automation/resources/"+other.device.ResourceID+"/clearance-session", "", other.token,
			map[string]any{"execution_id": id, "action": "read", "body": map[string]any{"event_id": event["event_id"]}}, 403)
		grant := c.a.DB.Model(&Grant{}).Where("employee_id = ? AND module_id = ? AND application_id = ?", "user", "P3", clearanceWorkspaceApplication)
		if err := grant.Update("status", "REVOKED").Error; err != nil {
			t.Fatal(err)
		}
		call("read", map[string]any{"event_id": event["event_id"]}, 403)
		if err := grant.Update("status", "ACTIVE").Error; err != nil {
			t.Fatal(err)
		}
		if err := c.a.DB.Model(&employeeDeviceBinding{}).Where("id = ?", c.device.ID).Update("revoked", true).Error; err != nil {
			t.Fatal(err)
		}
		request := httptest.NewRequest("POST", "/api/core/v1"+path, bytes.NewReader(mustJSON(map[string]any{"execution_id": id, "action": "read", "body": map[string]any{"event_id": event["event_id"]}})))
		request.Header.Set("Authorization", "Bearer "+c.token)
		response := httptest.NewRecorder()
		c.a.ServeHTTP(response, request)
		if response.Code == 200 {
			t.Fatal("revoked device read original receipt")
		}
		if err := c.a.DB.Model(&employeeDeviceBinding{}).Where("id = ?", c.device.ID).Update("revoked", false).Error; err != nil {
			t.Fatal(err)
		}
		c.a.Config.ClearanceExecutionEnabled = true
		call("read", map[string]any{"event_id": "unknown-event"}, 404)
		other.send(t, "POST", "/automation/resources/"+other.device.ResourceID+"/clearance-session", "", other.token,
			map[string]any{"execution_id": id, "action": "read", "body": map[string]any{"event_id": event["event_id"]}}, 403)
		var account AccountLock
		if err := c.a.DB.Take(&account, "account_ref = ?", assignment["target_account_ref"]).Error; err != nil || account.ExecutionID != "" {
			t.Fatalf("completed account lock was not released: %v", err)
		}
		read := c.send(t, "GET", "/me/clearance-tasks/"+task.TaskID+"/binding?brand_id="+c.brand, c.login, "", nil, 200)
		if execution := read["execution"].(map[string]any); execution["dispatch_state"] != "EXECUTION_COMPLETED" || execution["result_ref"] != "owned-category" {
			t.Fatal("original task is missing the result", execution)
		}
		return
	}
	if err := c.a.DB.Model(&Execution{}).Where("id = ?", id).Update("lease_expires_at", now().Add(-time.Second)).Error; err != nil {
		t.Fatal(err)
	}
	read := c.send(t, "GET", "/me/clearance-tasks/"+task.TaskID+"/binding?brand_id="+c.brand, c.login, "", nil, 200)
	view := read["execution"].(map[string]any)
	if view["execution_id"] != id || view["dispatch_state"] != "RUNNING" || view["lease_expired"] != true {
		t.Fatalf("expired lease not exposed on original task: %v", view)
	}
	var beforeReconcile Execution
	if err := c.a.DB.Take(&beforeReconcile, "id = ?", id).Error; err != nil || beforeReconcile.State != "RUNNING" {
		t.Fatalf("read unexpectedly changed execution: %+v %v", beforeReconcile, err)
	}
	event["event_id"], event["event_revision"] = newID(), 2
	event["status"] = "UPLOAD_PENDING"
	if ack := call("report", event, 200); ack["business_validation_required"] != true {
		t.Fatal("late report was accepted as current")
	}
	var expired Execution
	if err := c.a.DB.Take(&expired, "id = ?", id).Error; err != nil || expired.State != "OUTCOME_UNKNOWN" {
		t.Fatalf("expired execution state %q, %v", expired.State, err)
	}
	read = c.send(t, "GET", "/me/clearance-tasks/"+task.TaskID+"/binding?brand_id="+c.brand, c.login, "", nil, 200)
	view = read["execution"].(map[string]any)
	if view["execution_id"] != id || view["dispatch_state"] != "OUTCOME_UNKNOWN" {
		t.Fatalf("unknown result not readable from original task: %v", view)
	}
	if err := c.a.DB.Model(&employeeDeviceBinding{}).Where("id = ?", c.device.ID).Update("revoked", true).Error; err != nil {
		t.Fatal(err)
	}
	call("renew", lease, 401)
}
