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
	return newP4RegisteredFixtureAt(t, tool, "")
}

func newP4RegisteredFixtureAt(t *testing.T, tool, shop string) p4RegisteredFixture {
	t.Helper()
	scopes := map[string][3]string{
		"document": {"66666666666666666666666666666666", "document-price-audit", "sit-document-review"},
		"export":   {"33333333333333333333333333333333", "p4-export-price-verification", "22"},
		"coupon":   {"44444444444444444444444444444444", "p4-coupon-review", "sit-coupon-review"},
		"workbook": {"55555555555555555555555555555555", "p4-workbook-review", "sit-workbook-review"},
	}
	s := scopes[tool]
	if shop != "" {
		s[2] = shop
	}
	seed := testApp(t)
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
	for _, migrate := range []func() error{func() error { return MigrateTaskBindings(seed.DB) }, func() error { return MigrateTaskWorkspaces(seed.DB) }, func() error { return MigrateReviewSessions(seed.DB) }} {
		if err := migrate(); err != nil {
			t.Fatal(err)
		}
	}
	workload, workspace, login := portableTestProof(t), portableTestProof(t), portableTestProof(t)
	cfg := seed.Config
	cfg.EnableLocal = false
	cfg.PublicOrigin = "https://functions.synthetic.invalid"
	cfg.SharedNASRoot = t.TempDir()
	cfg.PortableReviewSessions = true
	scope := ReviewPilotScope{BrandID: s[0], ApplicationID: s[1]}
	cfg.PortableReviewClosureScopes = []ReviewPilotScope{scope}
	cfg.SharedWorkload = &SharedWorkloadConfig{ServiceID: "p4-registered-fixture", VerifierRef: "service-ref", SigningKeyRef: "sign-ref", ReviewPilots: []ReviewPilotScope{scope}, WorkspaceScopes: []TaskWorkspaceScope{{ModuleID: "P4", BrandID: s[0], ApplicationID: s[1], VerifierRef: "workspace-ref"}}}
	operations := map[string][]string{"export": {"price_review"}, "coupon": {"price", "coupon"}, "document": {"price"}, "workbook": {"direct"}}
	cfg.SharedWorkload.ReviewRegistrations = []ReviewPilotRegistration{{ReviewPilotScope: scope, ShopID: s[2], Tool: tool, Operations: operations[tool]}}
	vault := &MemoryVault{Values: map[string]string{"service-ref": textHash(workload), "workspace-ref": textHash(workspace), "sign-ref": base64.StdEncoding.EncodeToString([]byte(strings.Repeat("S", 32)))}}
	a, err := NewApp(cfg, seed.DB, vault, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := a.DB.Create(&LoginSession{SessionHash: textHash(login), CSRFHash: textHash("synthetic-csrf"), EmployeeID: "user", Active: true, ExpiresAt: now().Add(time.Hour)}).Error; err != nil {
		t.Fatal(err)
	}
	return p4RegisteredFixture{a, tool, s[0], s[1], s[2], workload, workspace, login}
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
	op := map[string]string{"export": "price_review", "coupon": "price", "workbook": "direct", "document": "price"}[f.tool]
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
	for _, tool := range []string{"export", "coupon", "workbook"} {
		t.Run(tool, func(t *testing.T) {
			f := newP4RegisteredFixture(t, tool)
			f.send(t, "POST", f.workspacePath(), "", f.workspace, f.source("synthetic-task"), 201)
		})
	}
}

func TestRegisteredP4UnapprovedProofWaitsWithoutWrites(t *testing.T) {
	for _, tool := range []string{"export", "coupon", "workbook"} {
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
	name := map[string]string{"export": "synthetic.xlsx", "coupon": "coupon-standard.json", "workbook": "workbook-standard.json", "document": "confirmed-standard.json"}[f.tool]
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

func (f p4RegisteredFixture) reserveDocument(t *testing.T, task string, envelope map[string]any) {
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
	tools := []string{"export", "coupon", "workbook"}
	if basePlatformDelivery {
		tools = append(tools, "document")
	}
	for _, tool := range tools {
		t.Run(tool, func(t *testing.T) {
			f := newP4RegisteredFixture(t, tool)
			task := "synthetic-original-before-capture"
			if tool == "document" {
				task = newID()
			}
			f.send(t, "POST", f.workspacePath(), "", f.workspace, f.source(task), 201)
			f.prepareOriginal(t, task)
			envelope := f.envelope(task)
			if tool == "document" {
				f.reserveDocument(t, task, envelope)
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
	if f.tool == "coupon" {
		name = "coupon-review.json"
	} else if f.tool == "document" {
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
	for _, change := range []string{"owner", "task", "shop", "standard", "producer", "primary-contract", "no-pilot", "no-closure", "no-workspace", "client-token", "existing-historical-binding"} {
		t.Run(change, func(t *testing.T) {
			f := newP4RegisteredFixture(t, "coupon")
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
			case "primary-contract":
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

func TestRegisteredP4TrustedShopIsolation(t *testing.T) {
	first := newP4RegisteredFixtureAt(t, "coupon", "fixture-east")
	second := newP4RegisteredFixtureAt(t, "coupon", "fixture-west")
	for _, pair := range [][2]p4RegisteredFixture{{first, second}, {second, first}} {
		f, other := pair[0], pair[1]
		const task = "same-task"
		f.send(t, "POST", f.workspacePath(), "", other.workspace, f.source(task), 401)
		f.send(t, "POST", f.workspacePath(), "", f.workload, f.source(task), 401)
		// The entire request, including both identities, agrees on the wrong shop.
		f.send(t, "POST", f.workspacePath(), "", f.workspace, other.source(task), 503)
		for field, value := range map[string]string{"tool": "other", "operation": "unregistered", "shop_id": ""} {
			in := f.source(task)
			var payload, summary map[string]any
			if json.Unmarshal(in.Payload, &payload) != nil || json.Unmarshal(in.Summary, &summary) != nil {
				t.Fatal("invalid fixture")
			}
			payload["task"].(map[string]any)[field] = value
			summary["identity"].(map[string]any)[field] = value
			summary[field] = value
			in.Payload, in.Summary = mustJSON(payload), mustJSON(summary)
			f.send(t, "POST", f.workspacePath(), "", f.workspace, in, 503)
		}
		ambiguous := f.source(task)
		ambiguous.Payload = bytes.Replace(ambiguous.Payload, []byte(`"shop_id":`), []byte(`"shop_id":"other","shop_id":`), 1)
		f.send(t, "POST", f.workspacePath(), "", f.workspace, ambiguous, 503)
		var count int64
		if err := f.a.DB.Model(&serviceTaskWorkspace{}).Count(&count).Error; err != nil || count != 0 {
			t.Fatal("invalid registration wrote a workspace", err)
		}
		f.send(t, "POST", f.workspacePath(), "", f.workspace, f.source(task), 201)
		f.prepareOriginal(t, task)
		wrong := other.envelope(task)
		status := 403
		if basePlatformDelivery {
			status = 503
		}
		f.send(t, "POST", "/automation/my-review-executions", f.login, "", wrong, status)
		if err := f.a.DB.Model(&Execution{}).Count(&count).Error; err != nil || count != 0 {
			t.Fatal("cross-shop execution was persisted", err)
		}
		f.send(t, "POST", "/automation/my-review-executions", f.login, "", f.envelope(task), 202)
	}
}

func TestRegisteredP4TrustedRegistrationRequired(t *testing.T) {
	f := newP4RegisteredFixture(t, "coupon")
	in := f.source("existing")
	f.send(t, "POST", f.workspacePath(), "", f.workspace, in, 201)
	cfg, workload := f.a.Config, *f.a.Config.SharedWorkload
	cfg.SharedWorkload = &workload
	workload.ReviewRegistrations = nil
	reopened, err := NewApp(cfg, f.a.DB, f.a.Vault, f.a.Identity)
	if err != nil {
		t.Fatal(err)
	}
	f.a = reopened
	if f.a.registeredPilot(f.brand, f.app) != nil || f.a.reviewScopeEnabled(f.brand, f.app) {
		t.Fatal("prior workspace, credential or pilot reopened a missing registration")
	}
	f.send(t, "POST", f.workspacePath(), "", f.workspace, f.source("other"), 503)
	f.send(t, "PUT", f.workspacePath()+"/existing", "", f.workspace, replaceWorkspaceRequest{ExpectedRevision: 1, Payload: in.Payload, Summary: in.Summary}, 503)
	var rows []serviceTaskWorkspace
	if err := f.a.DB.Find(&rows).Error; err != nil || len(rows) != 1 || rows[0].TaskID != "existing" || rows[0].Revision != 1 {
		t.Fatal("denial changed original", err)
	}
}

func TestRegisteredP4TrustedRegistrationValidation(t *testing.T) {
	f := newP4RegisteredFixture(t, "coupon")
	for _, change := range []string{"brand", "application", "closure", "duplicate", "shop", "tool", "operation", "duplicate-operation", "missing-workspace", "reused-verifier"} {
		t.Run(change, func(t *testing.T) {
			cfg, workload := f.a.Config, *f.a.Config.SharedWorkload
			cfg.SharedWorkload = &workload
			entry := workload.ReviewRegistrations[0]
			switch change {
			case "brand":
				entry.BrandID = "another-brand"
			case "application":
				entry.ApplicationID = "another-app"
			case "closure":
				cfg.PortableReviewClosureScopes = nil
			case "duplicate":
				entry.ShopID = "another-shop"
			case "shop":
				entry.ShopID = ""
			case "tool":
				entry.Tool = "*"
			case "operation":
				entry.Operations = nil
			case "duplicate-operation":
				entry.Operations = []string{"price", "price"}
			case "missing-workspace":
				workload.WorkspaceScopes = nil
			case "reused-verifier":
				scope := workload.WorkspaceScopes[0]
				scope.VerifierRef = workload.VerifierRef
				workload.WorkspaceScopes = []TaskWorkspaceScope{scope}
			}
			workload.ReviewRegistrations = []ReviewPilotRegistration{entry}
			if change == "duplicate" {
				workload.ReviewRegistrations = append(workload.ReviewRegistrations, f.a.Config.SharedWorkload.ReviewRegistrations[0])
			}
			if cfg.validateSharedWorkload() == nil {
				t.Fatal("invalid registration accepted")
			}
		})
	}
	bad := &MemoryVault{Values: map[string]string{"service-ref": textHash(f.workload), "workspace-ref": textHash(f.workload), "sign-ref": base64.StdEncoding.EncodeToString([]byte(strings.Repeat("S", 32)))}}
	if _, err := NewApp(f.a.Config, f.a.DB, bad, f.a.Identity); err == nil || err.Error() != "TASK_WORKSPACE_VERIFIER_UNAVAILABLE" {
		t.Fatal("shared credential reused", err)
	}
}

func TestRegisteredP4TrustedSnapshotAndHADigest(t *testing.T) {
	f := newP4RegisteredFixture(t, "coupon")
	cfg, workload := f.a.Config, *f.a.Config.SharedWorkload
	cfg.SharedWorkload = &workload
	workload.ReviewRegistrations = []ReviewPilotRegistration{{ReviewPilotScope: ReviewPilotScope{f.brand, f.app}, ShopID: "other-shop", Tool: f.tool, Operations: []string{"price"}}}
	reopened, err := NewApp(cfg, f.a.DB, f.a.Vault, f.a.Identity)
	if err != nil {
		t.Fatal(err)
	}
	peer, err := NewApp(cfg, f.a.DB, f.a.Vault, f.a.Identity)
	if err != nil {
		t.Fatal(err)
	}
	before := haConfigDigest(cfg, HAContract{}, nil, nil)
	if before != haConfigDigest(reopened.Config, HAContract{}, nil, nil) || before != haConfigDigest(peer.Config, HAContract{}, nil, nil) {
		t.Fatal("identical profiles must retain the same HA digest")
	}
	peer.Config.SharedWorkload.ReviewRegistrations = nil
	if peer.registeredPilot(f.brand, f.app) != nil || !reopened.registeredPilot(f.brand, f.app).matches("other-shop", f.tool, "price") {
		t.Fatal("registration withdrawal did not stay local to the instance")
	}
	workload.ReviewRegistrations[0].ShopID = "forged"
	after := haConfigDigest(cfg, HAContract{}, nil, nil)
	workload.ReviewRegistrations[0].Operations[0] = "forged"
	if before == after || after == haConfigDigest(cfg, HAContract{}, nil, nil) {
		t.Fatal("registration was omitted from HA contract")
	}
	if haConfigDigest(reopened.Config, HAContract{}, nil, nil) != before {
		t.Fatal("caller mutation changed running HA contract")
	}
	if entry := reopened.registeredPilot(f.brand, f.app); !entry.matches("other-shop", f.tool, "price") || entry.matches("forged", f.tool, "forged") {
		t.Fatal("caller mutation changed an installed grant")
	}
}

func TestRegisteredP4TrustedReenrollmentRejectsPriorShop(t *testing.T) {
	f := newP4RegisteredFixtureAt(t, "coupon", "fixture-old")
	const task = "legacy-task"
	in := f.source(task)
	f.send(t, "POST", f.workspacePath(), "", f.workspace, in, 201)
	f.prepareOriginal(t, task)
	cfg, workload := f.a.Config, *f.a.Config.SharedWorkload
	cfg.SharedWorkload = &workload
	entry := workload.ReviewRegistrations[0]
	entry.ShopID = "fixture-new"
	workload.ReviewRegistrations = []ReviewPilotRegistration{entry}
	app, err := NewApp(cfg, f.a.DB, f.a.Vault, f.a.Identity)
	if err != nil {
		t.Fatal(err)
	}
	f.a = app
	status := 403
	if basePlatformDelivery {
		status = 503
	}
	scope := SharedTaskScope{ModuleID: "P4", BrandID: f.brand, ApplicationID: f.app, TaskID: task}
	f.send(t, "POST", "/service-credentials", "", f.workload, scope, status)
	f.send(t, "PUT", "/service-task-bindings/"+task, f.login, "", map[string]any{"module_id": "P4", "brand_id": f.brand, "application_id": f.app}, status)
	f.send(t, "POST", "/automation/my-review-executions", f.login, "", f.envelope(task), status)
	f.shop = entry.ShopID
	f.send(t, "POST", "/automation/my-review-executions", f.login, "", f.envelope(task), status)
	f.send(t, "POST", f.workspacePath(), "", f.workspace, f.source(task), 503)
}

func TestRegisteredP4TrustedWorkspaceAloneIsNotDeviceEnrollment(t *testing.T) {
	f := newP4RegisteredFixture(t, "workbook")
	cfg, workload := f.a.Config, *f.a.Config.SharedWorkload
	cfg.SharedWorkload = &workload
	cfg.PortableReviewSessions = false
	cfg.PortableReviewClosureScopes = nil
	workload.ReviewRegistrations = nil
	workload.ReviewPilots = nil
	app, err := NewApp(cfg, f.a.DB, f.a.Vault, f.a.Identity)
	if err != nil {
		t.Fatal(err)
	}
	if !workload.WorkspaceEnabled() || app.reviewScopeEnabled(f.brand, f.app) ||
		app.registeredPilot(f.brand, f.app) != nil || app.registeredPilotScope(f.brand, f.app) || app.hasRegisteredPilotScope() {
		t.Fatal("workspace alone enrolled a device")
	}
	scope := workload.WorkspaceScopes[0]
	scope.ApplicationID = "p4-other-review"
	workload.WorkspaceScopes = []TaskWorkspaceScope{scope}
	if cfg.validateSharedWorkload() == nil {
		t.Fatal("unregistered app received a workspace")
	}
}

func TestRegisteredP4TrustedRevocationNeverFallsBack(t *testing.T) {
	f := newP4RegisteredFixture(t, "coupon")
	for _, change := range []string{"withdraw", "shop", "operation", "service", "verifier", "workspace", "workspace-ref", "signing", "pilot", "closure", "grant"} {
		t.Run(change, func(t *testing.T) {
			copy := f
			instance, err := NewApp(f.a.Config, f.a.DB, f.a.Vault, f.a.Identity)
			if err != nil {
				t.Fatal(err)
			}
			copy.a = instance
			w := instance.Config.SharedWorkload
			switch change {
			case "withdraw":
				w.ReviewRegistrations = nil
			case "shop":
				w.ReviewRegistrations[0].ShopID = "forged"
			case "operation":
				w.ReviewRegistrations[0].Operations[0] = "forged"
			case "service":
				w.ServiceID = "other"
			case "verifier":
				w.VerifierRef = "other"
			case "workspace":
				w.WorkspaceScopes = nil
			case "workspace-ref":
				w.WorkspaceScopes[0].VerifierRef = "other"
			case "signing":
				w.SigningKeyRef = "other"
			case "pilot":
				w.ReviewPilots = nil
			case "closure":
				instance.Config.PortableReviewClosureScopes = nil
			case "grant":
				instance.taskWorkspaceGrants = nil
			}
			if instance.registeredPilot(f.brand, f.app) != nil || instance.reviewScopeEnabled(f.brand, f.app) {
				t.Fatal("revoked scope remained active")
			}
			copy.send(t, "POST", f.workspacePath(), "", f.workspace, f.source("denied-task"), 503)
			if !f.a.reviewScopeEnabled(f.brand, f.app) {
				t.Fatal("another instance lost its grant")
			}
		})
	}
}

func TestRegisteredP4WorkspaceReadsStayWithRegisteredShop(t *testing.T) {
	f := newP4RegisteredFixtureAt(t, "coupon", "fixture-original")
	const task = "original-job"
	path := f.workspacePath()
	query := path + "?employee_id=user"
	f.send(t, "POST", path, "", f.workspace, f.source(task), 201)
	f.prepareOriginal(t, task)
	f.send(t, "GET", path+"/"+task, "", f.workspace, nil, 200)
	if got := f.send(t, "GET", query, "", f.workspace, nil, 200)["items"].([]any); len(got) != 1 {
		t.Fatal("original shop could not read its draft")
	}
	for _, change := range []string{"absent", "disabled", "reassigned"} {
		cfg := f.a.Config.withReviewSnapshot()
		listStatus := 403
		if change == "disabled" {
			cfg.PortableReviewSessions = false
			cfg.PortableReviewClosureScopes = nil
			cfg.SharedWorkload.ReviewRegistrations = nil
		} else if change == "absent" {
			cfg.SharedWorkload.ReviewRegistrations = nil
		} else {
			cfg.SharedWorkload.ReviewRegistrations[0].ShopID = "fixture-next"
			listStatus = 200
		}
		reopened, err := NewApp(cfg, f.a.DB, f.a.Vault, f.a.Identity)
		if err != nil {
			t.Fatal(err)
		}
		other := f
		other.a = reopened
		t.Run(change+"-detail", func(t *testing.T) {
			other.send(t, "GET", path+"/"+task, "", f.workspace, nil, 403)
		})
		t.Run(change+"-list", func(t *testing.T) {
			for _, suffix := range []string{"", "&idempotency_key=" + task} {
				answer := other.send(t, "GET", query+suffix, "", f.workspace, nil, listStatus)
				if listStatus == 200 && len(answer["items"].([]any)) != 0 {
					t.Fatal("another shop can read the previous summary")
				}
			}
		})
		if change == "reassigned" {
			other.shop = "fixture-next"
			t.Run("prior-key", func(t *testing.T) {
				in := other.source("another-job")
				in.IdempotencyKey, in.RequestSHA256 = task, textHash(task)
				other.send(t, "POST", path, "", f.workspace, in, 403)
			})
			other.send(t, "POST", path, "", f.workspace, other.source("next-job"), 201)
			got := other.send(t, "GET", query, "", f.workspace, nil, 200)["items"].([]any)
			if len(got) != 1 || got[0].(map[string]any)["task_id"] != "next-job" {
				t.Errorf("list not isolated across reassignment")
			}
		}
	}
	f.send(t, "GET", path+"/"+task, "", f.workspace, nil, 200)
}

func TestRegisteredP4RepeatDispatchChecksCurrentShop(t *testing.T) {
	f := newP4RegisteredFixtureAt(t, "coupon", "fixture-first")
	const task = "repeat-job"
	const route = "/automation/my-review-executions"
	f.send(t, "POST", f.workspacePath(), "", f.workspace, f.source(task), 201)
	f.prepareOriginal(t, task)
	in := f.envelope(task)
	want := f.send(t, "POST", route, f.login, "", in, 202)["execution_id"]
	if want == nil || f.send(t, "POST", route, f.login, "", in, 202)["execution_id"] != want {
		t.Fatal("same-shop replay did not return the original execution")
	}
	scope := SharedTaskScope{ModuleID: "P4", BrandID: f.brand, ApplicationID: f.app, TaskID: task}
	for _, change := range []string{"reassigned", "disabled", "removed"} {
		cfg := f.a.Config.withReviewSnapshot()
		status := 403
		if basePlatformDelivery {
			status = 503
		}
		if change == "reassigned" {
			cfg.SharedWorkload.ReviewRegistrations[0].ShopID = "fixture-second"
		} else {
			cfg.SharedWorkload.ReviewRegistrations = nil
			cfg.PortableReviewSessions = false
			cfg.PortableReviewClosureScopes = nil
			if change == "removed" {
				cfg.SharedWorkload.WorkspaceScopes = nil
			}
		}
		other := f
		app, err := NewApp(cfg, f.a.DB, f.a.Vault, f.a.Identity)
		if err != nil {
			t.Fatal(err)
		}
		other.a = app
		t.Run(change+"-new-intent", func(t *testing.T) {
			input := map[string]any{"module_id": "P4", "brand_id": f.brand, "application_id": f.app, "task_id": "fresh-task", "employee_id": "user"}
			other.send(t, "POST", "/service-task-intents", "", f.workload, input, status)
		})
		t.Run(change+"-dispatch", func(t *testing.T) {
			other.send(t, "POST", route, f.login, "", in, status)
		})
		t.Run(change+"-credential", func(t *testing.T) {
			other.send(t, "POST", "/service-credentials", "", f.workload, scope, status)
		})
	}
	var ids []string
	if err := f.a.DB.Model(&Execution{}).Where("brand_id = ?", f.brand).Pluck("id", &ids).Error; err != nil || len(ids) != 1 || ids[0] != want {
		t.Fatal("replay changed the original execution")
	}
}

func TestRegisteredP4FilteredWorkspacePageStillAdvances(t *testing.T) {
	f := newP4RegisteredFixtureAt(t, "coupon", "fixture-kept")
	path := f.workspacePath()
	query := path + "?employee_id=user"
	f.send(t, "POST", path, "", f.workspace, f.source("visible"), 201)
	cfg := f.a.Config.withReviewSnapshot()
	cfg.SharedWorkload.ReviewRegistrations[0].ShopID = "fixture-other"
	other := f
	other.shop = "fixture-other"
	app, err := NewApp(cfg, f.a.DB, f.a.Vault, f.a.Identity)
	if err != nil {
		t.Fatal(err)
	}
	other.a = app
	for i := 0; i < workspacePageSize; i++ {
		other.send(t, "POST", path, "", f.workspace, other.source("other-"+strconv.Itoa(i)), 201)
	}
	page := f.send(t, "GET", query, "", f.workspace, nil, 200)
	cursor, ok := page["next_cursor"].(string)
	if !ok || cursor == "" || len(page["items"].([]any)) != 0 {
		t.Fatal("filtered page exposed a row or lost its cursor")
	}
	page = f.send(t, "GET", query+"&cursor="+cursor, "", f.workspace, nil, 200)
	rows := page["items"].([]any)
	if len(rows) != 1 || rows[0].(map[string]any)["task_id"] != "visible" || page["next_cursor"] != nil {
		t.Fatal("incorrect next page")
	}
	// The summary alone still matches. An old or damaged payload must not pass.
	if err := f.a.DB.Model(&serviceTaskWorkspace{}).Where("task_id = ?", "visible").Update("payload", string(other.source("visible").Payload)).Error; err != nil {
		t.Fatal(err)
	}
	f.send(t, "GET", path+"/visible", "", f.workspace, nil, 403)
	if page := f.send(t, "GET", query+"&idempotency_key=visible", "", f.workspace, nil, 200); len(page["items"].([]any)) != 0 {
		t.Fatal("mixed-shop workspace was listed")
	}
}

func TestRegisteredP4ShopKeySpelling(t *testing.T) {
	f := newP4RegisteredFixtureAt(t, "coupon", "new-shop")
	for _, field := range []string{"payload", "summary", "identity", "task", "duplicate"} {
		t.Run(field, func(t *testing.T) {
			in := f.source("job-" + field)
			const target = "\"shop_id\":\"new-shop\""
			const ambiguous = "\"shop_id\":\"old-shop\",\"SHOP_ID\":\"new-shop\""
			switch field {
			case "payload":
				in.Payload = []byte(strings.Replace(string(in.Payload), target, ambiguous, 1))
			case "summary":
				in.Summary = []byte(strings.ReplaceAll(string(in.Summary), target, ambiguous))
			case "identity":
				in.Summary = []byte(strings.Replace(string(in.Summary), target, ambiguous, 1))
			case "task":
				in.Payload = []byte(strings.Replace(string(in.Payload), "\"task\":", "\"TASK\":", 1))
			case "duplicate":
				in.Payload = []byte(strings.Replace(string(in.Payload), target, "\"shop_id\":\"old-shop\","+target, 1))
			}
			f.send(t, "POST", f.workspacePath(), "", f.workspace, in, 503)
		})
	}
}
func TestRegisteredP4GrantStaysWithApprovedShop(t *testing.T) {
	const approve = "/automation/my-review-session-grants"
	const redeem = "/automation/review-session-grants/redeem"
	for _, stage := range []string{"approve", "redeem", "resource"} {
		t.Run(stage, func(t *testing.T) {
			f := newP4RegisteredFixtureAt(t, "coupon", "initial-shop")
			task := "grant-task"
			f.send(t, "POST", f.workspacePath(), "", f.workspace, f.source(task), 201)
			f.prepareOriginal(t, task)
			f.send(t, "POST", "/automation/my-review-executions", f.login, "", f.envelope(task), 202)
			cfg := f.a.Config.withReviewSnapshot()
			cfg.SharedWorkload.ReviewRegistrations[0].ShopID = "next-shop"
			other := f
			app, err := NewApp(cfg, f.a.DB, f.a.Vault, f.a.Identity)
			if err != nil {
				t.Fatal(err)
			}
			other.a = app
			proof := portableTestProof(t)
			in := map[string]any{"brand_id": f.brand, "application_id": f.app, "task_id": task, "code_challenge": reviewProofDigest(proof)}
			blocked := 404
			if basePlatformDelivery {
				blocked = 503
			}
			if stage == "approve" {
				other.send(t, "POST", approve, f.login, "", in, blocked)
				return
			}
			f.send(t, "POST", approve, f.login, "", in, 200)
			code := map[string]any{"code_verifier": proof}
			if stage == "redeem" {
				other.send(t, "POST", redeem, "", "", code, blocked)
			}
			grant := f.send(t, "POST", redeem, "", "", code, 200)
			path := "/automation/resources/" + grant["resource_id"].(string)
			token := grant["device_bearer"].(string)
			f.send(t, "GET", path, "", token, nil, 200)
			other.send(t, "GET", path, "", token, nil, 404)
		})
	}
}

func TestRegisteredP4ClosuresCannotCreateNewTasks(t *testing.T) {
	for _, tool := range []string{"export", "coupon", "workbook"} {
		t.Run(tool, func(t *testing.T) {
			f := newP4RegisteredFixture(t, tool)
			cfg := f.a.Config.withReviewSnapshot()
			cfg.SharedWorkload.ReviewRegistrations = nil
			cfg.SharedWorkload.WorkspaceScopes = nil
			app, err := NewApp(cfg, f.a.DB, f.a.Vault, f.a.Identity)
			if err != nil {
				t.Fatal(err)
			}
			f.a = app
			blocked := 403
			if basePlatformDelivery {
				blocked = 503
			}
			const task = "never-enrolled"
			intent := map[string]any{"brand_id": f.brand, "module_id": "P4", "application_id": f.app, "task_id": task, "employee_id": "user"}
			f.send(t, "POST", "/service-task-intents", "", f.workload, intent, blocked)
			f.send(t, "POST", "/automation/my-review-executions", f.login, "", f.envelope(task), blocked)
			for _, model := range []any{&serviceTaskBinding{}, &Execution{}} {
				var count int64
				if err := f.a.DB.Model(model).Count(&count).Error; err != nil || count != 0 {
					t.Fatal("closure enrolled a task", err)
				}
			}
		})
	}
}
