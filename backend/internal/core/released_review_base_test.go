//go:build baseplatform

package core

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

type releasedReviewFixture struct {
	a                          *App
	workload, workspace, login string
	brand                      string
}

func newReleasedReviewFixture(t *testing.T, brand string) releasedReviewFixture {
	t.Helper()
	seed := reviewCollectionFixture(t)
	var app Application
	if err := seed.DB.Take(&app, "id = ?", "p4-paired-review").Error; err != nil {
		t.Fatal(err)
	}
	app.Actions = []string{"view", "execute", "file.upload", "file.download", "file.info"}
	if err := seed.DB.Save(&app).Error; err != nil {
		t.Fatal(err)
	}
	var grants []Grant
	if err := seed.DB.Find(&grants).Error; err != nil {
		t.Fatal(err)
	}
	for _, grant := range grants {
		grant.Actions = app.Actions
		if err := seed.DB.Save(&grant).Error; err != nil {
			t.Fatal(err)
		}
	}
	if err := MigrateReviewSessions(seed.DB); err != nil {
		t.Fatal(err)
	}
	scope := ReviewPilotScope{BrandID: brand, ApplicationID: "p4-paired-review"}
	cfg := seed.Config
	cfg.EnableLocal = false
	cfg.PublicOrigin = "https://portal.example.test"
	cfg.SharedNASRoot = t.TempDir()
	cfg.PortableReviewSessions = true
	cfg.PortableReviewClosureScopes = []ReviewPilotScope{scope}
	cfg.ReleasedReviewScopes = []ReviewPilotScope{scope}
	cfg.SharedWorkload = &SharedWorkloadConfig{ServiceID: "synthetic-p4", VerifierRef: "service-ref", SigningKeyRef: "sign-ref",
		ReviewPilots: []ReviewPilotScope{scope}, WorkspaceScopes: []TaskWorkspaceScope{{ModuleID: "P4", ApplicationID: scope.ApplicationID, BrandID: brand, VerifierRef: "workspace-ref"}}}
	workload, workspace := portableTestProof(t), portableTestProof(t)
	vault := &MemoryVault{Values: map[string]string{"service-ref": textHash(workload), "workspace-ref": textHash(workspace), "sign-ref": base64.StdEncoding.EncodeToString([]byte(strings.Repeat("K", 32)))}}
	a, err := NewApp(cfg, seed.DB, vault, nil)
	if err != nil {
		t.Fatal(err)
	}
	login := portableTestProof(t)
	if err := a.DB.Create(&LoginSession{SessionHash: textHash(login), CSRFHash: textHash("fixture-csrf"), EmployeeID: "user", Active: true, ExpiresAt: now().Add(time.Hour)}).Error; err != nil {
		t.Fatal(err)
	}
	return releasedReviewFixture{a: a, workload: workload, workspace: workspace, login: login, brand: brand}
}

func (f releasedReviewFixture) send(t *testing.T, method, path, login, token string, data any, status int) map[string]any {
	t.Helper()
	r := httptest.NewRequest(method, "/api/core/v1"+path, bytes.NewReader(mustJSON(data)))
	if login != "" {
		r.AddCookie(&http.Cookie{Name: sessionCookie, Value: login})
		r.AddCookie(&http.Cookie{Name: csrfCookie, Value: "fixture-csrf"})
		r.Header.Set("Origin", f.a.Config.PublicOrigin)
		r.Header.Set("X-CSRF-Token", "fixture-csrf")
	}
	if token != "" {
		r.Header.Set("Authorization", "Bearer "+token)
	}
	w := httptest.NewRecorder()
	f.a.ServeHTTP(w, r)
	if w.Code != status {
		t.Fatalf("%s %s: %d want %d: %s", method, path, w.Code, status, w.Body)
	}
	var out map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	return out
}

func (f releasedReviewFixture) scope(task string) map[string]any {
	return map[string]any{"module_id": "P4", "brand_id": f.brand, "application_id": "p4-paired-review", "task_id": task}
}

func (f releasedReviewFixture) workspaceRequest(task string) createWorkspaceRequest {
	summary := map[string]any{"task_id": task, "employee_id": "user", "brand_id": f.brand, "application_id": "p4-paired-review", "shop_id": releasedReviewShop(f.brand), "execution_contract": releasedReviewContract, "state": "AWAITING_ORIGINAL"}
	return createWorkspaceRequest{TaskID: task, EmployeeID: "user", IdempotencyKey: task, RequestSHA256: textHash(task), Summary: mustJSON(summary), Payload: mustJSON(map[string]any{"task": summary, "archive": map[string]any{}})}
}

