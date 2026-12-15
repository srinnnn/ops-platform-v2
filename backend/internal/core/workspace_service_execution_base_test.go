//go:build baseplatform

package core

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"
)

func workspaceExecutionHTTP(t *testing.T, f p4RegisteredFixture, method, path, key string, body any, status int, employee bool) map[string]any {
	t.Helper()
	r := httptest.NewRequest(method, "/api/core/v1"+path, bytes.NewReader(mustJSON(body)))
	r.Header.Set("Idempotency-Key", key)
	if employee {
		r.AddCookie(&http.Cookie{Name: sessionCookie, Value: f.login})
		r.AddCookie(&http.Cookie{Name: csrfCookie, Value: "synthetic-csrf"})
		r.Header.Set("Origin", f.a.Config.PublicOrigin)
		r.Header.Set("X-CSRF-Token", "synthetic-csrf")
		id := newID()
		r.Header.Set("Operation-Id", id[:8]+"-"+id[8:12]+"-4"+id[13:16]+"-a"+id[17:20]+"-"+id[20:])
	} else {
		r.Header.Set("Authorization", "Bearer "+f.workspace)
	}
	w := httptest.NewRecorder()
	f.a.ServeHTTP(w, r)
	if w.Code != status {
		t.Fatalf("%s %s got %d want %d: %s", method, path, w.Code, status, w.Body.String())
	}
	var out map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	return out
}

func servicePrepared(t *testing.T, task string) p4RegisteredFixture {
	t.Helper()
	f := newP4RegisteredFixture(t, "columbia")
	f.send(t, "POST", f.workspacePath(), "", f.workspace, f.source(task), 201)
	f.prepareOriginal(t, task)
	return f
}

func serviceExecutionPath(f p4RegisteredFixture, task string) string {
	return f.workspacePath() + "/" + task + "/execution"
}
func serviceClaimPath(f p4RegisteredFixture) string {
	return "/service-task-workspaces/P4/" + f.app + "/" + f.brand + "/execution-claims"
}

