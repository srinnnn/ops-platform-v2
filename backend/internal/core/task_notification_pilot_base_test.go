//go:build baseplatform

package core

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"
)

func pilotNotificationFixture(t *testing.T, tool string, server bool) (p4RegisteredFixture, string, TaskNotificationRecipientBinding) {
	t.Helper()
	f := newP4RegisteredFixture(t, tool)
	const tid = "test-notify"
	f.send(t, "POST", f.workspacePath(), "", f.workspace, f.source(tid), 201)
	f.prepareOriginal(t, tid)
	var id string
	if server {
		id = workspaceExecutionHTTP(t, f, "POST", serviceExecutionPath(f, tid), "create", map[string]any{"expected_revision": 2}, 202, false)["execution_id"].(string)
	} else {
		id = f.send(t, "POST", "/automation/my-review-executions", f.login, "", f.envelope(tid), 202)["execution_id"].(string)
	}
	for _, err := range []error{MigrateExecutionDisplayNames(f.a.DB), MigrateTaskNotifications(f.a.DB), MigrateTaskNotificationRequests(f.a.DB)} {
		if err != nil {
			t.Fatal(err)
		}
	}
	f.a.Config.TaskNotifications = &TaskNotificationConfig{AppID: "fixture-app", SecretRef: "fixture-secret"}
	b := TaskNotificationRecipientBinding{ID: immediateNotificationRecipient, EmployeeID: "user", Kind: "person", ProviderApplicationID: "fixture-app", ProviderID: "ou_fixture", Name: "合成收件人", Active: true}
	if err := f.a.DB.Create(&b).Error; err != nil {
		t.Fatal(err)
	}
	return f, id, b
}