func (f releasedReviewFixture) workspacePath() string {
	return "/service-task-workspaces/P4/" + "p4-paired-review" + "/" + f.brand + "/tasks"
}

func (f releasedReviewFixture) envelope(task string) map[string]any {
	b := armBody(f.brand, task)
	for k, v := range map[string]any{"source_application": "ops-p4-review", "task_id": task, "application_id": "p4-paired-review", "task_type": "review", "execution_target": "EMPLOYEE_AGENT", "payload_ref": task, "idempotency_key": task, "target_account_ref": digest([]string{f.brand, releasedReviewShop(f.brand)}), "required_runtime_capabilities": []string{"review"}, "required_agent_version": "1.0.0"} {
		b[k] = v
	}
	delete(b, "required_worker_version")
	return b
}

func (f releasedReviewFixture) queue(t *testing.T, task string) string {
	t.Helper()
	f.send(t, "POST", f.workspacePath(), "", f.workspace, f.workspaceRequest(task), 201)
	intent := f.scope(task)
	intent["employee_id"] = "user"
	f.send(t, "POST", "/service-task-intents", "", f.workload, intent, 200)
	binding := f.scope(task)
	delete(binding, "task_id")
	f.send(t, "PUT", "/service-task-bindings/"+task, f.login, "", binding, 200)
	return f.send(t, "POST", "/automation/my-review-executions", f.login, "", f.envelope(task), 202)["execution_id"].(string)
}

func TestReleasedReviewConfigAndDefaultBoundary(t *testing.T) {
	f := newReleasedReviewFixture(t, "11111111111111111111111111111111")
	for _, mutate := range []func(*Config){
		func(c *Config) { c.ReleasedReviewScopes = append(c.ReleasedReviewScopes, c.ReleasedReviewScopes[0]) },
		func(c *Config) {
			c.ReleasedReviewScopes = []ReviewPilotScope{{BrandID: "22222222222222222222222222222222", ApplicationID: "p4-paired-review"}}
		},
		func(c *Config) {
			c.ReleasedReviewScopes = []ReviewPilotScope{{BrandID: "77777777777777777777777777777777", ApplicationID: "p4-legacy-review"}}
		},
		func(c *Config) { c.PortableReviewSessions = false },
		func(c *Config) { c.PortableReviewClosureScopes = nil },
		func(c *Config) {
			copyWorkload := *c.SharedWorkload
			copyWorkload.WorkspaceScopes = nil
			c.SharedWorkload = &copyWorkload
		},
	} {
		cfg := f.a.Config
		mutate(&cfg)
		if cfg.validateReleasedReviews() == nil {
			t.Fatal("invalid release accepted")
		}
	}
	f.a.Config.ReleasedReviewScopes = nil
	f.send(t, "POST", f.workspacePath(), "", f.workspace, f.workspaceRequest("default-blocked"), 503)
	if f.a.ReviewScheduleDispatchEnabled() {
		t.Fatal("release started schedule dispatcher")
	}
}