func TestWorkspaceServiceExecutionLifecycleAndScopedArchive(t *testing.T) {
	f := servicePrepared(t, "server-task")
	path := serviceExecutionPath(f, "server-task")
	created := workspaceExecutionHTTP(t, f, "POST", path, "create", map[string]any{"expected_revision": 2}, 202, false)
	if created["workspace_revision"] != float64(3) || created["dispatch_state"] != "QUEUED" {
		t.Fatal(created)
	}
	replay := workspaceExecutionHTTP(t, f, "POST", path, "create", map[string]any{"expected_revision": 2}, 202, false)
	if replay["execution_id"] != created["execution_id"] {
		t.Fatal("creation replay forked")
	}
	workspaceExecutionHTTP(t, f, "POST", path, "create", map[string]any{"expected_revision": 3}, 409, false)
	workspaceExecutionHTTP(t, f, "POST", path, "different", map[string]any{"expected_revision": 3}, 409, false)
	claim := workspaceExecutionHTTP(t, f, "POST", serviceClaimPath(f), "claim", map[string]any{}, 200, false)["execution"].(map[string]any)
	if claim["execution_id"] != created["execution_id"] || claim["dispatch_state"] != "RUNNING" {
		t.Fatal(claim)
	}
	again := workspaceExecutionHTTP(t, f, "POST", serviceClaimPath(f), "claim", map[string]any{}, 200, false)["execution"].(map[string]any)
	if again["lease_id"] != claim["lease_id"] {
		t.Fatal("lost claim allocated a second lease")
	}
	var resources int64
	f.a.DB.Model(&Resource{}).Count(&resources)
	if resources != 0 {
		t.Fatal("offline compute created a resource")
	}
	var before, after int64
	f.a.DB.Model(&IdempotencyRecord{}).Count(&before)
	for _, key := range []string{"empty-1", "empty-2"} {
		empty := workspaceExecutionHTTP(t, f, "POST", serviceClaimPath(f), key, map[string]any{}, 200, false)
		if empty["execution"] != nil {
			t.Fatal(empty)
		}
	}
	f.a.DB.Model(&IdempotencyRecord{}).Count(&after)
	if before != after {
		t.Fatal("empty polling persisted records")
	}
	report := map[string]any{"execution_id": claim["execution_id"], "expected_revision": claim["revision"], "lease_id": claim["lease_id"], "fencing_token": claim["fencing_token"], "status": "EXECUTION_COMPLETED", "result_ref": "synthetic-output"}
	workspaceExecutionHTTP(t, f, "POST", path+"/reports", "report", report, 409, false)
	var row serviceTaskWorkspace
	scope := workspaceScope{service: f.a.Config.SharedWorkload.ServiceID, module: "P4", brand: f.brand, app: f.app}
	f.a.DB.Take(&row, "task_key = ?", scope.key("task", "server-task"))
	var summary, payload map[string]any
	json.Unmarshal([]byte(row.Summary), &summary)
	json.Unmarshal([]byte(row.Payload), &payload)
	result := map[string]any{"producer": "FUNCTIONS", "complete": true, "outcome": "PASS", "result_sha256": textHash("original algorithm result"), "standard_sha256": textHash("server-task"), "capture_sha256": textHash("not-required")}
	summary["review_result"] = result
	summary["capture_sha256"] = textHash("not-required")
	summary["collection"] = map[string]any{"state": "NOT_REQUIRED"}
	summary["state"] = "COMPLETED"
	summary["execution_id"] = created["execution_id"]
	archive := summary["file_archive"].(map[string]any)
	archive["state"] = "VERIFIED"
	archive["output"] = map[string]any{"state": "VERIFIED", "files": []any{map[string]any{"file_id": "synthetic-output", "sha256": textHash("report bytes")}}}
	output := map[string]any{"state": "VERIFIED", "files": []any{map[string]any{"file_id": "synthetic-output", "sha256": textHash("report bytes"), "operation_id": "output-server-task", "name": "report.xlsx", "size": 12}}}
	payload["archive"].(map[string]any)["output"] = output
	if err := f.a.DB.Create(&FileRecord{ID: "synthetic-output", BrandID: f.brand, ModuleID: "P4", ApplicationID: f.app, TaskID: "server-task", SHA256: textHash("report bytes"), CreatedBy: "user", StorageKey: newID(), LineageID: newID(), Version: 1, Size: 12}).Error; err != nil {
		t.Fatal(err)
	}
	input := serviceArchiveInput{Scope: SharedTaskScope{ModuleID: "P4", BrandID: f.brand, ApplicationID: f.app, TaskID: "server-task"}, Role: "result", Filename: "report.xlsx", Size: 12, SHA256: textHash("report bytes")}
	receipt := serviceArchiveReceipt{serviceArchiveInput: input, FileID: "synthetic-output"}
	if err := f.a.DB.Create(&IdempotencyRecord{KeyHash: digest([]any{"service", f.a.Config.SharedWorkload.ServiceID, serviceArchiveScope, "output-server-task"}), RequestHash: digest(input), Response: string(mustJSON(receipt)), Owner: newID(), CreatedAt: now()}).Error; err != nil {
		t.Fatal(err)
	}
	f.send(t, "PUT", f.workspacePath()+"/server-task", "", f.workspace, replaceWorkspaceRequest{ExpectedRevision: 3, Payload: mustJSON(payload), Summary: mustJSON(summary)}, 200)
	if err := f.a.DB.Model(&FileRecord{}).Where("id = ?", "synthetic-output").Update("created_by", "other").Error; err != nil {
		t.Fatal(err)
	}
	workspaceExecutionHTTP(t, f, "POST", path+"/reports", "wrong-owner", report, 409, false)
	if err := f.a.DB.Model(&FileRecord{}).Where("id = ?", "synthetic-output").Update("created_by", "user").Error; err != nil {
		t.Fatal(err)
	}
	keyHash := digest([]any{"service", f.a.Config.SharedWorkload.ServiceID, serviceArchiveScope, "output-server-task"})
	wrongReceipt := receipt
	wrongReceipt.Role = "original"
	if err := f.a.DB.Model(&IdempotencyRecord{}).Where("key_hash = ?", keyHash).Updates(map[string]any{"request_hash": digest(wrongReceipt.serviceArchiveInput), "response": string(mustJSON(wrongReceipt))}).Error; err != nil {
		t.Fatal(err)
	}
	workspaceExecutionHTTP(t, f, "POST", path+"/reports", "wrong-role", report, 409, false)
	if err := f.a.DB.Model(&IdempotencyRecord{}).Where("key_hash = ?", keyHash).Updates(map[string]any{"request_hash": digest(input), "response": string(mustJSON(receipt))}).Error; err != nil {
		t.Fatal(err)
	}
	completed := workspaceExecutionHTTP(t, f, "POST", path+"/reports", "report", report, 200, false)
	if completed["dispatch_state"] != "EXECUTION_COMPLETED" || completed["result_ref"] != "synthetic-output" {
		t.Fatal(completed)
	}
	workspaceExecutionHTTP(t, f, "POST", path+"/reports", "report", report, 200, false)
	current := workspaceExecutionHTTP(t, f, "GET", path, "", nil, 200, false)
	seedNotificationFixture(t, f.a)
	eid := created["execution_id"].(string)
	body := map[string]any{"recipient_id": immediateNotificationRecipient, "include_result": true}
	workspaceExecutionHTTP(t, f, "POST", "/me/executions/"+eid+"/notifications", "late-result", body, 200, true)
	messages := &cardCapture{}
	for i := 0; i < 2; i++ {
		if err := f.a.RunTaskNotificationPass(context.Background(), messages); err != nil {
			t.Fatal(err)
		}
	}
	if len(messages.cards) != 1 || messages.cards[0].title != "Columbia 复查完成" {
		t.Fatal(messages.cards)
	}
	if current["revision"] != completed["revision"] {
		t.Fatal(current)
	}
	if err := f.a.DB.Model(&Grant{}).Where("employee_id = ? AND brand_id = ?", "user", f.brand).Update("status", "REVOKED").Error; err != nil {
		t.Fatal(err)
	}
	workspaceExecutionHTTP(t, f, "POST", path+"/reports", "report", report, 403, false)
}

