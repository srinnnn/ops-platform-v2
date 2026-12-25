package core

import (
	"bytes"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestPortableReviewSessions(t *testing.T) {
	for _, appID := range []string{"p4-paired-review", "p4-export-price-verification", "p4-coupon-review", "p4-workbook-review"} {
		t.Run(appID, func(t *testing.T) { testPortableReviewSession(t, appID, false) })
	}
}

func TestPartnerRegisteredShopClosure(t *testing.T) {
	testPortableReviewSession(t, "p4-paired-review", true)
}

func testPortableReviewSession(t *testing.T, appID string, partner bool) {
	const prefix = "/api/core/v1/automation/"
	const approve = prefix + "my-review-session-grants"
	const redeem = prefix + "review-session-grants/redeem"
	seed := testApp(t)
	brand := "11111111111111111111111111111111"
	if partner {
		brand = "22222222222222222222222222222222"
	} else if appID == "p4-export-price-verification" {
		// This suite exercises generic closure-only sessions and arbitrary
		// account locks. Registered shop sessions have a fixed account.
		brand = "fixture-session-project"
	}
	if err := seed.DB.Create(&Brand{ID: brand, Name: "Synthetic review brand", Status: "ACTIVE", Epoch: 1, Revision: 1}).Error; err != nil {
		t.Fatal(err)
	}
	mgWrite(t, seed, "PUT", "/employees/user/brands/"+brand, map[string]any{"active": true, "expected_revision": 0, "expected_brand_epoch": 1, "reason": "fixture"}, 200)
	actions := []string{"execute", "file.upload", "file.download"}
	mgWrite(t, seed, "POST", "/applications", map[string]any{"application_id": appID, "module_id": "P4", "name": "fixture", "actions": actions}, 201)
	mgWrite(t, seed, "PUT", "/brands/"+brand+"/applications/"+appID, map[string]any{"module_id": "P4", "enabled": true, "expected_revision": 0, "reason": "fixture"}, 200)
	mgWrite(t, seed, "PUT", "/employees/user/brands/"+brand+"/modules/P4", map[string]any{"active": true, "expected_revision": 0, "expected_brand_epoch": 1, "reason": "fixture"}, 200)
	mgWrite(t, seed, "POST", "/employees/user/grants", map[string]any{"brand_id": brand, "module_id": "P4", "application_id": appID, "actions": actions, "expected_revision": 1, "role_id": nil, "expires_at": nil, "reason": "fixture"}, 201)
	cfg := seed.Config
	cfg.EnableLocal = false
	cfg.PublicOrigin = "https://portal.example.test"
	cfg.SharedNASRoot = t.TempDir()
	cfg.PortableReviewSessions = true
	cfg.PortableReviewClosureScopes = []ReviewPilotScope{{BrandID: brand, ApplicationID: appID}}
	cfg.SharedWorkload = &SharedWorkloadConfig{ServiceID: "shared-fixture", SigningKeyRef: "sign-ref", VerifierRef: "verify-ref",
		ReviewPilots: []ReviewPilotScope{{BrandID: brand, ApplicationID: appID}}}
	workload := portableTestProof(t)
	vault := &MemoryVault{Values: map[string]string{"sign-ref": base64.StdEncoding.EncodeToString([]byte(strings.Repeat("K", 32))), "verify-ref": textHash(workload)}}
	partnerToken := portableTestProof(t)
	registration := HAContract{ID: "core", ConfigDigest: textHash("synthetic-partner-contract")}
	if primaryActivityScope(brand, appID) {
		vault.Values["fixture-workspace"] = textHash(partnerToken)
	}
	if partner {
		if err := seed.DB.Create(&registration).Error; err != nil {
			t.Fatal(err)
		}
	}
	if err := MigrateTaskBindings(seed.DB); err != nil {
		t.Fatal(err)
	}
	if _, err := NewApp(cfg, seed.DB, vault, nil); err == nil || err.Error() != "REVIEW_SESSION_MIGRATION_REQUIRED" {
		t.Fatalf("startup allowed without migration: %v", err)
	}
	for range 2 {
		if err := MigrateReviewSessions(seed.DB); err != nil {
			t.Fatal(err)
		}
	}
	if err := Migrate(seed.DB); err != nil {
		t.Fatal(err)
	}
	if primaryActivityScope(brand, appID) {
		cfg.SharedWorkload.WorkspaceScopes = []TaskWorkspaceScope{{ModuleID: "P4", BrandID: brand, ApplicationID: appID, VerifierRef: "fixture-workspace"}}
		if err := MigrateTaskWorkspaces(seed.DB); err != nil {
			t.Fatal(err)
		}
	}
	newApp := func() *App {
		a, err := NewApp(cfg, seed.DB, vault, nil)
		if err != nil {
			t.Fatal(err)
		}
		if partner {
			if err := a.requirePortableReviewTrust(brand, appID); err == nil {
				t.Fatal("unregistered PARTNER session enabled")
			}
			a.partnerAdmission = &partnerAdmission{contract: registration, accepting: true}
		} else {
			// The enrolled historical review must work while PARTNER is draining and
			// requires an unrelated shop/workspace registration on the same instance.
			a.partnerAdmission = &partnerAdmission{contract: registration, accepting: false}
		}
		return a
	}
	a, b := newApp(), newApp()
	login := func(employee string) string {
		raw := portableTestProof(t)
		err := a.DB.Create(&LoginSession{SessionHash: textHash(raw), CSRFHash: textHash("fixture-csrf"), EmployeeID: employee, Active: true, ExpiresAt: now().Add(time.Hour)}).Error
		if err != nil {
			t.Fatal(err)
		}
		return raw
	}
	firstLogin, secondLogin, unrelatedLogin := login("user"), login("user"), login("admin")
	send := func(a *App, method, path, login, token string, csrf bool, data any, status int) map[string]any {
		t.Helper()
		request := httptest.NewRequest(method, path, bytes.NewReader(mustJSON(data)))
		if login != "" {
			request.AddCookie(&http.Cookie{Name: sessionCookie, Value: login})
			request.AddCookie(&http.Cookie{Name: csrfCookie, Value: "fixture-csrf"})
			request.Header.Set("Origin", cfg.PublicOrigin)
			if csrf {
				request.Header.Set("X-CSRF-Token", "fixture-csrf")
			}
		}
		if token != "" {
			request.Header.Set("Authorization", "Bearer "+token)
		}
		w := httptest.NewRecorder()
		a.ServeHTTP(w, request)
		if w.Code != status {
			t.Fatalf("%s %s: status %d want %d, body %s", method, path, w.Code, status, w.Body.String())
		}
		var response map[string]any
		if err := json.Unmarshal(w.Body.Bytes(), &response); err != nil {
			t.Fatal(err)
		}
		if path == redeem && w.Header().Get("Cache-Control") != "no-store" {
			t.Fatal("credential response is cacheable")
		}
		return response
	}
	queue := func(taskID, account string) string {
		scope := map[string]any{"brand_id": brand, "module_id": "P4", "application_id": appID}
		intent := copyMap(scope)
		intent["employee_id"], intent["task_id"] = "user", taskID
		archiveTestRequest(t, a, "POST", "/service-task-intents", workload, bytes.NewReader(mustJSON(intent)), nil, 200)
		send(a, "PUT", "/api/core/v1/service-task-bindings/"+taskID, firstLogin, "", true, scope, 200)
		req := armBody(brand, taskID)
		for k, v := range map[string]any{"source_application": "ops-p4-review", "task_type": "review", "application_id": appID,
			"task_id": taskID, "idempotency_key": taskID, "payload_ref": taskID, "execution_target": "EMPLOYEE_AGENT", "target_account_ref": account,
			"required_runtime_capabilities": []string{"review"}, "required_agent_version": "1.0.0"} {
			req[k] = v
		}
		delete(req, "required_worker_version")
		execution := send(a, "POST", prefix+"my-review-executions", firstLogin, "", true, req, 202)["execution_id"].(string)
		if partner {
			summary := map[string]any{"brand_id": brand, "application_id": appID, "shop_id": "PARTNER0S01", "task_id": taskID, "employee_id": "user", "execution_id": execution}
			obj := createWorkspaceRequest{TaskID: taskID, EmployeeID: "user", IdempotencyKey: taskID, RequestSHA256: textHash(taskID), Payload: mustJSON(map[string]any{"task": summary}), Summary: mustJSON(summary)}
			archiveTestRequest(t, a, "POST", "/service-task-workspaces/P4/"+appID+"/"+brand+"/tasks", partnerToken, bytes.NewReader(mustJSON(obj)), nil, 201)
		}
		return execution
	}
	if primaryActivityScope(brand, appID) {
		t.Run("scoped-activity", func(t *testing.T) {
			checkActivitySession(t, a, b, brand, appID, workload, partnerToken, firstLogin, send)
		})
	}
	other := queue("older-review", "account")
	execution := queue("chosen-review", "account")
	newApproval := func(proof string) map[string]any {
		return map[string]any{"brand_id": brand, "application_id": appID, "task_id": "chosen-review", "code_challenge": reviewProofDigest(proof)}
	}
	p1, p2 := portableTestProof(t), portableTestProof(t)
	a.Config.Mode = "production"
	a.Config.PortableReviewClosureScopes = nil
	resources := prefix + "my-review-resources?brand_id=" + brand + "&application_id=" + appID
	if status := send(a, "GET", resources, firstLogin, "", false, nil, 200); status["portable_review_available"] != false {
		t.Fatalf("unconfigured scope advertised portable authorization: %v", status)
	}
	blocked := send(a, "POST", approve, firstLogin, "", true, newApproval(p1), 503)
	if blocked["error"].(map[string]any)["code"] != "REVIEW_CLOSURE_TRUST_UNAVAILABLE" {
		t.Fatal("missing production closure scope did not block activation")
	}
	a.ClosureVerifier = &testClosureVerifier{ExecutionID: execution}
	send(a, "POST", approve, firstLogin, "", true, newApproval(p1), 503)
	send(a, "POST", redeem, "", "", false, map[string]any{"code_verifier": p1}, 404)
	a.ClosureVerifier = nil
	a.Config.PortableReviewClosureScopes = cfg.PortableReviewClosureScopes
	trust := a.SharedTaskTrust
	a.SharedTaskTrust = nil
	send(a, "POST", approve, firstLogin, "", true, newApproval(p1), 503)
	a.SharedTaskTrust = trust
	if partner {
		a.partnerAdmission.accepting = false
		send(a, "POST", approve, firstLogin, "", true, newApproval(p1), 503)
		if send(a, "GET", resources, firstLogin, "", false, nil, 200)["portable_review_available"] != false {
			t.Fatal("draining pod advertised new PARTNER session")
		}
		a.partnerAdmission.accepting = true
		scope := workspaceScope{service: cfg.SharedWorkload.ServiceID, module: "P4", app: appID, brand: brand}
		row, err := findWorkspace(seed.DB, scope, "chosen-review")
		if err != nil {
			t.Fatal(err)
		}
		var wrong map[string]any
		if err := json.Unmarshal([]byte(row.Summary), &wrong); err != nil {
			t.Fatal(err)
		}
		wrong["shop_id"] = "PRIMARY0S01"
		if err := seed.DB.Model(&row).Update("summary", string(mustJSON(wrong))).Error; err != nil {
			t.Fatal(err)
		}
		send(a, "POST", approve, firstLogin, "", true, newApproval(p1), 403)
		wrong["shop_id"] = "PARTNER0S01"
		if err := seed.DB.Model(&row).Update("summary", string(mustJSON(wrong))).Error; err != nil {
			t.Fatal(err)
		}
	}
	if status := send(a, "GET", resources, firstLogin, "", false, nil, 200); status["portable_review_available"] != true {
		t.Fatalf("trusted scope should advertise portable authorization: %v", status)
	}
	send(b, "POST", redeem, "", "", false, map[string]any{"code_verifier": p1}, 404)
	send(a, "POST", approve, firstLogin, "", false, newApproval(p1), 403)
	send(a, "POST", approve, unrelatedLogin, "", true, newApproval(p1), 404)
	approval := send(a, "POST", approve, firstLogin, "", true, newApproval(p1), 200)
	if len(approval) != 1 || approval["expires_at"] == nil {
		t.Fatal("browser response exposed credential data")
	}
	b.Config.PortableReviewClosureScopes = nil
	send(b, "POST", redeem, "", "", false, map[string]any{"code_verifier": p1}, 503)
	b.Config.PortableReviewClosureScopes = cfg.PortableReviewClosureScopes
	b.Config.Mode = "production"
	send(b, "POST", approve, secondLogin, "", true, newApproval(p2), 200)
	wrongScope := newApproval(portableTestProof(t))
	wrongScope["brand_id"] = "other-brand"
	send(a, "POST", approve, firstLogin, "", true, wrongScope, 403)
	credential := func(proof string) map[string]any {
		return send(b, "POST", redeem, "", "", false, map[string]any{"code_verifier": proof}, 200)
	}
	first, second := credential(p1), credential(p2)
	a.Config.Mode, b.Config.Mode = "test", "test"
	replay := credential(p1)
	if first["resource_id"] != replay["resource_id"] || first["device_bearer"] != replay["device_bearer"] || first["resource_id"] == second["resource_id"] {
		t.Fatal("redemption replay did not preserve its resource")
	}
	start := func(grant map[string]any) map[string]any {
		resource, token := grant["resource_id"].(string), grant["device_bearer"].(string)
		path := prefix + "resources/" + resource
		row := send(b, "GET", path, "", token, false, nil, 200)
		hb := send(a, "POST", path+"/heartbeats", "", token, false, map[string]any{
			"resource_generation": 1, "expected_revision": row["revision"], "event_id": newID(), "runtime_version": "1.0.0", "observed_at": now().Format(time.RFC3339Nano)}, 200)
		return send(b, "POST", path+"/claims", "", token, false, map[string]any{"resource_generation": 1, "expected_revision": hb["revision"], "idempotency_key": newID()}, 200)
	}
	assignment := start(first)["assignment"].(map[string]any)
	if assignment["execution_id"] != execution || assignment["task_id"] != "chosen-review" {
		t.Fatal("authorized agent received an unrelated task")
	}
	if start(second)["assignment"] != nil {
		t.Fatal("second computer obtained a duplicate assignment")
	}
	token := first["device_bearer"].(string)
	send(a, "POST", prefix+"executions/"+other+"/lease-checks", "", token, false, nil, 404)
	report := copyMap(assignment)
	report["message_type"] = "EXECUTION_REPORT"
	reportPath := prefix + "executions/" + execution + "/events"
	for i, state := range []string{"RUNNING", "UPLOAD_PENDING", "VALIDATING", "EXECUTION_COMPLETED"} {
		report["status"], report["event_revision"], report["event_id"] = state, i+1, newID()
		report["progress"], report["result_ref"], report["error_code"] = 100, nil, nil
		if i >= 2 {
			report["result_ref"] = "chosen-review"
		}
		receipt := send(b, "POST", reportPath, "", token, false, report, 200)
		if receipt["dispatch_state"] != state || receipt["lease_current"] != true {
			t.Fatal("portable reporter did not receive authoritative state")
		}
		if i != 3 {
			continue
		}
		if receipt["business_validation_required"] != true {
			t.Fatal("technical execution completion was confused with business validation")
		}
		if err := a.DB.Model(&Execution{}).Where("id = ?", execution).Update("lease_expires_at", now().Add(-time.Minute)).Error; err != nil {
			t.Fatal(err)
		}
		retry := send(a, "POST", reportPath, "", token, false, report, 200)
		if retry["receipt_id"] != receipt["receipt_id"] || retry["duplicate"] != true ||
			retry["dispatch_state"] != "EXECUTION_COMPLETED" || retry["lease_current"] != false {
			t.Fatal("historical receipt incorrectly authorized closure after lease expiry")
		}
	}
	send(a, "GET", "/api/core/v1/brands", "", token, false, nil, 401)
	send(b, "POST", approve, secondLogin, "", true, newApproval(portableTestProof(t)), 409)
	if err := a.DB.Model(&LoginSession{}).Where("session_hash = ?", textHash(firstLogin)).Update("revoked", true).Error; err != nil {
		t.Fatal(err)
	}
	send(b, "GET", prefix+"resources/"+first["resource_id"].(string), "", token, false, nil, 401)
	if start(second)["assignment"] != nil {
		t.Fatal("signing out released an unconfirmed execution")
	}

	for _, scenario := range []string{"accepted", "missing", "expired", "disconnected", "signed-out"} {
		t.Run(scenario, func(t *testing.T) {
			firstLogin = login("user")
			taskID, nextTask := scenario+"-first", scenario+"-next"
			executionID := queue(taskID, scenario)
			nextExecution := queue(nextTask, scenario)
			grant := func(task string) map[string]any {
				verifier := portableTestProof(t)
				send(b, "POST", approve, firstLogin, "", true, map[string]any{
					"brand_id": brand, "application_id": appID, "task_id": task, "code_challenge": reviewProofDigest(verifier),
				}, 200)
				return credential(verifier)
			}
			ready, successor := grant(taskID), grant(nextTask)
			assigned := start(ready)["assignment"].(map[string]any)
			if start(successor)["assignment"] != nil {
				t.Fatal("the same account was assigned twice")
			}
			scope := SharedTaskScope{BrandID: brand, ModuleID: "P4", ApplicationID: appID, TaskID: taskID}
			issue := func(scope SharedTaskScope) string {
				return archiveTestRequest(t, b, "POST", "/service-credentials", workload, bytes.NewReader(mustJSON(scope)), nil, 200)["access_token"].(string)
			}
			serviceToken := issue(scope)
			upload := func(auth, role, contents string) map[string]any {
				return archiveTestRequest(t, a, "PUT", "/service-file-uploads/"+newID(), auth, strings.NewReader(contents), map[string]string{
					"Content-Type": "application/octet-stream", "Content-Disposition": "attachment; filename=fixture.zip",
					"X-File-Role": role, "X-File-SHA256": textHash(contents), "X-File-Size": "3",
				}, 201)
			}
			output := upload(serviceToken, "result", "out")
			proof := map[string]any{
				"brand_id": brand, "application_id": appID, "execution_id": executionID,
				"resource_id": ready["resource_id"], "resource_generation": ready["resource_generation"],
				"lease_id": assigned["lease_id"], "fencing_token": assigned["fencing_token"],
				"result_id": "approved-result", "result_sha256": textHash("result"),
				"output_file_id": output["file_id"], "output_sha256": output["sha256"], "proof_sha256": textHash("full-proof"),
			}
			closurePath := "/service-review-closures/" + taskID
			post := func(token string, body map[string]any, status int) map[string]any {
				return archiveTestRequest(t, b, "POST", closurePath, token, bytes.NewReader(mustJSON(body)), nil, status)
			}
			bearer := ready["device_bearer"].(string)
			path := prefix + "executions/" + executionID + "/events"
			event := copyMap(assigned)
			event["message_type"] = "EXECUTION_REPORT"
			event["progress"], event["error_code"], event["result_ref"] = 1, nil, nil
			for i, state := range []string{"RUNNING", "UPLOAD_PENDING", "VALIDATING"} {
				event["status"], event["event_revision"], event["event_id"] = state, i+1, newID()
				send(a, "POST", path, "", bearer, false, event, 200)
			}
			if scenario == "accepted" {
				post(workload, proof, 401)
				post(bearer, proof, 401)
				wrong := copyMap(proof)
				wrong["brand_id"] = "different-brand"
				post(serviceToken, wrong, 403)
				otherScope := scope
				otherScope.TaskID = nextTask
				otherToken := issue(otherScope)
				post(otherToken, proof, 403)
				otherOutput := upload(otherToken, "result", "out")
				wrong = copyMap(proof)
				wrong["output_file_id"] = otherOutput["file_id"]
				post(serviceToken, wrong, 409)
				original := upload(serviceToken, "original", "out")
				wrong["output_file_id"] = original["file_id"]
				post(serviceToken, wrong, 409)
				wrong = copyMap(proof)
				wrong["output_sha256"] = textHash("wrong-output")
				post(serviceToken, wrong, 409)
				wrong = copyMap(proof)
				wrong["resource_generation"] = 2
				post(serviceToken, wrong, 404)
				wrong = copyMap(proof)
				wrong["fencing_token"] = assigned["fencing_token"].(float64) + 1
				post(serviceToken, wrong, 403)
			}
			if scenario != "missing" {
				for range 2 {
					ack := post(serviceToken, proof, 200)
					if len(ack) != 3 || ack["task_id"] != taskID || ack["execution_id"] != executionID || ack["proof_sha256"] != proof["proof_sha256"] {
						t.Fatalf("unexpected closure proof response: %v", ack)
					}
				}
			}
			event["status"], event["event_revision"], event["event_id"] = "EXECUTION_COMPLETED", 4, newID()
			event["progress"], event["result_ref"] = 100, proof["result_id"]
			switch scenario {
			case "accepted":
				wrong := copyMap(proof)
				wrong["proof_sha256"] = textHash("different-proof")
				post(serviceToken, wrong, 409)
				badEvent := copyMap(event)
				badEvent["result_ref"] = "wrong-result"
				send(a, "POST", path, "", bearer, false, badEvent, 409)
				staleFence := copyMap(event)
				staleFence["fencing_token"] = assigned["fencing_token"].(float64) + 1
				send(a, "POST", path, "", bearer, false, staleFence, 409)
				if start(successor)["assignment"] != nil {
					t.Fatal("wrong result released account")
				}
				createTrigger := "CREATE TRIGGER fixture_fail_release BEFORE INSERT ON audit_events WHEN NEW.action = 'automation.review_closure.release' BEGIN SELECT RAISE(ABORT, 'fixture failure'); END"
				dropTrigger := "DROP TRIGGER fixture_fail_release"
				if a.DB.Dialector.Name() == "postgres" {
					if err := a.DB.Exec("CREATE FUNCTION fixture_reject_release() RETURNS TRIGGER LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture failure'; END $$").Error; err != nil {
						t.Fatal(err)
					}
					createTrigger = "CREATE TRIGGER fixture_fail_release BEFORE INSERT ON audit_events FOR EACH ROW WHEN (NEW.action = 'automation.review_closure.release') EXECUTE FUNCTION fixture_reject_release()"
					dropTrigger = "DROP TRIGGER fixture_fail_release ON audit_events"
				}
				if err := a.DB.Exec(createTrigger).Error; err != nil {
					t.Fatal(err)
				}
				send(a, "POST", path, "", bearer, false, event, 503)
				if start(successor)["assignment"] != nil {
					t.Fatal("failed transaction released the account")
				}
				if err := a.DB.Exec(dropTrigger).Error; err != nil {
					t.Fatal(err)
				}
				receipt := send(a, "POST", path, "", bearer, false, event, 200)
				if receipt["closure_state"] != "RECEIVED" || receipt["business_validation_required"] != false ||
					receipt["dispatch_state"] != "EXECUTION_COMPLETED" || receipt["lease_current"] != false {
					t.Fatalf("unexpected accepted closure: %v", receipt)
				}
				if next := start(successor)["assignment"].(map[string]any); next["execution_id"] != nextExecution || next["fencing_token"] == assigned["fencing_token"] {
					t.Fatal("successor was not assigned under a new fence")
				}
				replay := send(b, "POST", path, "", bearer, false, event, 200)
				if replay["receipt_id"] != receipt["receipt_id"] || replay["duplicate"] != true ||
					replay["closure_state"] != "RECEIVED" || replay["lease_current"] != false {
					t.Fatalf("unexpected replay: %v", replay)
				}
				send(b, "POST", path, "", bearer, false, badEvent, 409)
				post(serviceToken, proof, 409)
				var account AccountLock
				if err := a.DB.Take(&account, "execution_id = ?", nextExecution).Error; err != nil {
					t.Fatal("replay touched the successor account lock", err)
				}
			case "missing":
				receipt := send(a, "POST", path, "", bearer, false, event, 200)
				if receipt["closure_state"] != nil || receipt["business_validation_required"] != true {
					t.Fatalf("unverified completion was treated as closed: %v", receipt)
				}
				a.ClosureVerifier = &testClosureVerifier{ExecutionID: executionID}
				close := send(a, "POST", prefix+"executions/"+executionID+"/closure-evidence", "", bearer, false, map[string]any{
					"resource_id": ready["resource_id"], "resource_generation": ready["resource_generation"],
					"lease_id": assigned["lease_id"], "fencing_token": assigned["fencing_token"], "expected_revision": receipt["execution_revision"],
					"idempotency_key": newID(), "stop_evidence_ref": "stop", "cleanup_evidence_ref": "clean", "cleanup_state": "VERIFIED",
				}, 200)
				a.ClosureVerifier = nil
				if close["closure_state"] != "REVIEW_REQUIRED" {
					t.Fatal("portable closure bypassed P4 validation")
				}
			case "expired":
				if err := a.DB.Model(&Execution{}).Where("id = ?", executionID).Update("lease_expires_at", now().Add(-time.Minute)).Error; err != nil {
					t.Fatal(err)
				}
				post(serviceToken, proof, 409)
				receipt := send(a, "POST", path, "", bearer, false, event, 200)
				if receipt["closure_state"] != nil || receipt["business_validation_required"] != true || receipt["lease_current"] != false {
					t.Fatalf("expired evidence released the account: %v", receipt)
				}
			case "disconnected":
				if err := a.DB.Model(&Resource{}).Where("id = ?", ready["resource_id"]).Update("last_heartbeat", now().Add(-time.Hour)).Error; err != nil {
					t.Fatal(err)
				}
				post(serviceToken, proof, 409)
				send(a, "POST", path, "", bearer, false, event, 409)
			case "signed-out":
				if err := a.DB.Model(&LoginSession{}).Where("session_hash = ?", textHash(firstLogin)).Update("revoked", true).Error; err != nil {
					t.Fatal(err)
				}
				post(serviceToken, proof, 401)
				send(a, "POST", path, "", bearer, false, event, 401)
			}
			if scenario != "accepted" {
				var account AccountLock
				if err := a.DB.Take(&account, "execution_id = ?", executionID).Error; err != nil {
					t.Fatal("unverified or stale completion released the account", err)
				}
			}
		})
	}
}

func portableTestProof(t *testing.T) string {
	t.Helper()
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		t.Fatal(err)
	}
	return base64.RawURLEncoding.EncodeToString(raw)
}
