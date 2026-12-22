package core

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"
)

// Synthetic enrollment uses the same management, workspace and login boundaries
// as the existing three-brand HTTP fixture. No merchant or real credential is used.
type p4RegisteredFixture struct {
	a                                                  *App
	tool, brand, app, shop, workload, workspace, login string
}

func newP4RegisteredFixture(t *testing.T, tool string) p4RegisteredFixture {
	t.Helper()
	return newP4RegisteredFixtures(t, tool)[tool]
}

func newP4RegisteredFixtures(t *testing.T, tools ...string) map[string]p4RegisteredFixture {
	t.Helper()
	scopes := map[string][3]string{
		"rituals":  {ritualsPriceAuditBrand, ritualsPriceAuditApp, "sit-rituals-review"},
		"bape":     {bapeToolkitBrand, bapeToolkitApp, "22"},
		"rapido":   {"842552234f8c9496f6c55ba2359ae221", "p4-rapido-review", "sit-rapido-review"},
		"columbia": {"44fb5b8cf9f4700a8ca57bd06605377e", "p4-columbia-review", "sit-columbia-review"},
	}
	seed := testApp(t)
	for _, tool := range tools {
		s := scopes[tool]
		if err := seed.DB.Create(&Brand{ID: s[0], Name: "Synthetic review", Status: "ACTIVE", Epoch: 1, Revision: 1}).Error; err != nil {
			t.Fatal(err)
		}
		actions := []string{"view", "execute", "file.upload", "file.download"}
		mgWrite(t, seed, "POST", "/applications", map[string]any{"application_id": s[1], "module_id": "P4", "name": "Synthetic review", "actions": actions}, 201)
		mgWrite(t, seed, "PUT", "/brands/"+s[0]+"/applications/"+s[1], map[string]any{"module_id": "P4", "enabled": true, "expected_revision": 0, "reason": "synthetic fixture"}, 200)
		for _, suffix := range []string{"", "/modules/P4"} {
			mgWrite(t, seed, "PUT", "/employees/user/brands/"+s[0]+suffix, map[string]any{"active": true, "expected_revision": 0, "expected_brand_epoch": 1, "reason": "synthetic fixture"}, 200)
		}
		var employee Employee
		if err := seed.DB.Take(&employee, "id = ?", "user").Error; err != nil {
			t.Fatal(err)
		}
		mgWrite(t, seed, "POST", "/employees/user/grants", map[string]any{"brand_id": s[0], "module_id": "P4", "application_id": s[1], "actions": actions, "expected_revision": employee.Revision, "reason": "synthetic fixture"}, 201)
	}
	for _, migrate := range []func() error{func() error { return MigrateTaskBindings(seed.DB) }, func() error { return MigrateTaskWorkspaces(seed.DB) }, func() error { return MigrateReviewSessions(seed.DB) }} {
		if err := migrate(); err != nil {
			t.Fatal(err)
		}
	}
	workload, login := portableTestProof(t), portableTestProof(t)
	cfg := seed.Config
	cfg.EnableLocal = false
	cfg.PublicOrigin = "https://functions.synthetic.invalid"
	cfg.SharedNASRoot = t.TempDir()
	cfg.PortableReviewSessions = true
	cfg.SharedWorkload = &SharedWorkloadConfig{ServiceID: "p4-registered-fixture", VerifierRef: "service-ref", SigningKeyRef: "sign-ref"}
	vault := &MemoryVault{Values: map[string]string{"service-ref": textHash(workload), "sign-ref": base64.StdEncoding.EncodeToString([]byte(strings.Repeat("S", 32)))}}
	workspaces := map[string]string{}
	for _, tool := range tools {
		s := scopes[tool]
		scope := ReviewPilotScope{BrandID: s[0], ApplicationID: s[1]}
		ref := "workspace-ref-" + tool
		workspaces[tool] = portableTestProof(t)
		vault.Values[ref] = textHash(workspaces[tool])
		cfg.PortableReviewClosureScopes = append(cfg.PortableReviewClosureScopes, scope)
		cfg.SharedWorkload.ReviewPilots = append(cfg.SharedWorkload.ReviewPilots, scope)
		cfg.SharedWorkload.WorkspaceScopes = append(cfg.SharedWorkload.WorkspaceScopes, TaskWorkspaceScope{ModuleID: "P4", BrandID: s[0], ApplicationID: s[1], VerifierRef: ref})
	}
	a, err := NewApp(cfg, seed.DB, vault, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := a.DB.Create(&LoginSession{SessionHash: textHash(login), CSRFHash: textHash("synthetic-csrf"), EmployeeID: "user", Active: true, ExpiresAt: now().Add(time.Hour)}).Error; err != nil {
		t.Fatal(err)
	}
	fixtures := map[string]p4RegisteredFixture{}
	for _, tool := range tools {
		s := scopes[tool]
		fixtures[tool] = p4RegisteredFixture{a, tool, s[0], s[1], s[2], workload, workspaces[tool], login}
	}
	return fixtures
}

func (f p4RegisteredFixture) send(t *testing.T, method, path, login, bearer string, body any, status int) map[string]any {
	t.Helper()
	r := httptest.NewRequest(method, "/api/core/v1"+path, bytes.NewReader(mustJSON(body)))
	if login != "" {
		r.AddCookie(&http.Cookie{Name: sessionCookie, Value: login})
		r.AddCookie(&http.Cookie{Name: csrfCookie, Value: "synthetic-csrf"})
		r.Header.Set("Origin", f.a.Config.PublicOrigin)
		r.Header.Set("X-CSRF-Token", "synthetic-csrf")
	}
	if bearer != "" {
		r.Header.Set("Authorization", "Bearer "+bearer)
	}
	w := httptest.NewRecorder()
	f.a.ServeHTTP(w, r)
	if w.Code != status {
		t.Fatalf("%s %s status %d want %d", method, path, w.Code, status)
	}
	var result map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &result); err != nil {
		t.Fatal(err)
	}
	return result
}

