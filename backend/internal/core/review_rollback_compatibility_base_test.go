//go:build baseplatform

package core

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"
)

// This is an in-memory compatibility candidate, not a deployed rollback. The
// existing release list alone is changed; no schema/record is downgraded.
func TestReviewRollbackCompatibleLedgerAndClosedAdmission(t *testing.T) {
	for _, brand := range []string{"11111111111111111111111111111111", "22222222222222222222222222222222"} {
		t.Run(brand, func(t *testing.T) {
			f := newReleasedReviewFixture(t, brand)
			db := f.a.DB
			if err := MigrateWorkflowTemplates(db); err != nil {
				t.Fatal(err)
			}
			legacy := workflowTemplate{ID: "legacy-template", Owner: "user", Visibility: "personal", BrandID: brand, ModuleID: "P4", ApplicationID: "p4-paired-review", Name: "原有合成模板", Description: "preserve", Revision: 1, CreatedAt: now()}
			if err := db.Create(&legacy).Error; err != nil {
				t.Fatal(err)
			}
			if err := MigrateWorkflowTemplatePresets(db); err != nil {
				t.Fatal(err)
			}
			// Existing synthetic login and scope permissions are reused, not bypassed.
			call := func(a *App, method, path, login, token, key string, body any) *httptest.ResponseRecorder {
				req := httptest.NewRequest(method, "/api/core/v1"+path, bytes.NewReader(mustJSON(body)))
				if login != "" {
					req.AddCookie(&http.Cookie{Name: sessionCookie, Value: login})
					req.AddCookie(&http.Cookie{Name: csrfCookie, Value: "fixture-csrf"})
					req.Header.Set("Origin", a.Config.PublicOrigin)
					req.Header.Set("X-CSRF-Token", "fixture-csrf")
				}
				if token != "" {
					req.Header.Set("Authorization", "Bearer "+token)
				}
				if key != "" {
					req.Header.Set("Idempotency-Key", key)
				}
				w := httptest.NewRecorder()
				a.ServeHTTP(w, req)
				return w
			}
			decode := func(w *httptest.ResponseRecorder, status int) map[string]any {
				t.Helper()
				if w.Code != status {
					t.Fatalf("status %d want %d: %s", w.Code, status, w.Body)
				}
				var out map[string]any
				if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
					t.Fatal(err)
				}
				return out
			}
			body := presetBody()
			body["brand_id"] = brand
			template := decode(call(f.a, "POST", "/me/workflow-templates", f.login, "", "rollback-template", body), 200)
			historyID := f.queue(t, "historical-read")
			var row serviceTaskWorkspace
			if err := db.Take(&row, "task_id = ?", "historical-read").Error; err != nil {
				t.Fatal(err)
			}
			var summary map[string]any
			_ = json.Unmarshal([]byte(row.Summary), &summary)
			summary["state"], summary["review_outcome"], summary["execution_id"] = "COMPLETED", "PASS", historyID
			summary["review_result"] = resultFixtureFile(t, "public_review_result_pass_v1.json")
			if err := db.Model(&row).Updates(map[string]any{"summary": string(mustJSON(summary)), "payload": string(mustJSON(map[string]any{"task": summary, "archive": map[string]any{}}))}).Error; err != nil {
				t.Fatal(err)
			}
			// A preexisting completed fixture stays completed; the in-flight task below
			// must never inherit its closure merely because admission has been closed.
			if err := db.Model(&Execution{}).Where("id = ?", historyID).Updates(map[string]any{"state": "EXECUTION_COMPLETED", "closure_state": "RECEIVED"}).Error; err != nil {
				t.Fatal(err)
			}
			access := f.send(t, "POST", "/service-credentials", "", f.workload, f.scope("historical-read"), 200)["access_token"].(string)
			uploaded := map[string]map[string]any{}
			for _, role := range []string{"original", "result"} {
				content := role + "-synthetic-bytes"
				uploaded[role] = archiveTestRequest(t, f.a, "PUT", "/service-file-uploads/rollback-"+role, access, strings.NewReader(content), map[string]string{"Content-Type": "application/octet-stream", "Content-Disposition": "attachment; filename=synthetic.xlsx", "X-File-Role": role, "X-File-SHA256": textHash(content), "X-File-Size": strconv.Itoa(len(content))}, 201)
			}
			runningID := f.queue(t, "inflight-read")
			proof := portableTestProof(t)
			f.send(t, "POST", "/automation/my-review-session-grants", f.login, "", map[string]any{"brand_id": brand, "application_id": "p4-paired-review", "task_id": "inflight-read", "code_challenge": reviewProofDigest(proof)}, 200)
			grant := f.send(t, "POST", "/automation/review-session-grants/redeem", "", "", map[string]any{"code_verifier": proof}, 200)
			resource, device := grant["resource_id"].(string), grant["device_bearer"].(string)
			resourcePath := "/automation/resources/" + resource
			res := f.send(t, "GET", resourcePath, "", device, nil, 200)
			hb := f.send(t, "POST", resourcePath+"/heartbeats", "", device, map[string]any{"resource_generation": 1, "expected_revision": res["revision"], "event_id": newID(), "runtime_version": "1.0.0", "observed_at": now().Format(time.RFC3339Nano)}, 200)
			assignment := f.send(t, "POST", resourcePath+"/claims", "", device, map[string]any{"resource_generation": 1, "expected_revision": hb["revision"], "idempotency_key": newID()}, 200)["assignment"].(map[string]any)
			if assignment["execution_id"] != runningID {
				t.Fatal(assignment)
			}
			var runningBefore Execution
			if err := db.Take(&runningBefore, "id = ?", runningID).Error; err != nil {
				t.Fatal(err)
			}
			pending := receiptReadSeed(t, f.a, 701, "user", receiptPending, now())
			unknown := receiptReadSeed(t, f.a, 702, "user", receiptUnknown, now())
			receiptReadInsert(t, db, &pending, &unknown)
			if err := audit(db, Principal{Kind: "employee", EmployeeID: "user"}, "execution.display-name.update", brand, "p4-paired-review", "success", map[string]any{"execution_id": historyID}); err != nil {
				t.Fatal(err)
			}
			var ledgerBefore []SchemaMigration
			if err := db.Order("version").Find(&ledgerBefore).Error; err != nil {
				t.Fatal(err)
			}
			var legacyBefore workflowTemplate
			if err := db.Select(workflowTemplateColumns).Take(&legacyBefore, "id = ?", legacy.ID).Error; err != nil {
				t.Fatal(err)
			}
			config := f.a.Config
			config.ReleasedReviewScopes = nil
			config.OperationReceipts = true
			if err := checkDeploymentSchema(config, db, false); err != nil {
				t.Fatal("current schema gate rejected upgraded ledger", err)
			}
			closed, err := NewApp(config, db, f.a.Vault, nil)
			if err != nil {
				t.Fatal("current Core rejected compatible upgraded ledger", err)
			}
			f.a = closed
			t.Run("new_admission_closed", func(t *testing.T) {
				f.send(t, "POST", f.workspacePath(), "", f.workspace, f.workspaceRequest("must-not-create"), 503)
				f.send(t, "POST", "/automation/my-review-executions", f.login, "", f.envelope("historical-read"), 503)
				f.send(t, "POST", resourcePath+"/claims", "", device, map[string]any{"resource_generation": 1, "expected_revision": hb["revision"], "idempotency_key": newID()}, 503)
				var count int64
				if err := db.Model(&serviceTaskWorkspace{}).Where("task_id = ?", "must-not-create").Count(&count).Error; err != nil || count != 0 {
					t.Fatal("closed admission wrote a task", count, err)
				}
			})
			t.Run("authorized_history_and_files", func(t *testing.T) {
				history := f.send(t, "GET", "/me/review-collections/historical-read?brand_id="+brand+"&application_id="+"p4-paired-review", f.login, "", nil, 200)
				if history["task_id"] != "historical-read" || history["review_outcome"] != "PASS" || history["review_result"].(map[string]any)["source_state"] != "AVAILABLE" {
					t.Fatal(history)
				}
				f.send(t, "GET", f.workspacePath()+"/historical-read", "", f.workspace, nil, 200)
				f.send(t, "GET", "/me/platform-tasks/"+historyID, f.login, "", nil, 200)
				f.send(t, "GET", "/me/platform-tasks/"+runningID, f.login, "", nil, 200)
				original := call(closed, "GET", "/service-file-uploads/rollback-original/content", "", access, "", nil)
				if original.Code != 200 || original.Body.String() != "original-synthetic-bytes" {
					t.Fatalf("original content unavailable: %d %s", original.Code, original.Body)
				}
				for role, metadata := range uploaded {
					fid := metadata["file_id"].(string)
					authorization := decode(call(closed, "POST", "/files/"+fid+"/access-authorizations", f.login, "", "download-"+role, map[string]any{"brand_id": brand, "operation": "DOWNLOAD", "reason": "fixture"}), 201)
					content := call(closed, "GET", "/files/"+fid+"/content?brand_id="+brand+"&authorization_id="+authorization["authorization_id"].(string), f.login, "", "", nil)
					if content.Code != 200 || content.Body.String() != role+"-synthetic-bytes" {
						t.Fatalf("%s readback unavailable: %d %s", role, content.Code, content.Body)
					}
					decode(call(closed, "GET", "/files/"+fid+"/content?brand_id="+brand+"&authorization_id="+authorization["authorization_id"].(string), "", "", "", nil), 401)
				}
			})
			t.Run("templates_receipts_and_audit", func(t *testing.T) {
				old := f.send(t, "GET", "/me/workflow-templates/"+legacy.ID, f.login, "", nil, 200)
				current := f.send(t, "GET", "/me/workflow-templates/"+template["template_id"].(string), f.login, "", nil, 200)
				if old["name"] != legacy.Name || old["preset"] != nil || digest(current["preset"]) != digest(body["preset"]) {
					t.Fatal(old, current)
				}
				for _, receipt := range []OperationReceipt{pending, unknown} {
					got := f.send(t, "GET", "/operations/"+receipt.OperationID, f.login, "", nil, 200)
					if got["state"] != receipt.State || got["acknowledgement_state"] != receiptUnacknowledged {
						t.Fatal(got)
					}
				}
				adminLogin := portableTestProof(t)
				if err := db.Create(&LoginSession{SessionHash: textHash(adminLogin), CSRFHash: textHash("fixture-csrf"), EmployeeID: "admin", Active: true, ExpiresAt: now().Add(time.Hour)}).Error; err != nil {
					t.Fatal(err)
				}
				events := f.send(t, "GET", "/audit-events?brand_id="+brand+"&actor_id=user&application_id="+"p4-paired-review", adminLogin, "", nil, 200)
				if len(events["items"].([]any)) == 0 {
					t.Fatal("authorized audit disappeared")
				}
				f.send(t, "GET", "/audit-events?brand_id="+brand, f.login, "", nil, 403)
			})
			t.Run("inflight_is_not_falsely_stopped", func(t *testing.T) {
				var after Execution
				if err := db.Take(&after, "id = ?", runningID).Error; err != nil {
					t.Fatal(err)
				}
				if digest(after) != digest(runningBefore) || after.LeaseID == "" || after.ClosureState == "RECEIVED" {
					t.Fatal("closing admission changed in-flight/stop evidence", after)
				}
				renew := map[string]any{"resource_id": resource, "resource_generation": 1, "lease_id": assignment["lease_id"], "fencing_token": assignment["fencing_token"], "expected_revision": after.Revision, "idempotency_key": newID()}
				response := call(closed, "POST", "/automation/executions/"+runningID+"/lease-renewals", "", device, "", renew)
				expected := 404
				if brand == "22222222222222222222222222222222" {
					expected = 503
				}
				decode(response, expected)
				var unchanged Execution
				if err := db.Take(&unchanged, "id = ?", runningID).Error; err != nil || digest(unchanged) != digest(runningBefore) {
					t.Fatal("failed renewal changed in-flight task or stop evidence", err)
				}
				t.Logf("LOCAL_ONLY_DRAIN_GAP: released scopes empty leaves live lease/state unchanged but existing device renewal is rejected with %d; a safe switch requires independently proven drain/stop, not merely closing admission", response.Code)
			})
			var ledgerAfter []SchemaMigration
			var legacyAfter workflowTemplate
			if err := db.Order("version").Find(&ledgerAfter).Error; err != nil {
				t.Fatal(err)
			}
			if err := db.Select(workflowTemplateColumns).Take(&legacyAfter, "id = ?", legacy.ID).Error; err != nil {
				t.Fatal(err)
			}
			if digest(ledgerAfter) != digest(ledgerBefore) || digest(legacyAfter) != digest(legacyBefore) {
				t.Fatal("rollback candidate changed ledger or legacy template")
			}
			var count int64
			if err := db.Model(&SchemaMigration{}).Where("version = ?", workflowTemplatePresetSchema).Count(&count).Error; err != nil || count != 1 {
				t.Fatal("0026 ledger not preserved", count, err)
			}
			t.Log("LOCAL_ONLY: current Core recognizes 0026, closes new admission and preserves authorized reads; not a deployed rollback, not a proved live-task drain")
		})
	}
}