func pilotNotificationFinish(t *testing.T, f p4RegisteredFixture, id string, server bool) {
	t.Helper()
	const tid = "test-notify"
	var output map[string]any
	if !server {
		task := tid
		eid := id
		proof := portableTestProof(t)
		f.send(t, "POST", "/automation/my-review-session-grants", f.login, "", map[string]any{"brand_id": f.brand, "application_id": f.app, "task_id": task, "code_challenge": reviewProofDigest(proof)}, 200)
		grant := f.send(t, "POST", "/automation/review-session-grants/redeem", "", "", map[string]any{"code_verifier": proof}, 200)
		expires, err := time.Parse(time.RFC3339Nano, grant["expires_at"].(string))
		if err != nil || expires.After(now().Add(2*time.Hour)) {
			t.Fatal("task grant lost its original upper bound")
		}
		token, resource := grant["device_bearer"].(string), grant["resource_id"].(string)
		path := "/automation/resources/" + resource
		row := f.send(t, "GET", path, "", token, nil, 200)
		hb := f.send(t, "POST", path+"/heartbeats", "", token, map[string]any{"resource_generation": 1, "expected_revision": row["revision"], "event_id": newID(), "runtime_version": "1.0.0", "observed_at": now().Format(time.RFC3339Nano)}, 200)
		assignment := f.send(t, "POST", path+"/claims", "", token, map[string]any{"resource_generation": 1, "expected_revision": hb["revision"], "idempotency_key": newID()}, 200)["assignment"].(map[string]any)
		if assignment["task_id"] != task || assignment["execution_id"] != eid {
			t.Fatal("claim changed task")
		}

		f.finishWithServiceReceipt(t, task, eid, resource, token, assignment)
		var file FileRecord
		if err := f.a.DB.Take(&file, "task_id = ? AND sha256 = ?", task, textHash("out")).Error; err != nil {
			t.Fatal(err)
		}
		output = map[string]any{"file_id": file.ID}
	} else {
		scope := SharedTaskScope{BrandID: f.brand, ModuleID: "P4", ApplicationID: f.app, TaskID: tid}
		token := f.send(t, "POST", "/service-credentials", "", f.workload, scope, 200)["access_token"].(string)
		name := map[string]string{"export": "export-verification.zip", "coupon": "coupon-review.json", "workbook": "workbook-review.json"}[f.tool]
		output = archiveTestRequest(t, f.a, "PUT", "/service-file-uploads/result-"+tid, token, strings.NewReader("out"), map[string]string{
			"Content-Type": "application/octet-stream", "Content-Disposition": "attachment; filename=" + name, "X-File-Role": "result", "X-File-SHA256": textHash("out"), "X-File-Size": "3",
		}, 201)

	}
	var row serviceTaskWorkspace
	if err := f.a.DB.Take(&row, "task_id = ?", tid).Error; err != nil {
		t.Fatal(err)
	}
	var doc map[string]any
	if err := json.Unmarshal([]byte(row.Summary), &doc); err != nil {
		t.Fatal(err)
	}
	outcome := "FAIL"
	if server {
		outcome = "PASS"
	}
	doc["review_result"] = map[string]any{"producer": "FUNCTIONS", "complete": true, "outcome": outcome, "result_sha256": textHash("synthetic-business-result"), "standard_sha256": textHash(tid), "capture_sha256": textHash("capture")}
	doc["collection"] = map[string]any{"state": "COMPLETE", "complete": true}
	doc["capture_sha256"] = textHash("capture")
	doc["state"] = "COMPLETED"
	doc["execution_id"] = id
	if f.tool == "export" {
		doc["result_receipt"] = map[string]any{"result_id": tid, "task_id": tid, "execution_id": id, "result_sha256": textHash("synthetic-business-result")}
	}
	ar := doc["file_archive"].(map[string]any)
	ar["state"] = "VERIFIED"
	ar["output"] = map[string]any{"state": "VERIFIED", "files": []any{map[string]any{"file_id": output["file_id"], "sha256": textHash("out")}}}
	mrUpdate(t, f.a, &serviceTaskWorkspace{}, "task_id = ?", tid, map[string]any{"summary": string(mustJSON(doc))})

	if server {
		var payload map[string]any
		if err := json.Unmarshal([]byte(row.Payload), &payload); err != nil {
			t.Fatal(err)
		}
		payload["archive"].(map[string]any)["output"] = map[string]any{"state": "VERIFIED", "files": []any{map[string]any{
			"file_id": output["file_id"], "sha256": textHash("out"), "operation_id": "result-" + tid, "name": "workbook-review.json", "size": 3,
		}}}
		mrUpdate(t, f.a, &serviceTaskWorkspace{}, "task_id = ?", tid, map[string]any{"payload": string(mustJSON(payload))})
		changes := map[string]any{"state": "EXECUTION_COMPLETED", "result_ref": output["file_id"]}
		mrUpdate(t, f.a, &Execution{}, "id = ?", id, changes)
	}
}

func TestPilotResultDelivery(t *testing.T) {
	for _, tool := range []string{"export", "coupon", "workbook", "server"} {
		t.Run(tool, func(t *testing.T) {
			server := tool == "server"
			if server {
				tool = "workbook"
			}
			f, id, b := pilotNotificationFixture(t, tool, server)
			path := "/me/executions/" + id + "/notifications"
			input := taskNotificationInput{RecipientID: b.ID, IncludeResult: true, AdditionalRecipientIDs: []string{peerBinding}}
			addSelfTarget(t, f.a, peerBinding)
			workspaceExecutionHTTP(t, f, "POST", path, "fanout", input, 404, true)
			input.AdditionalRecipientIDs = nil
			for _, key := range []string{"save", "save", "another"} {
				read := workspaceExecutionHTTP(t, f, "POST", path, key, input, 200, true)
				if read["include_result"] != true {
					t.Fatal(read)
				}
			}
			read := workspaceExecutionHTTP(t, f, "GET", path, "", nil, 200, true)
			if read["include_result"] != true {
				t.Fatal(read)
			}
			messages := reviewMessages{}
			pass := func() {
				if err := f.a.RunTaskNotificationPass(context.Background(), messages); err != nil {
					t.Fatal(err)
				}
			}
			pass()
			if len(messages["ou_fixture"]) != 1 || !strings.Contains(messages["ou_fixture"][0], "任务提醒") {
				t.Fatal(messages)
			}
			pilotNotificationFinish(t, f, id, server)
			pass()
			pass()
			want := "发现业务差异"
			if server {
				want = "核对通过"
			}
			if len(messages) != 1 || len(messages["ou_fixture"]) != 2 || !strings.Contains(messages["ou_fixture"][1], want) {
				t.Fatal(messages)
			}
		})
	}
}