func (f p4RegisteredFixture) source(task string) createWorkspaceRequest {
	op := map[string]string{"bape": "price_review", "rapido": "price", "columbia": "direct", "rituals": "price"}[f.tool]
	identity := map[string]any{"task_id": task, "employee_id": "user", "brand_id": f.brand, "application_id": f.app, "shop_id": f.shop, "tool": f.tool, "operation": op}
	raw := copyMap(identity)
	raw["pilot"] = 1
	raw["state"] = "AWAITING_ORIGINAL"
	raw["standard_sha256"] = textHash(task)
	summary := copyMap(raw)
	summary["summary_version"] = reviewCollectionVersion
	summary["identity"] = identity
	summary["review_result"] = map[string]any{"producer": "FUNCTIONS", "complete": false, "outcome": "UNKNOWN", "result_sha256": nil, "standard_sha256": textHash(task), "capture_sha256": nil}
	return createWorkspaceRequest{TaskID: task, EmployeeID: "user", IdempotencyKey: task, RequestSHA256: textHash(task), Payload: mustJSON(map[string]any{"task": raw, "archive": map[string]any{}}), Summary: mustJSON(summary)}
}

func (f p4RegisteredFixture) workspacePath() string {
	return "/service-task-workspaces/P4/" + f.app + "/" + f.brand + "/tasks"
}

func TestRegisteredP4WorkspaceAdmission(t *testing.T) {
	for _, tool := range []string{"bape", "rapido", "columbia"} {
		t.Run(tool, func(t *testing.T) {
			f := newP4RegisteredFixture(t, tool)
			f.send(t, "POST", f.workspacePath(), "", f.workspace, f.source("synthetic-task"), 201)
		})
	}
}

func TestRegisteredP4UnapprovedProofWaitsWithoutWrites(t *testing.T) {
	for _, tool := range []string{"bape", "rapido", "columbia"} {
		t.Run(tool, func(t *testing.T) {
			f := newP4RegisteredFixture(t, tool)
			counts := func() []int64 {
				var result []int64
				for _, table := range []string{"p4_review_session_grants", "resources", "executions", "audit_events"} {
					var n int64
					if err := f.a.DB.Table(table).Count(&n).Error; err != nil {
						t.Fatal(err)
					}
					result = append(result, n)
				}
				return result
			}
			before := counts()
			for range 2 {
				out := f.send(t, "POST", "/automation/review-session-grants/redeem", "", "", map[string]any{"code_verifier": portableTestProof(t)}, 404)
				if out["error"].(map[string]any)["code"] != "REVIEW_SESSION_NOT_APPROVED" {
					t.Fatal("unknown proof did not remain a wait")
				}
			}
			for i, n := range counts() {
				if n != before[i] {
					t.Fatal("waiting created authority or audit state")
				}
			}
		})
	}
}