func TestReleasedReviewWorkspaceCannotUpgradeHistoryOrChangeIdentity(t *testing.T) {
	f := newReleasedReviewFixture(t, "11111111111111111111111111111111")
	old := reviewCollectionRow(t, f.a, f.brand, "legacy", "user")
	f.send(t, "POST", f.workspacePath(), "", f.workspace, f.workspaceRequest("legacy"), 503)
	newBody := f.workspaceRequest("legacy")
	f.send(t, "PUT", f.workspacePath()+"/legacy", "", f.workspace, replaceWorkspaceRequest{ExpectedRevision: old.Revision, Payload: newBody.Payload, Summary: newBody.Summary}, 503)
	end := now().Add(time.Hour)
	if err := f.a.DB.Create(&serviceTaskBinding{ID: bindingID("synthetic-p4", "orphan-legacy"), ServiceID: "synthetic-p4", SharedTaskScope: SharedTaskScope{ModuleID: "P4", BrandID: f.brand, ApplicationID: "p4-paired-review", TaskID: "orphan-legacy"}, EmployeeID: "user", ExpiresAt: &end}).Error; err != nil {
		t.Fatal(err)
	}
	f.send(t, "POST", f.workspacePath(), "", f.workspace, f.workspaceRequest("orphan-legacy"), 503)
	body := f.workspaceRequest("fresh")
	f.send(t, "POST", f.workspacePath(), "", f.workspace, body, 201)
	f.send(t, "POST", f.workspacePath(), "", f.workspace, body, 200)
	for _, key := range []string{"execution_contract", "task_id", "employee_id", "brand_id", "application_id", "shop_id", "task_type"} {
		t.Run(key, func(t *testing.T) {
			var summary map[string]any
			_ = json.Unmarshal(body.Summary, &summary)
			summary[key] = "forged"
			f.send(t, "PUT", f.workspacePath()+"/fresh", "", f.workspace, replaceWorkspaceRequest{ExpectedRevision: 1, Payload: body.Payload, Summary: mustJSON(summary)}, 503)
			f.send(t, "PUT", f.workspacePath()+"/fresh", "", f.workspace, replaceWorkspaceRequest{ExpectedRevision: 1, Payload: mustJSON(map[string]any{"task": summary}), Summary: body.Summary}, 503)
		})
	}
	f.send(t, "PUT", f.workspacePath()+"/fresh", "", f.workspace, replaceWorkspaceRequest{ExpectedRevision: 1, Payload: body.Payload, Summary: body.Summary}, 200)
}

func TestReleasedReviewExactScopeAndServiceStillRequired(t *testing.T) {
	f := newReleasedReviewFixture(t, "11111111111111111111111111111111")
	for _, path := range []string{
		"/service-task-workspaces/P4/" + "p4-paired-review" + "/" + "22222222222222222222222222222222" + "/tasks",
		"/service-task-workspaces/P4/" + "p4-export-price-verification" + "/" + "33333333333333333333333333333333" + "/tasks",
		"/service-task-workspaces/P4/" + "p4-legacy-review" + "/" + "77777777777777777777777777777777" + "/tasks",
		"/service-task-workspaces/P1/" + pairedDailyWorkspaceApp + "/" + f.brand + "/tasks",
		"/service-task-workspaces/P2/fake/" + f.brand + "/tasks",
		"/service-task-workspaces/P3/fake/" + f.brand + "/tasks",
		"/automation/resources", "/automation/executions", "/automation/my-review-schedules",
	} {
		f.send(t, "POST", path+"?brand_id="+f.brand+"&application_id="+"p4-paired-review", "", f.workload, f.workspaceRequest("blocked"), 503)
	}
	f.send(t, "POST", f.workspacePath(), "", f.workload, f.workspaceRequest("wrong-service"), 401)
	f.send(t, "POST", f.workspacePath(), f.login, "", f.workspaceRequest("employee-is-not-service"), 401)
	f.send(t, "POST", f.workspacePath(), "", f.workspace, f.workspaceRequest("scope-task"), 201)
	intent := f.scope("scope-task")
	intent["employee_id"] = "admin"
	f.send(t, "POST", "/service-task-intents", "", f.workload, intent, 503)
	intent["employee_id"] = "user"
	f.send(t, "POST", "/service-task-intents", "", f.workspace, intent, 401)
	f.send(t, "POST", "/service-task-intents", "", f.workload, intent, 200)
	binding := f.scope("scope-task")
	delete(binding, "task_id")
	f.send(t, "PUT", "/service-task-bindings/scope-task", "", "", binding, 401)
	f.send(t, "PUT", "/service-task-bindings/scope-task", f.login, "", binding, 200)
	for _, key := range []string{"task_type", "execution_target", "source_application", "target_account_ref", "brand_id", "application_id", "payload_ref"} {
		body := f.envelope("scope-task")
		body[key] = "forged"
		f.send(t, "POST", "/automation/my-review-executions", f.login, "", body, 503)
	}
	f.send(t, "POST", "/automation/my-review-executions", "", f.workload, f.envelope("scope-task"), 401)
	adminLogin := portableTestProof(t)
	if err := f.a.DB.Create(&LoginSession{SessionHash: textHash(adminLogin), CSRFHash: textHash("fixture-csrf"), EmployeeID: "admin", Active: true, ExpiresAt: now().Add(time.Hour)}).Error; err != nil {
		t.Fatal(err)
	}
	f.send(t, "POST", "/automation/my-review-executions", adminLogin, "", f.envelope("scope-task"), 403)
}