func TestPilotResultGuards(t *testing.T) {
	for _, bad := range []string{"binding", "actor", "closure", "ref", "owner", "permission", "receipt", "expired", "pending", "replaced", "changed-digest", "missing-proof", "system", "failed", "cancelled", "incomplete", "unknown"} {
		t.Run(bad, func(t *testing.T) {
			f, id, b := pilotNotificationFixture(t, "coupon", false)
			path := "/me/executions/" + id + "/notifications"
			workspaceExecutionHTTP(t, f, "POST", path, "save", taskNotificationInput{RecipientID: b.ID, IncludeResult: true}, 200, true)
			pilotNotificationFinish(t, f, id, false)
			want := ""
			switch bad {
			case "actor":
				mrUpdate(t, f.a, &TaskNotificationRecipientBinding{}, "id = ?", b.ID, map[string]any{"employee_id": "another"})
			case "binding":
				mrUpdate(t, f.a, &serviceTaskBinding{}, "task_id = ?", "test-notify", map[string]any{"revoked": true})
			case "closure":
				mrUpdate(t, f.a, &Execution{}, "id = ?", id, map[string]any{"closure_state": "REVIEW_REQUIRED"})
			case "ref":
				mrUpdate(t, f.a, &Execution{}, "id = ?", id, map[string]any{"result_ref": "other"})
			case "owner":
				mrUpdate(t, f.a, &FileRecord{}, "sha256 = ?", textHash("out"), map[string]any{"created_by": "other"})
			case "permission":
				mrUpdate(t, f.a, &Grant{}, "employee_id = ?", "user", map[string]any{"status": "REVOKED"})
			case "receipt":
				mrUpdate(t, f.a, &FileRecord{}, "sha256 = ?", textHash("out"), map[string]any{"size": 8})
			case "expired", "cancelled", "failed":
				want = map[string]string{"expired": "已过期", "cancelled": "已取消", "failed": "执行失败"}[bad]
				mrUpdate(t, f.a, &Execution{}, "id = ?", id, map[string]any{"state": strings.ToUpper(bad), "result_ref": "", "closure_state": ""})
			case "system":
				mrUpdate(t, f.a, &Execution{}, "id = ?", id, map[string]any{"state": "OUTCOME_UNKNOWN", "expires_at": now().Add(-time.Hour)})
			case "missing-proof":
				mrUpdate(t, f.a, &Execution{}, "id = ?", id, map[string]any{"lease_id": "missing"})
			case "unknown", "pending", "incomplete", "replaced", "changed-digest":
				var row serviceTaskWorkspace
				if err := f.a.DB.Take(&row, "task_id = ?", "test-notify").Error; err != nil {
					t.Fatal(err)
				}
				var doc map[string]any
				if err := json.Unmarshal([]byte(row.Summary), &doc); err != nil {
					t.Fatal(err)
				}
				if bad == "replaced" {
					scope := SharedTaskScope{BrandID: f.brand, ModuleID: "P4", ApplicationID: f.app, TaskID: row.TaskID}
					token := f.send(t, "POST", "/service-credentials", "", f.workload, scope, 200)["access_token"].(string)
					output := archiveTestRequest(t, f.a, "PUT", "/service-file-uploads/updated-output", token, strings.NewReader("new"), map[string]string{"Content-Type": "application/octet-stream", "Content-Disposition": "attachment; filename=coupon-review.json", "X-File-Role": "result", "X-File-SHA256": textHash("new"), "X-File-Size": "3"}, 201)
					doc["file_archive"].(map[string]any)["output"] = map[string]any{"state": "VERIFIED", "files": []any{map[string]any{"file_id": output["file_id"], "sha256": textHash("new")}}}
					doc["review_result"].(map[string]any)["outcome"] = "PASS"
				} else if bad == "changed-digest" {
					doc["review_result"].(map[string]any)["result_sha256"] = textHash("revised")
				} else if bad == "pending" {
					doc["file_archive"].(map[string]any)["state"] = "PENDING"
				} else if bad == "unknown" {
					doc["review_result"].(map[string]any)["outcome"] = "UNKNOWN"
				} else {
					doc["state"] = "INCOMPLETE"
					doc["review_result"].(map[string]any)["complete"] = false
					want = "核对未完成"
				}
				mrUpdate(t, f.a, &serviceTaskWorkspace{}, "task_id = ?", row.TaskID, map[string]any{"summary": string(mustJSON(doc))})
			}
			messages := reviewMessages{}
			for range 2 {
				if err := f.a.RunTaskNotificationPass(context.Background(), messages); err != nil {
					t.Fatal(err)
				}
			}
			if want == "" && len(messages) > 0 || want != "" && (len(messages[b.ProviderID]) != 1 || !strings.Contains(messages[b.ProviderID][0], want)) {
				t.Fatal(messages)
			}
		})
	}
}