func (f p4RegisteredFixture) prepareOriginal(t *testing.T, task string) {
	t.Helper()
	f.prepareOriginalSource(t, task, f.source(task))
}
func (f p4RegisteredFixture) prepareOriginalSource(t *testing.T, task string, original createWorkspaceRequest) {
	t.Helper()
	scope := SharedTaskScope{ModuleID: "P4", BrandID: f.brand, ApplicationID: f.app, TaskID: task}
	intent := map[string]any{"module_id": "P4", "brand_id": f.brand, "application_id": f.app, "task_id": task, "employee_id": "user"}
	f.send(t, "POST", "/service-task-intents", "", f.workload, intent, 200)
	f.send(t, "PUT", "/service-task-bindings/"+task, f.login, "", map[string]any{"module_id": "P4", "brand_id": f.brand, "application_id": f.app}, 200)
	credential := f.send(t, "POST", "/service-credentials", "", f.workload, scope, 200)["access_token"].(string)
	name := map[string]string{"bape": "synthetic.xlsx", "rapido": "rapido-standard.json", "columbia": "columbia-standard.json", "rituals": "confirmed-standard.json"}[f.tool]
	operation := "original-" + task
	file := archiveTestRequest(t, f.a, "PUT", "/service-file-uploads/"+operation, credential, strings.NewReader(task), map[string]string{
		"Content-Type": "application/octet-stream", "Content-Disposition": "attachment; filename=" + name, "X-File-Role": "original", "X-File-SHA256": textHash(task), "X-File-Size": strconv.Itoa(len(task)),
	}, 201)
	var payload, summary map[string]any
	if err := json.Unmarshal(original.Payload, &payload); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(original.Summary, &summary); err != nil {
		t.Fatal(err)
	}
	input := map[string]any{"state": "VERIFIED", "files": []any{map[string]any{"file_id": file["file_id"], "operation_id": operation, "sha256": textHash(task), "size": len(task), "name": name}}}
	payload["archive"] = map[string]any{"inputs": input}
	summary["state"] = "PREPARED"
	summary["file_archive"] = map[string]any{"state": "PENDING", "inputs": input, "output": map[string]any{"state": "NOT_STAGED", "files": []any{}}}
	f.send(t, "PUT", f.workspacePath()+"/"+task, "", f.workspace, replaceWorkspaceRequest{ExpectedRevision: 1, Payload: mustJSON(payload), Summary: mustJSON(summary)}, 200)
}

func (f p4RegisteredFixture) reserveRituals(t *testing.T, task string, envelope map[string]any) {
	t.Helper()
	var row serviceTaskWorkspace
	if err := f.a.DB.Take(&row, "task_id = ?", task).Error; err != nil {
		t.Fatal(err)
	}
	var payload, summary map[string]any
	if json.Unmarshal([]byte(row.Payload), &payload) != nil || json.Unmarshal([]byte(row.Summary), &summary) != nil {
		t.Fatal("fixture workspace missing")
	}
	raw := payload["task"].(map[string]any)
	raw["pdf_confirmation_sha256"] = textHash("synthetic confirmation")
	raw["dispatch_issued_at"], summary["dispatch_issued_at"] = envelope["issued_at"], envelope["issued_at"]
	f.send(t, "PUT", f.workspacePath()+"/"+task, "", f.workspace, replaceWorkspaceRequest{ExpectedRevision: row.Revision, Payload: mustJSON(payload), Summary: mustJSON(summary)}, 200)
}

func (f p4RegisteredFixture) envelope(task string) map[string]any {
	body := armBody(f.brand, task)
	for key, value := range map[string]any{"source_application": "ops-p4-review", "task_id": task, "application_id": f.app, "task_type": "review", "execution_target": "EMPLOYEE_AGENT", "payload_ref": task, "idempotency_key": task, "target_account_ref": digest([]string{f.brand, f.shop}), "required_runtime_capabilities": []string{"review"}, "required_agent_version": "1.0.0"} {
		body[key] = value
	}
	delete(body, "required_worker_version")
	return body
}