func TestWorkspaceServiceScheduleNameReminderAndExpiry(t *testing.T) {
	f := servicePrepared(t, "scheduled-service")
	seedNotificationFixture(t, f.a)
	path := serviceExecutionPath(f, "scheduled-service")
	due := now().Add(time.Minute)
	created := workspaceExecutionHTTP(t, f, "POST", path, "schedule", map[string]any{"expected_revision": 2, "due_at": due}, 202, false)
	if created["dispatch_state"] != "SCHEDULED" || created["schedule_id"] == nil {
		t.Fatal(created)
	}
	if err := MigrateExecutionDisplayNames(f.a.DB); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		snapshot := workspaceExecutionHTTP(t, f, "GET", path, "", nil, 200, false)
		if snapshot["schedule_id"] != created["schedule_id"] {
			t.Fatal(snapshot)
		}
	}
	cards := &cardCapture{}
	for i := 0; i < 2; i++ {
		if err := f.a.RunTaskNotificationPass(context.Background(), cards); err != nil {
			t.Fatal(err)
		}
	}
	if len(cards.cards) != 1 || cards.cards[0].to != "ou_fixture" || cards.cards[0].title != "Columbia 定时复查即将开始" {
		t.Fatal(cards.cards)
	}
	eid := created["execution_id"].(string)
	workspaceExecutionHTTP(t, f, "PUT", "/me/executions/"+eid+"/display-name", "name", map[string]any{"display_name": "离线核价任务"}, 200, true)
	// A scoped administrator recipient is not an employee's self binding.
	binding := TaskNotificationRecipientBinding{ID: "b1111111-1111-4111-8111-111111111111", EmployeeID: "user", BrandID: f.brand, ApplicationID: f.app, Kind: "person", ProviderApplicationID: "fixture-app", ProviderID: "ou_scoped", Name: "合成收件人", Active: true}
	if err := f.a.DB.Create(&binding).Error; err != nil {
		t.Fatal(err)
	}
	workspaceExecutionHTTP(t, f, "POST", "/me/executions/"+eid+"/notifications", "scoped-denied", map[string]any{"recipient_id": binding.ID, "remind_at": due.Add(-time.Second)}, 403, true)
	var notifications int64
	if err := f.a.DB.Model(&TaskNotification{}).Where("execution_id = ? AND recipient_id = ?", eid, binding.ID).Count(&notifications).Error; err != nil || notifications != 0 {
		t.Fatal("denied recipient persisted", err, notifications)
	}
	workspaceExecutionHTTP(t, f, "POST", "/me/executions/"+eid+"/notifications", "reminder", map[string]any{"recipient_id": immediateNotificationRecipient, "include_result": true}, 200, true)
	listed := f.send(t, "GET", "/automation/my-review-schedules", f.login, "", nil, 200)
	if len(listed["items"].([]any)) != 1 {
		t.Fatal(listed)
	}
	empty := workspaceExecutionHTTP(t, f, "POST", serviceClaimPath(f), "early", map[string]any{}, 200, false)
	if empty["execution"] != nil {
		t.Fatal("scheduled task ran early")
	}
	if err := f.a.DB.Model(&reviewSchedule{}).Where("execution_id = ?", eid).Update("due_at", now().Add(-time.Second)).Error; err != nil {
		t.Fatal(err)
	}
	if err := f.a.DispatchReviewSchedules(context.Background()); err != nil {
		t.Fatal(err)
	}
	claim := workspaceExecutionHTTP(t, f, "POST", serviceClaimPath(f), "due", map[string]any{}, 200, false)["execution"].(map[string]any)
	if claim["execution_id"] != eid {
		t.Fatal(claim)
	}
	if err := f.a.DB.Model(&Execution{}).Where("id = ?", eid).Update("lease_expires_at", now().Add(-time.Second)).Error; err != nil {
		t.Fatal(err)
	}
	if err := f.a.DispatchReviewSchedules(context.Background()); err != nil {
		t.Fatal(err)
	}
	current := workspaceExecutionHTTP(t, f, "GET", path, "", nil, 200, false)
	if current["dispatch_state"] != "OUTCOME_UNKNOWN" {
		t.Fatal(current)
	}
	workspaceExecutionHTTP(t, f, "POST", path+"/reports", "late", map[string]any{"execution_id": eid, "expected_revision": claim["revision"], "lease_id": claim["lease_id"], "fencing_token": claim["fencing_token"], "status": "FAILED", "error_code": "ALGORITHM_FAILED"}, 409, false)
	if next := workspaceExecutionHTTP(t, f, "POST", serviceClaimPath(f), "no-repeat", map[string]any{}, 200, false); next["execution"] != nil {
		t.Fatal("unknown computation reran")
	}
}