func TestReleasedReviewPairedFullScopedDeviceFlow(t *testing.T) {
	for _, brand := range []string{"11111111111111111111111111111111", "22222222222222222222222222222222"} {
		t.Run(brand, func(t *testing.T) {
			f := newReleasedReviewFixture(t, brand)
			if f.a.partnerAdmission != nil {
				t.Fatal("new path activated old PARTNER mode")
			}
			entry := f.send(t, "GET", "/me/workbench-task-entry?brand_id="+brand+"&application_id="+"p4-paired-review", f.login, "", nil, 200)
			if entry["entry"] != "PAIRED_REVIEW" || entry["reason"] != "AVAILABLE" {
				t.Fatal(entry)
			}
			execution := f.queue(t, "chosen")
			f.queue(t, "other")
			proof := portableTestProof(t)
			approval := map[string]any{"brand_id": brand, "application_id": "p4-paired-review", "task_id": "chosen", "code_challenge": reviewProofDigest(proof)}
			f.send(t, "POST", "/automation/my-review-session-grants", f.login, "", approval, 200)
			f.send(t, "POST", "/automation/review-session-grants/redeem", "", "", map[string]any{"code_verifier": proof, "runtime_version": "1.1.0", "capabilities": []string{"review", primaryActivityList}}, 422)
			grant := f.send(t, "POST", "/automation/review-session-grants/redeem", "", "", map[string]any{"code_verifier": proof, "runtime_version": "1.1.0", "capabilities": []string{"review"}}, 200)
			resource, token := grant["resource_id"].(string), grant["device_bearer"].(string)
			path := "/automation/resources/" + resource
			res := f.send(t, "GET", path, "", token, nil, 200)
			hb := f.send(t, "POST", path+"/heartbeats", "", token, map[string]any{"resource_generation": 1, "expected_revision": res["revision"], "event_id": newID(), "runtime_version": "1.1.0", "observed_at": now().Format(time.RFC3339Nano)}, 200)
			claim := map[string]any{"resource_generation": 1, "expected_revision": hb["revision"], "idempotency_key": newID()}
			f.send(t, "POST", path+"/claims", f.login, "", claim, 403)
			assignment := f.send(t, "POST", path+"/claims", "", token, claim, 200)["assignment"].(map[string]any)
			if assignment["execution_id"] != execution || assignment["task_id"] != "chosen" {
				t.Fatal(assignment)
			}
			otherProof := portableTestProof(t)
			f.send(t, "POST", "/automation/my-review-session-grants", f.login, "", map[string]any{"brand_id": brand, "application_id": "p4-paired-review", "task_id": "other", "code_challenge": reviewProofDigest(otherProof)}, 200)
			otherGrant := f.send(t, "POST", "/automation/review-session-grants/redeem", "", "", map[string]any{"code_verifier": otherProof}, 200)
			f.send(t, "POST", path+"/claims", "", otherGrant["device_bearer"].(string), claim, 404)
			var ex Execution
			if err := f.a.DB.Take(&ex, "id = ?", execution).Error; err != nil {
				t.Fatal(err)
			}
			lease := map[string]any{"resource_id": resource, "resource_generation": 1, "lease_id": assignment["lease_id"], "fencing_token": assignment["fencing_token"], "expected_revision": ex.Revision, "idempotency_key": newID()}
			wrongLease := copyMap(lease)
			wrongLease["lease_id"] = "wrong-lease"
			f.send(t, "POST", "/automation/executions/"+execution+"/lease-renewals", "", token, wrongLease, 409)
			f.send(t, "POST", "/automation/executions/"+execution+"/lease-renewals", "", otherGrant["device_bearer"].(string), lease, 404)
			f.send(t, "POST", "/automation/executions/"+execution+"/lease-renewals", "", token, lease, 200)
			f.send(t, "POST", "/service-credentials", "", f.workspace, f.scope("chosen"), 401)
			f.send(t, "POST", "/service-credentials", "", f.workload, f.scope("chosen"), 200)
			f.send(t, "POST", path+"/claims", "", token, map[string]any{"resource_generation": 2, "expected_revision": hb["revision"], "idempotency_key": newID()}, 409)
			f.send(t, "GET", "/brands", "", token, nil, 401)
			// Current employee permission is rechecked for an already redeemed device.
			if err := f.a.DB.Model(&BrandMembership{}).Where("employee_id = ? AND brand_id = ?", "user", brand).Update("active", false).Error; err != nil {
				t.Fatal(err)
			}
			f.send(t, "GET", path, "", token, nil, 404)
		})
	}
}

