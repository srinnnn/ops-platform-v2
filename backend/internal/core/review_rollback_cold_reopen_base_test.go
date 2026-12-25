//go:build baseplatform

package core

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"
)

// Only the existing synthetic fixture is copied to an owned file database.
// Every compatibility read below uses a new SQL pool and App after Close.
// This is not an old executable, PostgreSQL, a live-task drain, or SIT proof.
func TestReviewRollbackFileSQLiteColdReopenPreservesHistory(t *testing.T) {
	for _, brand := range []string{"11111111111111111111111111111111", "22222222222222222222222222222222"} {
		t.Run(brand, func(t *testing.T) {
			f := newReleasedReviewFixture(t, brand)
			if err := MigrateWorkflowTemplates(f.a.DB); err != nil {
				t.Fatal(err)
			}
			legacy := workflowTemplate{ID: "cold-legacy", Owner: "user", Visibility: "personal", BrandID: brand,
				ModuleID: "P4", ApplicationID: "p4-paired-review", Name: "合成历史模板", Revision: 3, CreatedAt: now()}
			if err := f.a.DB.Create(&legacy).Error; err != nil {
				t.Fatal(err)
			}
			var legacyBefore workflowTemplate
			if err := f.a.DB.Select(workflowTemplateColumns).Take(&legacyBefore, "id = ?", legacy.ID).Error; err != nil {
				t.Fatal(err)
			}
			var priorLedger []SchemaMigration
			if err := f.a.DB.Order("version").Find(&priorLedger).Error; err != nil {
				t.Fatal(err)
			}
			for _, row := range priorLedger {
				if row.Version == employeeDeviceBindingSchema || row.Version == workflowTemplatePresetSchema {
					t.Fatal("upgrade fixture must precede 0025/0026", row.Version)
				}
			}
			cfg, vault := f.a.Config, f.a.Vault
			cfg.DatabaseDSN = filepath.Join(t.TempDir(), "owned-rollback.sqlite")
			cfg.OperationReceipts = true
			if err := f.a.DB.Exec("VACUUM INTO ?", cfg.DatabaseDSN).Error; err != nil {
				t.Fatal(err)
			}
			// Reuse the fixture's vault/NAS, never another environment or database.
			reopen := func() {
				t.Helper()
				previous, err := f.a.DB.DB()
				if err != nil {
					t.Fatal(err)
				}
				if err := previous.Close(); err != nil || previous.Ping() == nil {
					t.Fatal("previous SQL pool did not close", err)
				}
				db, err := OpenDB(cfg, vault)
				if err != nil {
					t.Fatal(err)
				}
				pool, _ := db.DB()
				if pool == previous {
					t.Fatal("cold reopen reused the previous SQL pool")
				}
				t.Cleanup(func() { _ = pool.Close() })
				if err := checkDeploymentSchema(cfg, db, false); err != nil {
					t.Fatal("compatible schema gate", err)
				}
				a, err := NewApp(cfg, db, vault, nil)
				if err != nil {
					t.Fatal(err)
				}
				f.a = a
			}
			reopen()
			for i := 0; i < 2; i++ {
				for _, migrate := range []func() error{
					func() error { return MigrateEmployeeDeviceBindings(f.a.DB) },
					func() error { return MigrateWorkflowTemplatePresets(f.a.DB) },
				} {
					if err := migrate(); err != nil {
						t.Fatal(err)
					}
				}
			}
			var ledger []SchemaMigration
			if err := f.a.DB.Order("version").Find(&ledger).Error; err != nil || len(ledger) != len(priorLedger)+2 {
				t.Fatal("explicit additive upgrade ledger", err, ledger)
			}
			for _, before := range priorLedger {
				var after SchemaMigration
				if err := f.a.DB.Take(&after, "version = ?", before.Version).Error; err != nil || !reflect.DeepEqual(after, before) {
					t.Fatal("upgrade rewrote original ledger", before.Version, err)
				}
			}
			request := func(method, path, login, bearer, key string, body any) *httptest.ResponseRecorder {
				r := httptest.NewRequest(method, "/api/core/v1"+path, bytes.NewReader(mustJSON(body)))
				if login != "" {
					r.AddCookie(&http.Cookie{Name: sessionCookie, Value: login})
					r.AddCookie(&http.Cookie{Name: csrfCookie, Value: "fixture-csrf"})
					r.Header.Set("Origin", cfg.PublicOrigin)
					r.Header.Set("X-CSRF-Token", "fixture-csrf")
				}
				if bearer != "" {
					r.Header.Set("Authorization", "Bearer "+bearer)
				}
				if key != "" {
					r.Header.Set("Idempotency-Key", key)
				}
				w := httptest.NewRecorder()
				f.a.ServeHTTP(w, r)
				return w
			}
			body := presetBody()
			body["brand_id"] = brand
			body["preset"].(map[string]any)["parameters"].(map[string]any)["baseline_sheet"] = nil
			template := receiptTestDecode[map[string]any](t, request("POST", "/me/workflow-templates", f.login, "", "cold-template", body), 200)
			completedID := f.queue(t, "cold-completed")
			unknownID := f.queue(t, "cold-unknown")
			for task, state := range map[string]string{"cold-completed": "COMPLETED", "cold-unknown": "UNKNOWN"} {
				var row serviceTaskWorkspace
				if err := f.a.DB.Take(&row, "task_id = ?", task).Error; err != nil {
					t.Fatal(err)
				}
				var summary map[string]any
				if err := json.Unmarshal([]byte(row.Summary), &summary); err != nil {
					t.Fatal(err)
				}
				eid, outcome, executionState, closure := unknownID, "UNKNOWN", "UNKNOWN", "PENDING"
				if task == "cold-completed" {
					eid, outcome, executionState, closure = completedID, "PASS", "EXECUTION_COMPLETED", "RECEIVED"
					summary["review_result"] = resultFixtureFile(t, "public_review_result_pass_v1.json")
				}
				summary["state"], summary["review_outcome"], summary["execution_id"] = state, outcome, eid
				if err := f.a.DB.Model(&row).Updates(map[string]any{"summary": string(mustJSON(summary)), "payload": string(mustJSON(map[string]any{"task": summary, "archive": map[string]any{}}))}).Error; err != nil {
					t.Fatal(err)
				}
				if err := f.a.DB.Model(&Execution{}).Where("id = ?", eid).Updates(map[string]any{"state": executionState, "closure_state": closure}).Error; err != nil {
					t.Fatal(err)
				}
			}
			access := f.send(t, "POST", "/service-credentials", "", f.workload, f.scope("cold-completed"), 200)["access_token"].(string)
			files := map[string]string{}
			for _, role := range []string{"original", "result"} {
				content := role + "-persistent-synthetic-bytes"
				meta := archiveTestRequest(t, f.a, "PUT", "/service-file-uploads/cold-"+role, access, strings.NewReader(content), map[string]string{
					"Content-Type": "application/octet-stream", "Content-Disposition": "attachment; filename=synthetic.xlsx", "X-File-Role": role,
					"X-File-SHA256": textHash(content), "X-File-Size": strconv.Itoa(len(content)),
				}, 201)
				files[role] = meta["file_id"].(string)
			}
			runningID := f.queue(t, "cold-inflight")
			proof := portableTestProof(t)
			f.send(t, "POST", "/automation/my-review-session-grants", f.login, "", map[string]any{"brand_id": brand, "application_id": "p4-paired-review", "task_id": "cold-inflight", "code_challenge": reviewProofDigest(proof)}, 200)
			grant := f.send(t, "POST", "/automation/review-session-grants/redeem", "", "", map[string]any{"code_verifier": proof}, 200)
			resourcePath, device := "/automation/resources/"+grant["resource_id"].(string), grant["device_bearer"].(string)
			resource := f.send(t, "GET", resourcePath, "", device, nil, 200)
			hb := f.send(t, "POST", resourcePath+"/heartbeats", "", device, map[string]any{"resource_generation": 1, "expected_revision": resource["revision"], "event_id": newID(), "runtime_version": "1.0.0", "observed_at": now().Format(time.RFC3339Nano)}, 200)
			assignment := f.send(t, "POST", resourcePath+"/claims", "", device, map[string]any{"resource_generation": 1, "expected_revision": hb["revision"], "idempotency_key": newID()}, 200)["assignment"].(map[string]any)
			if assignment["execution_id"] != runningID {
				t.Fatal("wrong task claimed", assignment)
			}
			pending := receiptReadSeed(t, f.a, 801, "user", receiptPending, now())
			unknown := receiptReadSeed(t, f.a, 802, "user", receiptUnknown, now())
			receiptReadInsert(t, f.a.DB, &pending, &unknown)
			if err := audit(f.a.DB, Principal{Kind: "employee", EmployeeID: "user"}, "execution.display-name.update", brand, "p4-paired-review", "success", map[string]any{"execution_id": completedID}); err != nil {
				t.Fatal(err)
			}
			adminLogin := portableTestProof(t)
			if err := f.a.DB.Create(&LoginSession{SessionHash: textHash(adminLogin), CSRFHash: textHash("fixture-csrf"), EmployeeID: "admin", Active: true, ExpiresAt: now().Add(time.Hour)}).Error; err != nil {
				t.Fatal(err)
			}
			var executions []Execution
			var auditBefore []AuditEvent
			if err := f.a.DB.Order("id").Find(&executions).Error; err != nil {
				t.Fatal(err)
			}
			if err := f.a.DB.Order("id").Find(&auditBefore).Error; err != nil {
				t.Fatal(err)
			}
			var liveRevision int64
			for _, execution := range executions {
				if execution.ID == runningID {
					if execution.LeaseID == "" || execution.ClosureState == "RECEIVED" || execution.State == "EXECUTION_COMPLETED" {
						t.Fatal("fixture did not create a real in-flight lease", execution)
					}
					liveRevision = execution.Revision
				}
			}
			if liveRevision < 1 {
				t.Fatal("in-flight execution missing")
			}
			var workspacesBefore []serviceTaskWorkspace
			var receiptsBefore []OperationReceipt
			if err := f.a.DB.Order("task_key").Find(&workspacesBefore).Error; err != nil {
				t.Fatal(err)
			}
			if err := f.a.DB.Order("operation_id").Where("operation_id IN ?", []string{pending.OperationID, unknown.OperationID}).Find(&receiptsBefore).Error; err != nil || len(receiptsBefore) != 2 {
				t.Fatal("receipt baseline", err)
			}
			cfg.ReleasedReviewScopes = nil
			for cold := 1; cold <= 2; cold++ {
				reopen()
				var afterLedger []SchemaMigration
				var afterExecutions []Execution
				var afterLegacy workflowTemplate
				for _, err := range []error{f.a.DB.Order("version").Find(&afterLedger).Error,
					f.a.DB.Order("id").Find(&afterExecutions).Error,
					f.a.DB.Select(workflowTemplateColumns).Take(&afterLegacy, "id = ?", legacy.ID).Error} {
					if err != nil {
						t.Fatal(err)
					}
				}
				if !reflect.DeepEqual(afterLedger, ledger) || !reflect.DeepEqual(afterExecutions, executions) || !reflect.DeepEqual(afterLegacy, legacyBefore) {
					t.Fatal("cold reopen changed schema/history/lease/legacy template", cold)
				}
				for _, before := range auditBefore {
					var after AuditEvent
					if err := f.a.DB.Take(&after, "id = ?", before.ID).Error; err != nil || !reflect.DeepEqual(after, before) {
						t.Fatal("original audit record changed", before.ID, err)
					}
				}
				var workspacesAfter []serviceTaskWorkspace
				var receiptsAfter []OperationReceipt
				if err := f.a.DB.Order("task_key").Find(&workspacesAfter).Error; err != nil {
					t.Fatal(err)
				}
				if err := f.a.DB.Order("operation_id").Where("operation_id IN ?", []string{pending.OperationID, unknown.OperationID}).Find(&receiptsAfter).Error; err != nil {
					t.Fatal(err)
				}
				if !reflect.DeepEqual(workspacesAfter, workspacesBefore) || !reflect.DeepEqual(receiptsAfter, receiptsBefore) {
					t.Fatal("cold reopen changed original payloads/summaries or unresolved receipt rows")
				}
				old := f.send(t, "GET", "/me/workflow-templates/"+legacy.ID, f.login, "", nil, 200)
				current := f.send(t, "GET", "/me/workflow-templates/"+template["template_id"].(string), f.login, "", nil, 200)
				found := f.send(t, "GET", "/me/workflow-template-submissions/cold-template", f.login, "", nil, 200)
				if old["preset"] != nil || digest(current["preset"]) != digest(body["preset"]) || found["status"] != "FOUND" || found["template"].(map[string]any)["template_id"] != template["template_id"] {
					t.Fatal("template or original submission recovery changed", old, current, found)
				}
				for _, receipt := range []OperationReceipt{pending, unknown} {
					got := f.send(t, "GET", "/operations/"+receipt.OperationID, f.login, "", nil, 200)
					if got["state"] != receipt.State || got["acknowledgement_state"] != receiptUnacknowledged {
						t.Fatal("unresolved receipt lost or falsely acknowledged", got)
					}
				}
				for _, id := range []string{completedID, unknownID, runningID} {
					f.send(t, "GET", "/me/platform-tasks/"+id, f.login, "", nil, 200)
				}
				history := f.send(t, "GET", reviewCollectionPath(false, brand, "cold-completed"), f.login, "", nil, 200)
				if history["state"] != "COMPLETED" || history["review_outcome"] != "PASS" {
					t.Fatal("completed history changed", history)
				}
				for role, fid := range files {
					authorization := receiptTestDecode[map[string]any](t, request("POST", "/files/"+fid+"/access-authorizations", f.login, "", "cold-download-"+role, map[string]any{"brand_id": brand, "operation": "DOWNLOAD", "reason": "synthetic cold reopen"}), 201)
					path := "/files/" + fid + "/content?brand_id=" + brand + "&authorization_id=" + authorization["authorization_id"].(string)
					content := request("GET", path, f.login, "", "", nil)
					if content.Code != 200 || content.Body.String() != role+"-persistent-synthetic-bytes" {
						t.Fatal("authorized file bytes lost", role, content.Code)
					}
					if request("GET", path, "", "", "", nil).Code != 401 {
						t.Fatal("file became public")
					}
				}
				events := f.send(t, "GET", "/audit-events?brand_id="+brand+"&actor_id=user&application_id="+"p4-paired-review", adminLogin, "", nil, 200)
				if len(events["items"].([]any)) == 0 {
					t.Fatal("authorized audit read lost")
				}
				f.send(t, "GET", "/audit-events?brand_id="+brand, f.login, "", nil, 403)
				f.send(t, "POST", f.workspacePath(), "", f.workspace, f.workspaceRequest("cold-must-not-create"), 503)
				f.send(t, "POST", "/automation/my-review-executions", f.login, "", f.envelope("cold-completed"), 503)
				f.send(t, "POST", resourcePath+"/claims", "", device, map[string]any{"resource_generation": 1, "expected_revision": hb["revision"], "idempotency_key": newID()}, 503)
				var forbidden int64
				if err := f.a.DB.Model(&serviceTaskWorkspace{}).Where("task_id = ?", "cold-must-not-create").Count(&forbidden).Error; err != nil || forbidden != 0 {
					t.Fatal("closed candidate created task", forbidden, err)
				}
				renew := map[string]any{"resource_id": grant["resource_id"], "resource_generation": 1, "lease_id": assignment["lease_id"], "fencing_token": assignment["fencing_token"], "expected_revision": liveRevision, "idempotency_key": newID()}
				expected := 404
				if brand == "22222222222222222222222222222222" {
					expected = 503
				}
				receiptTestDecode[map[string]any](t, request("POST", "/automation/executions/"+runningID+"/lease-renewals", "", device, "", renew), expected)
				if err := f.a.DB.Order("id").Find(&afterExecutions).Error; err != nil || !reflect.DeepEqual(afterExecutions, executions) {
					t.Fatal("failed admission/renewal rewrote history or stop evidence", err)
				}
				t.Logf("LOCAL_FILE_SQLITE_COLD_REOPEN=%d: 0025/0026 ledger, templates/null, original-key recovery, complete/UNKNOWN/live lease, file bytes, unresolved receipts, and audit preserved; new admission closed; existing renewal still %d, not a proved drain", cold, expected)
			}
		})
	}
}