func TestRegisteredCaptureSchedulesDispatchExactThreeScopes(t *testing.T) {
	for _, tool := range []string{"bape", "rapido", "columbia"} {
		t.Run(tool, func(t *testing.T) {
			f := newP4RegisteredFixture(t, tool)
			task := "scheduled-capture"
			f.send(t, "POST", f.workspacePath(), "", f.workspace, f.source(task), 201)
			f.prepareOriginal(t, task)
			due := now().Add(time.Minute)
			env := f.envelope(task)
			plan := f.send(t, "POST", "/automation/my-review-schedules", f.login, "", map[string]any{"due_at": due, "envelope": env}, 201)
			if err := f.a.DB.Model(&reviewSchedule{}).Where("id = ?", plan["schedule_id"]).Update("due_at", now().Add(-time.Second)).Error; err != nil {
				t.Fatal(err)
			}
			if err := f.a.DispatchReviewSchedules(context.Background()); err != nil {
				t.Fatal(err)
			}
			var ex Execution
			f.a.DB.Take(&ex, "id = ?", plan["execution_id"])
			if ex.State != "QUEUED" || ex.Kind != "EMPLOYEE_AGENT" {
				t.Fatal(ex.State, ex.Kind)
			}
		})
	}
}

func TestWorkspaceServiceExecutionRejectsCrossScopeAndCapture(t *testing.T) {
	for _, change := range []string{"capture-operation", "owner-key", "grant", "original", "binding-owner", "no-scope"} {
		t.Run(change, func(t *testing.T) {
			f := servicePrepared(t, "denied-task")
			path := serviceExecutionPath(f, "denied-task")
			var row serviceTaskWorkspace
			f.a.DB.Take(&row, "task_id = ?", "denied-task")
			switch change {
			case "capture-operation":
				var payload, summary map[string]any
				json.Unmarshal([]byte(row.Payload), &payload)
				json.Unmarshal([]byte(row.Summary), &summary)
				payload["task"].(map[string]any)["operation"] = "guide-price"
				summary["operation"] = "guide-price"
				summary["identity"].(map[string]any)["operation"] = "guide-price"
				f.a.DB.Model(&row).Updates(map[string]any{"payload": string(mustJSON(payload)), "summary": string(mustJSON(summary))})
			case "owner-key":
				f.a.DB.Model(&row).Update("owner_key", "forged")
			case "grant":
				f.a.DB.Model(&Grant{}).Where("employee_id = ? AND brand_id = ?", "user", f.brand).Update("status", "REVOKED")
			case "original":
				f.a.DB.Model(&FileRecord{}).Where("task_id = ?", "denied-task").Update("sha256", textHash("different bytes"))
			case "binding-owner":
				f.a.DB.Model(&serviceTaskBinding{}).Where("task_id = ?", "denied-task").Update("employee_id", "other")
			case "no-scope":
				f.a.Config.PortableReviewClosureScopes = nil
			}
			status := 403
			if change == "no-scope" {
				status = 503
			}
			workspaceExecutionHTTP(t, f, "POST", path, "deny", map[string]any{"expected_revision": 2}, status, false)
			var n int64
			f.a.DB.Model(&Execution{}).Count(&n)
			if n != 0 {
				t.Fatal("rejection created execution")
			}
		})
	}
	f := servicePrepared(t, "wrong-verifier")
	original := f.workspace
	f.workspace = f.workload
	workspaceExecutionHTTP(t, f, "POST", serviceExecutionPath(f, "wrong-verifier"), "wrong", map[string]any{"expected_revision": 2}, 401, false)
	f.workspace = original
	wrong := serviceExecutionPath(f, "wrong-verifier")
	wrong = "/service-task-workspaces/P4/p4-rapido-review/842552234f8c9496f6c55ba2359ae221/tasks/wrong-verifier/execution"
	workspaceExecutionHTTP(t, f, "POST", wrong, "scope", map[string]any{"expected_revision": 2}, 403, false)
}