func TestRegisteredP4OriginalBeforeCaptureCanClaimExactTask(t *testing.T) {
	tools := []string{"bape", "rapido", "columbia"}
	if basePlatformDelivery {
		tools = append(tools, "rituals")
	}
	for _, tool := range tools {
		t.Run(tool, func(t *testing.T) {
			f := newP4RegisteredFixture(t, tool)
			task := "synthetic-original-before-capture"
			if tool == "rituals" {
				task = newID()
			}
			f.send(t, "POST", f.workspacePath(), "", f.workspace, f.source(task), 201)
			f.prepareOriginal(t, task)
			envelope := f.envelope(task)
			if tool == "rituals" {
				f.reserveRituals(t, task, envelope)
			}
			eid := f.send(t, "POST", "/automation/my-review-executions", f.login, "", envelope, 202)["execution_id"].(string)
			token, resource, assignment := f.claimReview(t, task, eid)
			var ex Execution
			if err := f.a.DB.Take(&ex, "id = ?", eid).Error; err != nil {
				t.Fatal(err)
			}
			lease := map[string]any{"resource_id": resource, "resource_generation": 1, "lease_id": assignment["lease_id"], "fencing_token": assignment["fencing_token"], "expected_revision": ex.Revision, "idempotency_key": newID()}
			bad := copyMap(lease)
			bad["lease_id"] = "wrong-lease"
			f.send(t, "POST", "/automation/executions/"+eid+"/lease-renewals", "", token, bad, 409)
			f.send(t, "POST", "/automation/executions/"+eid+"/lease-renewals", "", token, lease, 200)
			// The authoritative draft still has UNKNOWN and no result hash: authorization
			// must not wait for the calculation it is granting access to start.
			var stored serviceTaskWorkspace
			if err := f.a.DB.Take(&stored, "task_id = ?", task).Error; err != nil {
				t.Fatal(err)
			}
			var facts reviewCollectionPublic
			if err := json.Unmarshal([]byte(stored.Summary), &facts); err != nil {
				t.Fatal(err)
			}
			if facts.ReviewResult == nil || facts.ReviewResult.Complete || facts.ReviewResult.Outcome != "UNKNOWN" || facts.ReviewResult.ResultSHA256 != "" {
				t.Fatal("test unexpectedly used a completed business result")
			}
			f.finishWithServiceReceipt(t, task, eid, resource, token, assignment)
		})
	}
}

func (f p4RegisteredFixture) claimReview(t *testing.T, task, eid string) (string, string, map[string]any) {
	t.Helper()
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
	return token, resource, assignment
}