func TestPilotResultPrimaryMustBeOwnerEvenForAdministrator(t *testing.T) {
	f, id, b := pilotNotificationFixture(t, "export", false)
	path := "/me/executions/" + id + "/notifications"
	other := addSelfTarget(t, f.a, peerBinding)
	request := taskNotificationInput{RecipientID: other.ID, IncludeResult: true}
	workspaceExecutionHTTP(t, f, "POST", path, "other", request, 404, true)
	mrUpdate(t, f.a, &Employee{}, "id = ?", "user", map[string]any{"superadmin": true})
	workspaceExecutionHTTP(t, f, "POST", path, "admin-other", request, 404, true)
	workspaceExecutionHTTP(t, f, "POST", path, "admin-other-reminder", taskNotificationInput{RecipientID: other.ID}, 404, true)
	for _, kind := range []string{"person", "group"} {
		target := b
		target.BrandID, target.ApplicationID, target.Kind = f.brand, f.app, kind
		target.ID, target.ProviderID = "d1111111-1111-4111-8111-111111111111", "ou_scoped"
		if kind == "group" {
			target.ID, target.ProviderID = "d2222222-2222-4222-8222-222222222222", "oc_scoped"
		}
		if err := f.a.DB.Create(&target).Error; err != nil {
			t.Fatal(err)
		}
		workspaceExecutionHTTP(t, f, "POST", path, "admin-scoped-"+kind, taskNotificationInput{RecipientID: target.ID}, 403, true)
	}
	var count int64
	if err := f.a.DB.Model(&TaskNotification{}).Where("execution_id = ?", id).Count(&count).Error; err != nil || count != 0 {
		t.Fatal(err, count)
	}
	at := now().Add(time.Minute)
	request.RecipientID = b.ID
	request.RemindAt = &at
	got := workspaceExecutionHTTP(t, f, "POST", path, "admin-self", request, 200, true)
	if got["include_result"] != true || got["immediate"] == true {
		t.Fatal(got)
	}
}