func TestReleasedReviewWorkbenchPermissionAndNotReleased(t *testing.T) {
	f := newReleasedReviewFixture(t, "11111111111111111111111111111111")
	path := "/me/workbench-task-entry?brand_id=" + f.brand + "&application_id=" + "p4-paired-review"
	var g Grant
	if err := f.a.DB.Take(&g, "employee_id = ? AND brand_id = ?", "user", f.brand).Error; err != nil {
		t.Fatal(err)
	}
	g.Actions = []string{"view"}
	if err := f.a.DB.Save(&g).Error; err != nil {
		t.Fatal(err)
	}
	out := f.send(t, "GET", path, f.login, "", nil, 200)
	if out["reason"] != "NO_EXECUTE_PERMISSION" || out["entry"] != "" {
		t.Fatal(out)
	}
	out = f.send(t, "GET", "/me/workbench-task-entry?brand_id="+"22222222222222222222222222222222"+"&application_id="+"p4-paired-review", f.login, "", nil, 200)
	if out["reason"] != "NOT_RELEASED" || out["entry"] != "" {
		t.Fatal(out)
	}
}

func TestReleasedReviewStoredIdentityBindingAndRevocation(t *testing.T) {
	cases := []struct {
		name   string
		table  any
		column string
		value  any
	}{
		{"workspace-key", &serviceTaskWorkspace{}, "task_key", strings.Repeat("f", 64)},
		{"owner-key", &serviceTaskWorkspace{}, "owner_key", strings.Repeat("f", 64)},
		{"employee-scope", &serviceTaskWorkspace{}, "employee_scope", strings.Repeat("f", 64)},
		{"summary-marker", &serviceTaskWorkspace{}, "summary", `{}`},
		{"payload-marker", &serviceTaskWorkspace{}, "payload", `{"task":{}}`},
		{"binding-owner", &serviceTaskBinding{}, "employee_id", "admin"},
		{"binding-brand", &serviceTaskBinding{}, "brand_id", "22222222222222222222222222222222"},
		{"binding-task", &serviceTaskBinding{}, "task_id", "other-task"},
		{"binding-service", &serviceTaskBinding{}, "service_id", "other-service"},
		{"binding-execution", &serviceTaskBinding{}, "execution_id", "other-execution"},
		{"binding-revoked", &serviceTaskBinding{}, "revoked", true},
		{"binding-expired", &serviceTaskBinding{}, "expires_at", now().Add(-time.Minute)},
		{"execution-source", &Execution{}, "source_application", "ops-p1-data"},
		{"execution-account", &Execution{}, "account_ref", "other-shop"},
		{"brand-disabled", &Brand{}, "status", "DISABLED"},
		{"employee-disabled", &Employee{}, "status", "DISABLED"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			f := newReleasedReviewFixture(t, "11111111111111111111111111111111")
			id := f.queue(t, "verify-stored")
			q := f.a.DB.Model(c.table)
			switch c.table.(type) {
			case *serviceTaskWorkspace:
				q = q.Where("task_id = ?", "verify-stored")
			case *serviceTaskBinding:
				q = q.Where("id = ?", bindingID("synthetic-p4", "verify-stored"))
			case *Execution:
				q = q.Where("id = ?", id)
			case *Brand:
				q = q.Where("id = ?", f.brand)
			case *Employee:
				q = q.Where("id = ?", "user")
			}
			if err := q.Update(c.column, c.value).Error; err != nil {
				t.Fatal(err)
			}
			var ex Execution
			if err := f.a.DB.Take(&ex, "id = ?", id).Error; err != nil {
				t.Fatal(err)
			}
			if f.a.releasedReviewExecution(f.a.DB, ex) {
				t.Fatal("stored identity/binding mutation was admitted")
			}
		})
	}
}