func (f p4RegisteredFixture) finishWithServiceReceipt(t *testing.T, task, eid, resource, token string, assignment map[string]any, beforeReceipt ...func(map[string]any, string)) map[string]any {
	t.Helper()
	scope := SharedTaskScope{ModuleID: "P4", BrandID: f.brand, ApplicationID: f.app, TaskID: task}
	serviceToken := f.send(t, "POST", "/service-credentials", "", f.workload, scope, 200)["access_token"].(string)
	name := "synthetic-result.zip"
	if f.tool == "rapido" {
		name = "rapido-review.json"
	} else if f.tool == "rituals" {
		name = "price-review.json"
	}
	output := archiveTestRequest(t, f.a, "PUT", "/service-file-uploads/result-"+task, serviceToken, strings.NewReader("out"), map[string]string{
		"Content-Type": "application/octet-stream", "Content-Disposition": "attachment; filename=" + name, "X-File-Role": "result", "X-File-SHA256": textHash("out"), "X-File-Size": "3",
	}, 201)
	event := copyMap(assignment)
	event["message_type"] = "EXECUTION_REPORT"
	event["progress"] = 100
	event["error_code"] = nil
	event["result_ref"] = nil
	path := "/automation/executions/" + eid + "/events"
	for i, state := range []string{"RUNNING", "UPLOAD_PENDING", "VALIDATING"} {
		event["status"], event["event_revision"], event["event_id"] = state, i+1, newID()
		f.send(t, "POST", path, "", token, event, 200)
	}
	// This is the existing Core proof consumer. Only the synthetic Functions
	// task credential may certify an actual result file; no local signer is made.
	proof := map[string]any{"brand_id": f.brand, "application_id": f.app, "execution_id": eid, "resource_id": resource, "resource_generation": 1,
		"lease_id": assignment["lease_id"], "fencing_token": assignment["fencing_token"], "result_id": task, "result_sha256": textHash("synthetic-business-result"),
		"output_file_id": output["file_id"], "output_sha256": output["sha256"], "proof_sha256": textHash("synthetic-functions-verified-stop")}
	f.send(t, "POST", "/service-review-closures/"+task, "", token, proof, 401)
	wrong := copyMap(proof)
	wrong["output_sha256"] = textHash("other-output")
	f.send(t, "POST", "/service-review-closures/"+task, "", serviceToken, wrong, 409)
	for _, prepare := range beforeReceipt {
		prepare(proof, serviceToken)
	}
	ack := f.send(t, "POST", "/service-review-closures/"+task, "", serviceToken, proof, 200)
	if ack["task_id"] != task || ack["execution_id"] != eid || ack["proof_sha256"] != proof["proof_sha256"] {
		t.Fatal("closure acknowledgement changed binding")
	}
	event["status"], event["event_revision"], event["event_id"], event["result_ref"] = "EXECUTION_COMPLETED", 4, newID(), task
	closed := f.send(t, "POST", path, "", token, event, 200)
	if closed["closure_state"] != "RECEIVED" || closed["lease_current"] != false {
		t.Fatal("verified service receipt did not close original execution")
	}
	return output
}

func TestRegisteredP4AdmissionRejectsUntrustedOrMismatchedDraft(t *testing.T) {
	if !basePlatformDelivery {
		t.Skip("base admission boundary; ordinary workspace tests retain non-base behavior")
	}
	for _, change := range []string{"owner", "task", "shop", "standard", "producer", "af-contract", "no-pilot", "no-closure", "no-workspace", "client-token", "existing-historical-binding"} {
		t.Run(change, func(t *testing.T) {
			f := newP4RegisteredFixture(t, "rapido")
			in := f.source("synthetic-negative")
			var p, s map[string]any
			if err := json.Unmarshal(in.Payload, &p); err != nil {
				t.Fatal(err)
			}
			if err := json.Unmarshal(in.Summary, &s); err != nil {
				t.Fatal(err)
			}
			switch change {
			case "owner":
				s["employee_id"] = "admin"
			case "task":
				s["identity"].(map[string]any)["task_id"] = "other"
			case "shop":
				p["task"].(map[string]any)["shop_id"] = "other"
			case "standard":
				s["standard_sha256"] = textHash("other")
			case "producer":
				s["review_result"].(map[string]any)["producer"] = "CLIENT"
			case "af-contract":
				p["task"].(map[string]any)["execution_contract"] = releasedReviewContract
			case "no-pilot":
				f.a.Config.SharedWorkload.ReviewPilots = nil
			case "no-closure":
				f.a.Config.PortableReviewClosureScopes = nil
			case "no-workspace":
				f.a.taskWorkspaceGrants = nil
			case "existing-historical-binding":
				binding := serviceTaskBinding{ID: bindingID(f.a.Config.SharedWorkload.ServiceID, in.TaskID), ServiceID: f.a.Config.SharedWorkload.ServiceID,
					SharedTaskScope: SharedTaskScope{ModuleID: "P4", BrandID: f.brand, ApplicationID: f.app, TaskID: in.TaskID}, EmployeeID: "user", Revision: 1}
				if err := f.a.DB.Create(&binding).Error; err != nil {
					t.Fatal(err)
				}
			}
			in.Payload, in.Summary = mustJSON(p), mustJSON(s)
			if change == "client-token" {
				f.send(t, "POST", f.workspacePath(), f.login, "", in, 401)
			} else {
				f.send(t, "POST", f.workspacePath(), "", f.workspace, in, 503)
			}
			var count int64
			if err := f.a.DB.Model(&serviceTaskWorkspace{}).Count(&count).Error; err != nil || count != 0 {
				t.Fatal("rejected candidate persisted")
			}
		})
	}
}