func TestPilotResultEmployeeDirectory(t *testing.T) {
	for _, tool := range []string{"export", "coupon", "workbook", "revoked", "admin", "changed-scope"} {
		t.Run(tool, func(t *testing.T) {
			brandTool := tool
			if tool == "revoked" || tool == "admin" || tool == "changed-scope" {
				brandTool = "export"
			}
			f, id, b := pilotNotificationFixture(t, brandTool, false)
			peer := addSelfTarget(t, f.a, peerBinding)
			path := "/me/executions/" + id + "/notifications"
			lookup := func(want int) {
				got := f.send(t, "GET", "/me/task-notification-employees?brand_id="+f.brand+"&application_id="+f.app+"&q=合成目标", f.login, "", nil, 200)
				items := got["items"].([]any)
				if len(items) != want || want == 1 && items[0].(map[string]any)["recipient_id"] != peer.ID {
					t.Fatal(got)
				}
			}
			lookup(0)
			in := taskNotificationInput{RecipientID: b.ID, IncludeResult: true, AdditionalRecipientIDs: []string{peer.ID}}
			workspaceExecutionHTTP(t, f, "POST", path, "deny", in, 404, true)
			if tool == "admin" {
				mrUpdate(t, f.a, &Employee{}, "id = ?", "user", map[string]any{"superadmin": true})
				lookup(0)
				workspaceExecutionHTTP(t, f, "POST", path, "admin-deny", in, 404, true)
			}
			{
				for _, v := range []any{
					&BrandMembership{EmployeeID: "target", BrandID: f.brand, Active: true, Confirmed: true, Epoch: 1, Revision: 1},
					&ModuleMembership{EmployeeID: "target", BrandID: f.brand, ModuleID: "P4", Active: true, Confirmed: true, Epoch: 1, Revision: 1},
					&Grant{ID: "target-access", EmployeeID: "target", BrandID: f.brand, Epoch: 1, ModuleID: "P4", ApplicationID: "other", Actions: []string{"view"}, StartsAt: syntheticGrantStart(), Status: "ACTIVE", Revision: 1},
				} {
					if err := f.a.DB.Create(v).Error; err != nil {
						t.Fatal(err)
					}
				}
				lookup(0)
				workspaceExecutionHTTP(t, f, "POST", path, "wrong-app", in, 403, true)
				mrUpdate(t, f.a, &Grant{}, "id = ?", "target-access", map[string]any{"application_id": f.app})
			}
			lookup(1)
			tooMany := in
			tooMany.AdditionalRecipientIDs = make([]string, 20)
			workspaceExecutionHTTP(t, f, "POST", path, "overflow", tooMany, 422, true)
			dup := in
			dup.AdditionalRecipientIDs = []string{peer.ID, peer.ID}
			workspaceExecutionHTTP(t, f, "POST", path, "duplicate", dup, 422, true)
			for range 2 {
				workspaceExecutionHTTP(t, f, "POST", path, "submit", in, 200, true)
			}
			got := workspaceExecutionHTTP(t, f, "GET", path, "", nil, 200, true)
			ids := got["additional_recipient_ids"].([]any)
			if len(ids) != 1 || ids[0] != peer.ID || got["recipient_id"] != b.ID || got["include_result"] != true {
				t.Fatal(got)
			}
			if tool == "changed-scope" {
				mrUpdate(t, f.a, &Employee{}, "id = ?", "user", map[string]any{"superadmin": true})
				mrUpdate(t, f.a, &TaskNotificationRecipientBinding{}, "id = ?", peer.ID, map[string]any{"brand_id": f.brand, "application_id": f.app, "employee_id": "user"})
			}
			if tool == "revoked" {
				mrUpdate(t, f.a, &Grant{}, "id = ?", "target-access", map[string]any{"status": "REVOKED"})
				lookup(0)
			}
			messages := reviewMessages{}
			pass := func() {
				if err := f.a.RunTaskNotificationPass(context.Background(), messages); err != nil {
					t.Fatal(err)
				}
			}
			pass()
			pilotNotificationFinish(t, f, id, false)
			pass()
			pass()
			want := 2
			if tool == "revoked" || tool == "changed-scope" {
				want = 0
			}
			if len(messages[b.ProviderID]) != 2 || len(messages[peer.ProviderID]) != want {
				t.Fatal(messages)
			}
			if want == 2 && (!strings.Contains(messages[peer.ProviderID][1], "发现业务差异") || strings.Contains(messages[peer.ProviderID][1], "http")) {
				t.Fatal(messages)
			}
		})
	}
}