func TestReleasedPreparationRequiresBothStoredStates(t *testing.T) {
	for _, c := range []struct {
		name, summary, payload string
		ready                  bool
	}{
		{"legacy", `{}`, `{"task":{}}`, true},
		{"frozen", `{"preparation_state":"FROZEN"}`, `{"task":{"preparation_state":"FROZEN"}}`, true},
		{"legacy-summary", `{}`, `{"task":{"preparation_state":"FROZEN"}}`, true},
		{"legacy-payload", `{"preparation_state":"FROZEN"}`, `{"task":{}}`, true},
		{"draft-summary", `{"preparation_state":"DRAFT"}`, `{"task":{"preparation_state":"FROZEN"}}`, false},
		{"draft-payload", `{"preparation_state":"FROZEN"}`, `{"task":{"preparation_state":"DRAFT"}}`, false},
		{"null-summary", `{"preparation_state":null}`, `{"task":{"preparation_state":"FROZEN"}}`, false},
		{"null-payload", `{"preparation_state":"FROZEN"}`, `{"task":{"preparation_state":null}}`, false},
		{"empty-state", `{"preparation_state":""}`, `{"task":{}}`, false},
		{"unknown-state", `{}`, `{"task":{"preparation_state":"READY"}}`, false},
		{"wrong-type", `{"preparation_state":{}}`, `{"task":{}}`, false},
		{"invalid-summary", `{`, `{"task":{}}`, false},
		{"invalid-payload", `{}`, `{"task":[]}`, false},
	} {
		t.Run(c.name, func(t *testing.T) {
			row := serviceTaskWorkspace{Summary: workspaceJSON(c.summary), Payload: workspaceJSON(c.payload)}
			if got := releasedPreparationReady(row); got != c.ready {
				t.Fatalf("ready=%v, want %v", got, c.ready)
			}
		})
	}
}

func TestReleasedPreparationDraftCanBindButCannotDispatchOrSchedule(t *testing.T) {
	for _, brand := range []string{"11111111111111111111111111111111", "22222222222222222222222222222222"} {
		t.Run(brand, func(t *testing.T) {
			f := newReleasedReviewFixture(t, brand)
			task := "prepared-draft"
			req := f.workspaceRequest(task)
			var summary map[string]any
			if err := json.Unmarshal(req.Summary, &summary); err != nil {
				t.Fatal(err)
			}
			summary["preparation_state"] = "DRAFT"
			req.Summary = mustJSON(summary)
			req.Payload = mustJSON(map[string]any{"task": summary, "archive": map[string]any{}})
			f.send(t, "POST", f.workspacePath(), "", f.workspace, req, 201)
			intent := f.scope(task)
			intent["employee_id"] = "user"
			f.send(t, "POST", "/service-task-intents", "", f.workload, intent, 200)
			binding := f.scope(task)
			delete(binding, "task_id")
			f.send(t, "PUT", "/service-task-bindings/"+task, f.login, "", binding, 200)
			for _, states := range [][2]any{{"DRAFT", "DRAFT"}, {"DRAFT", "FROZEN"}, {"FROZEN", "DRAFT"}, {nil, "FROZEN"}, {"FROZEN", nil}} {
				summary["preparation_state"] = states[0]
				storedSummary := mustJSON(summary)
				summary["preparation_state"] = states[1]
				payload := mustJSON(map[string]any{"task": summary, "archive": map[string]any{}})
				if err := f.a.DB.Model(&serviceTaskWorkspace{}).Where("task_id = ?", task).Updates(map[string]any{"summary": string(storedSummary), "payload": string(payload)}).Error; err != nil {
					t.Fatal(err)
				}
				if f.a.releasedReviewRequest(f.a.DB, f.envelope(task), "user") {
					t.Fatalf("unfrozen states admitted: %v", states)
				}
				f.send(t, "POST", "/automation/my-review-executions", f.login, "", f.envelope(task), 503)
				f.send(t, "POST", "/automation/my-review-schedules", f.login, "", map[string]any{"due_at": now().Add(time.Minute), "envelope": f.envelope(task)}, 503)
			}
			var executions int64
			if err := f.a.DB.Model(&Execution{}).Count(&executions).Error; err != nil || executions != 0 {
				t.Fatalf("draft created executions: %d, %v", executions, err)
			}
			summary["preparation_state"] = "FROZEN"
			if err := f.a.DB.Model(&serviceTaskWorkspace{}).Where("task_id = ?", task).Updates(map[string]any{"summary": string(mustJSON(summary)), "payload": string(mustJSON(map[string]any{"task": summary, "archive": map[string]any{}}))}).Error; err != nil {
				t.Fatal(err)
			}
			f.send(t, "POST", "/automation/my-review-executions", f.login, "", f.envelope(task), 202)
		})
	}
}
