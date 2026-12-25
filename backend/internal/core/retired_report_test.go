package core

import (
	"bytes"
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// Exercise the file handlers with synthetic P1 identities in memory. The
// public configuration must still reject each of these scopes.
func installFileTestGrants(t *testing.T, a *App, fixture *SharedWorkloadConfig, vault *MemoryVault) {
	t.Helper()
	grants, err := loadWorkspaceGrants(fixture, vault, vault.Values[fixture.VerifierRef])
	if err != nil {
		t.Fatal(err)
	}
	for s, g := range grants {
		if s.module == "P1" {
			if retiredReportApplication(s.application) || (s.application != "fixture-period" && s.application != "fixture-files") {
				t.Fatal("unexpected fixture application")
			}
			candidate := *a.Config.SharedWorkload
			candidate.WorkspaceScopes = []TaskWorkspaceScope{{
				ModuleID: "P1", BrandID: s.brand, ApplicationID: s.application, VerifierRef: "fixture-verifier",
			}}
			if candidate.validateWorkspaceScopes(nil) == nil {
				t.Fatal("unregistered fixture accepted by runtime")
			}
			a.taskWorkspaceGrants[s] = g
		}
	}
}

func postReportAutomation(t *testing.T, a *App, path, actor string, body map[string]any, status int) map[string]any {
	t.Helper()
	if !basePlatformDelivery {
		return mgRequest(t, a, "POST", path, actor, "", body, status)
	}
	checkQueue := unchangedRows[Execution](t, a)
	checkWorkers := unchangedRows[Resource](t, a)
	requireClosedBusinessRoute(t, mgRequest(t, a, "POST", path, actor, "", body, 503))
	checkQueue()
	checkWorkers()
	t.Logf("base public HTTP POST %s: 503 NOT_APPLIED, queue and workers unchanged", path)
	req := httptest.NewRequest("POST", "/api/core/v1"+path, bytes.NewReader(mustJSON(body)))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Synthetic-Identity", actor)
	reply := checkHistoricalHandler(t, a, req, status)
	if status == 403 {
		if strings.HasSuffix(path, "/claims") {
			failure, ok := reply["error"].(map[string]any)
			if !ok || failure["code"] != "PERMISSION_DENIED" || reply["assignment"] != nil {
				t.Fatal("expected the review-only claim policy to deny the worker")
			}
		}
		checkQueue()
		checkWorkers()
	}
	return reply
}

func reportWorkerFixture(t *testing.T, a *App) string {
	t.Helper()
	if !basePlatformDelivery {
		return armReady(t, a)
	}
	// Model an already enrolled service worker. Registration still has to
	// authenticate the service and check its runtime policy and approval.
	res := postReportAutomation(t, a, "/automation/resources", "service", map[string]any{
		"enrollment_approval_ref": "approval", "resource_kind": "SERVER_WORKER", "runtime_version": "1.0.0",
		"capabilities": []string{"report"}, "idempotency_key": newID(),
	}, 201)
	id := res["resource_id"].(string)
	a.Identity.(*SyntheticIdentity).Principals[id] = Principal{Subject: id, Kind: "resource", ResourceID: id, ResourceGeneration: 1}
	mgRequest(t, a, "POST", "/automation/resources/"+id+"/heartbeats", id, "", map[string]any{
		"resource_generation": 1, "expected_revision": 1, "event_id": newID(),
		"runtime_version": "1.0.0", "observed_at": now().Format(time.RFC3339Nano),
	}, 200)
	return id
}

func testRetiredReportAccess(t *testing.T, legacy string) {
	t.Helper()
	a, brand := armSeed(t)
	actions := []string{"view", "execute", "dictionary.read", "file.upload"}
	for _, id := range []string{legacy, strings.ToUpper(legacy)} {
		mgWrite(t, a, "POST", "/applications", map[string]any{"application_id": id, "module_id": "P1", "name": "Fixture", "actions": actions}, 422)
	}
	var count int64
	if err := a.DB.Model(&Application{}).Where("id = ?", legacy).Count(&count).Error; err != nil || count != 0 {
		t.Fatal("retired application was registered", err)
	}
	// Model an earlier installation with a still-active opening and employee grant.
	for _, row := range []any{
		&Application{ID: legacy, ModuleID: "P1", Name: "Former report", Active: true, Actions: actions, Revision: 1},
		&BrandApplication{BrandID: brand, ApplicationID: legacy, Active: true, Revision: 1},
		&Grant{ID: newID(), BrandID: brand, EmployeeID: "user", ModuleID: "P1", ApplicationID: legacy, Actions: actions, Status: "ACTIVE", Epoch: 1, StartsAt: syntheticGrantStart(), Revision: 1},
	} {
		if err := a.DB.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	for _, actor := range []string{"user", "admin"} {
		for _, action := range actions {
			if err := authorize(a.DB, Principal{Kind: "employee", EmployeeID: actor}, brand, "P1", legacy, action); !isAuthorizationDenial(err) {
				t.Fatalf("%s: action %s returned %v", actor, action, err)
			}
		}
		query := "?brand_id=" + brand + "&module_id=P1&application_id=" + legacy
		mgRequest(t, a, "GET", "/me/permissions"+query, actor, "", nil, 403)
		permissions := mgRequest(t, a, "GET", "/me/permissions?brand_id="+brand, actor, "", nil, 200)
		visible, _ := json.Marshal(permissions["permissions"])
		if bytes.Contains(visible, []byte(legacy)) {
			t.Fatal("old permission returned")
		}
		apps := mgRequest(t, a, "GET", "/applications?brand_id="+brand, actor, "", nil, 200)
		data, _ := json.Marshal(apps)
		if bytes.Contains(data, []byte(legacy)) {
			t.Fatal("retired application listed")
		}
	}
	catalog := mgRequest(t, a, "GET", "/applications", "admin", "", nil, 200)
	raw, _ := json.Marshal(catalog)
	if bytes.Contains(raw, []byte(legacy)) {
		t.Fatal("retired application listed in admin catalog")
	}
	opening := "/brands/" + brand + "/applications/" + legacy
	mgWrite(t, a, "PUT", opening, map[string]any{"module_id": "P1", "enabled": true, "expected_revision": 1, "reason": "fixture"}, 403)
	mgWrite(t, a, "PATCH", "/applications/"+legacy, map[string]any{"active": true, "expected_revision": 1, "reason": "fixture"}, 403)
	mgWrite(t, a, "POST", "/employees/user/grants", map[string]any{"brand_id": brand, "module_id": "P1", "application_id": legacy, "actions": actions, "expected_revision": 1, "reason": "fixture"}, 403)
	scope := SharedTaskScope{BrandID: brand, ModuleID: "P1", ApplicationID: legacy, TaskID: "fixture", Report: "daily"}
	if scope.valid() {
		t.Fatal("retired scope can receive a new credential")
	}
	worker := reportWorkerFixture(t, a)
	retired := armBody(brand, "retired")
	retired["application_id"] = legacy
	postReportAutomation(t, a, "/automation/executions", "service", retired, 403)
	if err := a.DB.Model(&Execution{}).Count(&count).Error; err != nil || count != 0 {
		t.Fatal("a rejected execution reached the queue", err)
	}
	// Reproduce a previously authorized job that remained queued during the upgrade.
	postReportAutomation(t, a, "/automation/executions", "service", armBody(brand, "queued"), 202)
	var queued Execution
	if err := a.DB.Take(&queued, "state = ?", "QUEUED").Error; err != nil {
		t.Fatal(err)
	}
	queued.Envelope["application_id"] = legacy
	if err := a.DB.Save(&queued).Error; err != nil {
		t.Fatal(err)
	}
	claim := func(key string, status int) map[string]any {
		return postReportAutomation(t, a, "/automation/resources/"+worker+"/claims", worker,
			map[string]any{"resource_generation": 1, "expected_revision": 2, "idempotency_key": key}, status)
	}
	if err := armReauthorize(a.DB, queued); !isAuthorizationDenial(err) {
		t.Fatal("retired execution passed reauthorization", err)
	}
	if basePlatformDelivery {
		// The base claim handler admits only the resource bound to an
		// approved review. Never call the scheduler below that check.
		claim("old", 403)
	} else if assignment, ok := claim("old", 200)["assignment"]; !ok || assignment != nil {
		t.Fatal("a retired execution was assigned")
	}
	postReportAutomation(t, a, "/automation/executions", "service", armBody(brand, "current"), 202)
	if basePlatformDelivery {
		var current Execution
		if err := a.DB.Take(&current, "id <> ? AND state = ?", queued.ID, "QUEUED").Error; err != nil ||
			mapString(current.Envelope, "task_id") != "task-current" || current.LeaseID != "" || current.Fence != 0 {
			t.Fatal("expected an unclaimed current task", err)
		}
		if err := armReauthorize(a.DB, current); err != nil {
			t.Fatal("current report lost its authorization", err)
		}
		claim("next", 403)
	} else if job := claim("next", 200)["assignment"].(map[string]any); job["task_id"] != "task-current" {
		t.Fatal("an old queue entry displaced an authorized task")
	}
	var saved Execution
	if err := a.DB.Take(&saved, "id = ?", queued.ID).Error; err != nil || saved.State != "QUEUED" ||
		saved.LeaseID != "" || saved.Fence != 0 || saved.Revision != queued.Revision {
		t.Fatal("the old queue entry changed", err)
	}
	mgWrite(t, a, "PUT", opening, map[string]any{"module_id": "P1", "enabled": false, "expected_revision": 1, "reason": "fixture"}, 200)
	mgWrite(t, a, "PATCH", "/applications/"+legacy, map[string]any{"active": false, "expected_revision": 1, "reason": "fixture"}, 200)
}

func TestRetiredReportReceiptReadback(t *testing.T) {
	for _, id := range []string{pairedDailyWorkspaceApp, legacyDailyApp} {
		for _, owner := range []string{"admin", "user"} {
			for _, op := range []string{"file.upload", "execution.display-name.update", "task-notification.create"} {
				t.Run(id+"/"+owner+"/"+op, func(t *testing.T) {
					base, brand := armSeed(t)
					a := appWithReceipts(t, base)
					if err := a.DB.AutoMigrate(&executionDisplayName{}, &TaskNotification{}); err != nil {
						t.Fatal(err)
					}
					actions := []string{"view", "execute", "file.metadata.read", "file.upload"}
					app := Application{ID: id, ModuleID: "P1", Name: "Old", Active: true, Actions: actions, Revision: 1}
					job := Execution{ID: newID(), BrandID: brand, EmployeeID: owner, Envelope: map[string]any{"application_id": id}, Revision: 1}
					receiptReadInsert(t, a.DB, &app, &job,
						&BrandApplication{BrandID: brand, ApplicationID: id, Active: true, Revision: 1},
						&Grant{ID: newID(), BrandID: brand, EmployeeID: owner, ModuleID: app.ModuleID, ApplicationID: id, Actions: actions, Status: "ACTIVE", Epoch: 1, StartsAt: syntheticGrantStart(), Revision: 1})
					row := receiptReadSeed(t, a, 1, owner, receiptCommitted, now())
					row.OperationType, row.ResultType = op, receiptString(receiptResultType(op))
					row.ResultBrandID, row.ResultModuleID, row.ResultApplicationID = &brand, &app.ModuleID, &app.ID
					var expected string
					switch op {
					case "file.upload":
						file := FileRecord{ID: newID(), BrandID: brand, ModuleID: app.ModuleID, ApplicationID: id, Version: 1, StorageKey: "fixture-key", LineageID: "fixture-line"}
						receiptReadInsert(t, a.DB, &file)
						row.ResultID, row.ResultRevision = &file.ID, &file.Version
					case "execution.display-name.update":
						label := executionDisplayName{ExecutionID: job.ID, DisplayName: "Old", Revision: 1}
						receiptReadInsert(t, a.DB, &label)
						row.ResultEmployeeID, row.ResultID, row.ResultRevision = &owner, &job.ID, &label.Revision
						expected = textHash(label.DisplayName)
					case "task-notification.create":
						n := TaskNotification{ID: newID(), ExecutionID: job.ID, EmployeeID: owner, Revision: 1, Status: "PENDING"}
						receiptReadInsert(t, a.DB, &n)
						row.ResultEmployeeID, row.ResultID, row.ResultRevision = &owner, &n.ID, &n.Revision
						expected = n.Status
					}
					// Reconstruct the evidence captured while the old application was still available.
					raw, err := json.Marshal(operationReadbackEvidence{PolicyVersion: 1, OperationType: op, EmployeeID: owner,
						Result: receiptResultReference(row), EmployeeRevision: 1, BrandEpoch: 1, PermissionReference: "former-access", QualifiedAt: now(), ExpectedState: expected})
					if err != nil {
						t.Fatal(err)
					}
					row.ReadbackEvidence = receiptString(string(raw))
					if _, ok := originalReadbackEvidence(row, receiptResultReference(row)); !ok {
						t.Fatal("fixture lacks historical readback")
					}
					receiptReadInsert(t, a.DB, &row, &OperationEmployeeGate{EmployeeID: owner, OperationIDHash: &row.OperationIDHash, Generation: row.Generation})
					const list = "/api/core/v1/operations"
					path := list + "/" + row.OperationID
					page := receiptTestDecode[operationReceiptPage](t, receiptReadRequest(a, owner, "GET", list, ""), 200)
					if len(page.Items) != 1 || page.Items[0].OperationID != row.OperationID {
						t.Fatal("missing receipt")
					}
					detail := receiptTestDecode[operationReceiptView](t, receiptReadRequest(a, owner, "GET", path, ""), 200)
					for _, view := range []operationReceiptView{page.Items[0], detail} {
						if view.ResultRef != nil || view.AvailableAcknowledgementMode != nil {
							t.Fatal("retired resource exposed or marked as a personal revocation")
						}
					}
					for _, mode := range []string{receiptObjectVerified, receiptOutcomeAcknowledged} {
						requireReceiptHTTP(t, receiptReadRequest(a, owner, "PUT", path+"/acknowledgement", `{"mode":"`+mode+`"}`), 409, "ACKNOWLEDGEMENT_MODE_NOT_ALLOWED")
					}
					var gate OperationEmployeeGate
					var saved OperationReceipt
					if err := a.DB.First(&gate, "employee_id = ?", owner).Error; err != nil || receiptValue(gate.OperationIDHash) != row.OperationIDHash {
						t.Fatal("gate changed", err)
					}
					if err := a.DB.First(&saved, "operation_id_hash = ?", row.OperationIDHash).Error; err != nil || saved.AcknowledgementState != receiptUnacknowledged || saved.State != receiptCommitted {
						t.Fatal("receipt changed", err)
					}
				})
			}
		}
	}
}

func TestRetiredReportAdminCanVerifyOnlyOwnPendingApplication(t *testing.T) {
	base, brand := armSeed(t)
	identity := base.Identity.(*SyntheticIdentity)
	identity.Principals["peer"] = Principal{Subject: "peer", Kind: "employee", EmployeeID: "peer"}
	a := appWithReceipts(t, base)
	const id = pairedDailyWorkspaceApp
	receiptReadInsert(t, a.DB,
		&Employee{ID: "peer", Name: "Peer", Status: "ACTIVE", Superadmin: true, Revision: 1},
		&Application{ID: id, ModuleID: "P1", Active: true, Actions: []string{"view"}, Revision: 1},
		&Application{ID: legacyDailyApp, ModuleID: "P1", Active: true, Actions: []string{"view"}, Revision: 1})
	const prefix = "/api/core/v1/"
	const apps = prefix + "applications"
	check := func(actor, path string, visible bool) {
		t.Helper()
		resp := receiptHTTP(a, "GET", path, actor, "", "", "")
		requireReceiptHTTP(t, resp, 200, "")
		if strings.Contains(resp.Body.String(), id) != visible || strings.Contains(resp.Body.String(), legacyDailyApp) {
			t.Fatal("wrong catalog visibility", actor, path)
		}
		if visible {
			requireReceiptHTTP(t, resp, 200, `"revision":2`)
		}
	}
	check("admin", apps, false)
	requireReceiptHTTP(t, receiptHTTP(a, "PATCH", apps+"/"+id, "admin", testReceiptID, testReceiptKey,
		`{"active":false,"expected_revision":1,"reason":"retire"}`), 200, id)
	check("admin", apps, true)
	check("peer", apps, false)
	check("admin", apps+"?brand_id="+brand, false)
	path := prefix + "operations/" + testReceiptID
	requireReceiptHTTP(t, receiptReadRequest(a, "admin", "GET", path, ""), 200, receiptObjectVerified)
	requireReceiptHTTP(t, receiptReadRequest(a, "admin", "PUT", path+"/acknowledgement", `{"mode":"OBJECT_VERIFIED"}`), 200, "OBJECT_READBACK_VERIFIED")
	check("admin", apps, false)
	requireReceiptHTTP(t, receiptHTTP(a, "POST", prefix+"employees", "admin", testReceiptID2, testReceiptKey2, `{"name":"Synthetic receipt"}`), 201, "employee_id")
}