func TestWorkspaceServiceReportFencingAndReconciliation(t *testing.T) {
	f := servicePrepared(t, "fenced")
	path := serviceExecutionPath(f, "fenced")
	workspaceExecutionHTTP(t, f, "POST", path, "create-fenced", map[string]any{"expected_revision": 2}, 202, false)
	claim := workspaceExecutionHTTP(t, f, "POST", serviceClaimPath(f), "claim-fenced", map[string]any{}, 200, false)["execution"].(map[string]any)
	report := map[string]any{"execution_id": claim["execution_id"], "expected_revision": claim["revision"], "lease_id": claim["lease_id"], "fencing_token": float64(99), "status": "FAILED", "error_code": "REVIEW_RESULT_INCOMPLETE"}
	workspaceExecutionHTTP(t, f, "POST", path+"/reports", "wrong-fence", report, 409, false)
	report["fencing_token"] = claim["fencing_token"]
	report["lease_id"] = "wrong-lease"
	workspaceExecutionHTTP(t, f, "POST", path+"/reports", "wrong-lease", report, 409, false)
	report["lease_id"] = claim["lease_id"]
	if err := f.a.DB.Model(&Execution{}).Where("id = ?", claim["execution_id"]).Update("lease_expires_at", now().Add(-time.Second)).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := f.a.reconcileAutomation(f.a.DB, 100); err != nil {
		t.Fatal(err)
	}
	workspaceExecutionHTTP(t, f, "POST", path+"/reports", "late-failed", report, 409, false)
	current := workspaceExecutionHTTP(t, f, "GET", path, "", nil, 200, false)
	if current["dispatch_state"] != "OUTCOME_UNKNOWN" {
		t.Fatal(current)
	}
}

func TestWorkspaceServiceClaimTwoAppsCannotDuplicateExecution(t *testing.T) {
	f := servicePrepared(t, "two-apps")
	workspaceExecutionHTTP(t, f, "POST", serviceExecutionPath(f, "two-apps"), "create", map[string]any{"expected_revision": 2}, 202, false)
	other, err := NewApp(f.a.Config, f.a.DB, f.a.Vault, nil)
	if err != nil {
		t.Fatal(err)
	}
	type response struct {
		status int
		body   map[string]any
	}
	results := make(chan response, 2)
	var ready sync.WaitGroup
	ready.Add(2)
	start := make(chan struct{})
	for i, app := range []*App{f.a, other} {
		go func(i int, app *App) {
			ready.Done()
			<-start
			r := httptest.NewRequest("POST", "/api/core/v1"+serviceClaimPath(f), bytes.NewReader([]byte(`{}`)))
			r.Header.Set("Authorization", "Bearer "+f.workspace)
			r.Header.Set("Idempotency-Key", []string{"first-pod", "second-pod"}[i])
			w := httptest.NewRecorder()
			app.ServeHTTP(w, r)
			var body map[string]any
			json.Unmarshal(w.Body.Bytes(), &body)
			results <- response{w.Code, body}
		}(i, app)
	}
	ready.Wait()
	close(start)
	claimed := 0
	for range 2 {
		result := <-results
		if result.status != 200 && result.status != 409 {
			t.Fatalf("unexpected concurrent claim response %d %v", result.status, result.body)
		}
		if result.body["execution"] != nil {
			claimed++
		}
	}
	if claimed != 1 {
		t.Fatalf("one real execution must have one lease, got %d", claimed)
	}
	var ex Execution
	f.a.DB.Where("state = ?", "RUNNING").Take(&ex)
	if ex.Fence != 1 {
		t.Fatal("duplicate fencing token", ex.Fence)
	}
}
