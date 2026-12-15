package core

import (
	"encoding/json"
	"net/url"
	"strings"
	"testing"
	"time"
)

func seedReviewCollection(t *testing.T, application string) (*App, workspaceScope) {
	t.Helper()
	a := testApp(t)
	brand := mgSeed(t, a)
	mgWrite(t, a, "POST", "/applications", map[string]any{"application_id": application, "module_id": "P4", "name": "合成复查", "actions": []string{"view", "execute"}}, 201)
	mgWrite(t, a, "PUT", "/brands/"+brand+"/applications/"+application, map[string]any{"module_id": "P4", "enabled": true, "expected_revision": 0, "reason": "fixture"}, 200)
	if err := MigrateTaskBindings(a.DB); err != nil {
		t.Fatal(err)
	}
	if err := MigrateTaskWorkspaces(a.DB); err != nil {
		t.Fatal(err)
	}
	s := workspaceScope{service: "fixture", module: "P4", app: application, brand: brand}
	a.Config.SharedWorkload = &SharedWorkloadConfig{ServiceID: s.service, ReviewPilots: []ReviewPilotScope{{brand, application}}}
	if application == "synthetic-rapido" {
		a.Config.SharedWorkload.RapidoCollection = &ReviewPilotScope{brand, application}
	}
	a.taskWorkspaceGrants = map[taskWorkspaceScopeKey]taskWorkspaceGrant{{"P4", application, brand}: {verifier: textHash("fixture")}}
	a.SharedTaskTrust = &persistedTaskTrust{db: a.DB, service: s.service}
	return a, s
}
func reviewFixture(id string, s workspaceScope) reviewCollectionPublic {
	yes := true
	count := int64(4)
	ms := int64(23)
	at := now().Add(-time.Hour)
	tool := "bape"
	if s.app == "p4-columbia-review" {
		tool = "columbia"
	}
	if s.app == "synthetic-rapido" || s.app == "p4-rapido-review" {
		tool = "rapido"
	}
	return reviewCollectionPublic{Version: reviewCollectionVersion, Identity: reviewCollectionIdentity{id, "user", s.brand, s.app, "synthetic-shop", tool, "price"}, State: "COMPLETED", CreatedAt: &at, UpdatedAt: &at, StandardSHA256: textHash("standard"), CaptureSHA256: textHash("capture"), Collection: &reviewCollectionCapture{State: "COMPLETE", Complete: &yes, RecordCount: &count}, ReviewResult: &reviewCollectionResult{Producer: "FUNCTIONS", Complete: true, Outcome: "PASS", ResultSHA256: textHash("result"), StandardSHA256: textHash("standard"), CaptureSHA256: textHash("capture")}, Timing: reviewCollectionTiming{ExecutionMs: &ms}, ExecutionFinishedAt: &at}
}
func addReviewFixture(t *testing.T, a *App, s workspaceScope, id string, data reviewCollectionPublic, bound bool) {
	t.Helper()
	raw, _ := json.Marshal(data)
	row := serviceTaskWorkspace{TaskID: id, EmployeeID: "user", TaskKey: s.key("task", id), OwnerKey: id, EmployeeScope: s.key("employee", "user"), CreationNonce: newID(), IdempotencyKey: id, RequestSHA256: textHash(id), Revision: 1, Payload: workspaceJSON(`{"private":"must never appear"}`), Summary: workspaceJSON(raw)}
	if err := a.DB.Create(&row).Error; err != nil {
		t.Fatal(err)
	}
	if bound {
		expires := now()
		b := serviceTaskBinding{ID: bindingID(s.service, id), ServiceID: s.service, SharedTaskScope: SharedTaskScope{ModuleID: s.module, ApplicationID: s.app, BrandID: s.brand, TaskID: id}, EmployeeID: "user", ExpiresAt: &expires, Revision: 1}
		if err := a.DB.Create(&b).Error; err != nil {
			t.Fatal(err)
		}
	}
}
func reviewPath(s workspaceScope, suffix string) string {
	return "/admin/review-collections" + suffix + "?brand_id=" + s.brand + "&application_id=" + s.app
}
func TestReviewCollectionThreeScopesPaginationAndSummary(t *testing.T) {
	for _, application := range []string{"p4-bape-price-verification", "synthetic-rapido", "p4-rapido-review", "p4-columbia-review"} {
		t.Run(application, func(t *testing.T) {
			a, s := seedReviewCollection(t, application)
			addReviewFixture(t, a, s, "task-a", reviewFixture("task-a", s), true)
			failed := reviewFixture("task-b", s)
			failed.ReviewResult.Outcome = "FAIL"
			addReviewFixture(t, a, s, "task-b", failed, true)
			addReviewFixture(t, a, s, "task-c", reviewFixture("task-c", s), false)
			list := mgRequest(t, a, "GET", reviewPath(s, "")+"&limit=1", "admin", "", nil, 200)
			if len(mrItems(t, list)) != 1 || mrItems(t, list)[0]["outcome"] != "UNKNOWN" {
				t.Fatal(list)
			}
			cursor := list["next_cursor"].(string)
			list2 := mgRequest(t, a, "GET", reviewPath(s, "")+"&limit=1&cursor="+url.QueryEscape(cursor), "admin", "", nil, 200)
			if mrItems(t, list2)[0]["task_id"] != "task-b" {
				t.Fatal(list2)
			}
			mgRequest(t, a, "GET", reviewPath(s, "")+"&limit=1&cursor="+url.QueryEscape(cursor), "admin", "", nil, 409)
			stats := mgRequest(t, a, "GET", reviewPath(s, "/summary"), "admin", "", nil, 200)
			if stats["archive_unknown"] != float64(3) || stats["archive_pending"] != float64(0) || stats["total"] != float64(3) || stats["result_count"] != float64(2) || stats["exception_count"] != float64(1) {
				t.Fatal(stats)
			}
			outcomes := stats["outcomes"].(map[string]any)
			for _, k := range []string{"PASS", "FAIL", "UNKNOWN"} {
				if outcomes[k] != float64(1) {
					t.Fatal(stats)
				}
			}
			detail := mgRequest(t, a, "GET", reviewPath(s, "/task-a"), "admin", "", nil, 200)
			if detail["outcome"] != "PASS" || detail["timing"].(map[string]any)["executionMs"] != float64(23) || detail["payload"] != nil {
				t.Fatal(detail)
			}
			mgRequest(t, a, "GET", reviewPath(s, "/summary")+"&limit=1", "admin", "", nil, 422)
			filtered := mgRequest(t, a, "GET", reviewPath(s, "/summary")+"&employee_id=someone-else", "admin", "", nil, 200)
			if filtered["total"] != float64(0) || filtered["source_state"] != "NO_DATA" {
				t.Fatal(filtered)
			}
		})
	}
}
func TestReviewCollectionRejectsFalseFacts(t *testing.T) {
	s := workspaceScope{service: "fixture", module: "P4", app: "p4-bape-price-verification", brand: "brand"}
	row := serviceTaskWorkspace{TaskID: "task", EmployeeID: "user", Revision: 1}
	expires := now()
	bound := serviceTaskBinding{ServiceID: s.service, SharedTaskScope: SharedTaskScope{ModuleID: s.module, ApplicationID: s.app, BrandID: s.brand, TaskID: "task"}, EmployeeID: "user", ExpiresAt: &expires, Revision: 1}
	cases := map[string]func(*reviewCollectionPublic, *serviceTaskBinding){
		"pending employee confirmation": func(d *reviewCollectionPublic, b *serviceTaskBinding) { b.ExpiresAt = nil; b.Revision = 0 },
		"wrong version":                 func(d *reviewCollectionPublic, b *serviceTaskBinding) { d.Version = "1" },
		"forged employee":               func(d *reviewCollectionPublic, b *serviceTaskBinding) { d.Identity.EmployeeID = "foreign" },
		"forged brand":                  func(d *reviewCollectionPublic, b *serviceTaskBinding) { d.Identity.BrandID = "foreign" },
		"forged task":                   func(d *reviewCollectionPublic, b *serviceTaskBinding) { d.Identity.TaskID = "foreign" },
		"client producer":               func(d *reviewCollectionPublic, b *serviceTaskBinding) { d.ReviewResult.Producer = "CLIENT" },
		"incomplete result":             func(d *reviewCollectionPublic, b *serviceTaskBinding) { d.ReviewResult.Complete = false },
		"incomplete capture":            func(d *reviewCollectionPublic, b *serviceTaskBinding) { no := false; d.Collection.Complete = &no },
		"missing capture":               func(d *reviewCollectionPublic, b *serviceTaskBinding) { d.Collection = nil },
		"wrong application":             func(d *reviewCollectionPublic, b *serviceTaskBinding) { d.Identity.ApplicationID = "foreign" },
		"wrong tool":                    func(d *reviewCollectionPublic, b *serviceTaskBinding) { d.Identity.Tool = "columbia" },
		"capture state conflicts":       func(d *reviewCollectionPublic, b *serviceTaskBinding) { d.Collection.State = "FAILED" },
		"wrong standard": func(d *reviewCollectionPublic, b *serviceTaskBinding) {
			d.ReviewResult.StandardSHA256 = textHash("foreign")
		},
		"wrong capture": func(d *reviewCollectionPublic, b *serviceTaskBinding) {
			d.ReviewResult.CaptureSHA256 = textHash("foreign")
		},
		"missing result hash": func(d *reviewCollectionPublic, b *serviceTaskBinding) { d.ReviewResult.ResultSHA256 = "" },
		"revoked":             func(d *reviewCollectionPublic, b *serviceTaskBinding) { b.Revoked = true },
		"foreign binding":     func(d *reviewCollectionPublic, b *serviceTaskBinding) { b.BrandID = "foreign" },
	}
	for name, mutate := range cases {
		t.Run(name, func(t *testing.T) {
			d := reviewFixture("task", s)
			b := bound
			mutate(&d, &b)
			raw, _ := json.Marshal(d)
			r := row
			r.Summary = workspaceJSON(raw)
			out := projectReviewCollection(r, s, &b)
			if out.Outcome != "UNKNOWN" || out.ReviewResult != nil {
				t.Fatal(out)
			}
		})
	}
	for _, raw := range []string{`{}`, `{"summary_version":"p4-review-v2","collection":42}`, `{broken`} {
		row.Summary = workspaceJSON(raw)
		if out := projectReviewCollection(row, s, &bound); out.Outcome != "UNKNOWN" || out.SourceState != "UNKNOWN" {
			t.Fatal(out)
		}
	}
}
func TestReviewCollectionAuthorizationAndDependencies(t *testing.T) {
	a, s := seedReviewCollection(t, "p4-bape-price-verification")
	addReviewFixture(t, a, s, "valid", reviewFixture("valid", s), true)
	mgRequest(t, a, "GET", reviewPath(s, "/summary"), "user", "", nil, 403)
	mrUpdate(t, a, &Employee{}, "id = ?", "admin", map[string]any{"status": "INACTIVE"})
	mgRequest(t, a, "GET", reviewPath(s, "/summary"), "admin", "", nil, 401)
	mrUpdate(t, a, &Employee{}, "id = ?", "admin", map[string]any{"status": "ACTIVE"})
	mrUpdate(t, a, &BrandApplication{}, "brand_id = ?", s.brand, map[string]any{"active": false})
	mgRequest(t, a, "GET", reviewPath(s, "/summary"), "admin", "", nil, 403)
	mrUpdate(t, a, &BrandApplication{}, "brand_id = ?", s.brand, map[string]any{"active": true})
	grants := a.taskWorkspaceGrants
	a.taskWorkspaceGrants = nil
	missing := mgRequest(t, a, "GET", reviewPath(s, "/summary"), "admin", "", nil, 200)
	if missing["source_state"] != "NOT_CONNECTED" || missing["total"] != nil {
		t.Fatal(missing)
	}
	a.taskWorkspaceGrants = grants
	mrUpdate(t, a, &serviceTaskWorkspace{}, "task_id = ?", "valid", map[string]any{"employee_scope": "forged"})
	empty := mgRequest(t, a, "GET", reviewPath(s, "/summary"), "admin", "", nil, 200)
	if empty["total"] != float64(0) {
		t.Fatal(empty)
	}
	if err := a.DB.Migrator().DropTable(&serviceTaskWorkspace{}); err != nil {
		t.Fatal(err)
	}
	mgRequest(t, a, "GET", reviewPath(s, "/summary"), "admin", "", nil, 503)
}
func TestReviewCollectionHistoricalNoCaptureAndUnknownTiming(t *testing.T) {
	s := workspaceScope{service: "fixture", module: "P4", app: "p4-columbia-review", brand: "brand"}
	d := reviewFixture("task", s)
	d.Collection = &reviewCollectionCapture{State: "NOT_REQUIRED"}
	d.Identity.Operation = "fixed-price"
	expires := now()
	b := serviceTaskBinding{ServiceID: s.service, SharedTaskScope: SharedTaskScope{ModuleID: s.module, ApplicationID: s.app, BrandID: s.brand, TaskID: "task"}, EmployeeID: "user", ExpiresAt: &expires, Revision: 1}
	raw, _ := json.Marshal(d)
	row := serviceTaskWorkspace{TaskID: "task", EmployeeID: "user", Summary: workspaceJSON(raw)}
	if projectReviewCollection(row, s, &b).Outcome != "PASS" {
		t.Fatal("historical computation requires no capture")
	}
	d.Identity.Operation = "web"
	d.Timing.ExecutionMs = nil
	raw, _ = json.Marshal(d)
	row.Summary = workspaceJSON(raw)
	out := projectReviewCollection(row, s, &b)
	if out.Outcome != "UNKNOWN" || out.Timing.ExecutionMs != nil || out.ExecutionFinishedAt != nil {
		t.Fatal(out)
	}
}

func TestReviewCollectionArchiveAndExactTrace(t *testing.T) {
	a, s := seedReviewCollection(t, "p4-bape-price-verification")
	if err := a.DB.AutoMigrate(&OperationReceipt{}); err != nil {
		t.Fatal(err)
	}
	d := reviewFixture("task", s)
	f := FileRecord{ID: "file", BrandID: s.brand, ModuleID: s.module, ApplicationID: s.app, TaskID: "task", SHA256: textHash("archive"), CreatedBy: "user", StorageKey: "private-path", CreatedAt: now()}
	if err := a.DB.Create(&f).Error; err != nil {
		t.Fatal(err)
	}
	phase := reviewCollectionArchivePhase{State: "VERIFIED", Files: []reviewCollectionArchiveFile{{"file", f.SHA256}}}
	output := f
	output.ID, output.StorageKey, output.LineageID = "output", "result-path", "output"
	if err := a.DB.Create(&output).Error; err != nil {
		t.Fatal(err)
	}
	d.FileArchive = &reviewCollectionArchive{State: "VERIFIED", Inputs: phase, Output: reviewCollectionArchivePhase{State: "VERIFIED", Files: []reviewCollectionArchiveFile{{output.ID, output.SHA256}}}}
	addReviewFixture(t, a, s, "task", d, true)
	operation := "11111111-1111-4111-8111-111111111111"
	kind, fileID, brand, module, app := "file", "file", s.brand, s.module, s.app
	receipt := OperationReceipt{OperationIDHash: receiptOperationHash(operation), OperationID: operation, EmployeeID: "user", OperationType: "file.upload", State: receiptCommitted, ResultType: &kind, ResultID: &fileID, ResultBrandID: &brand, ResultModuleID: &module, ResultApplicationID: &app, CreatedAt: now(), UpdatedAt: now()}
	if err := a.DB.Create(&receipt).Error; err != nil {
		t.Fatal(err)
	}
	for _, actor := range []string{"user", "foreign"} {
		ev := AuditEvent{ID: "event-" + actor, Source: "ops-core", EventID: "event-" + actor, ActorID: actor, BrandID: s.brand, ApplicationID: s.app, Action: "file.upload", Status: "success", OccurredAt: now(), Details: map[string]any{"file_id": "file", "private": "never expose"}}
		if err := a.DB.Create(&ev).Error; err != nil {
			t.Fatal(err)
		}
	}
	detail := mgRequest(t, a, "GET", reviewPath(s, "/task"), "admin", "", nil, 200)
	if detail["file_archive"].(map[string]any)["state"] != "VERIFIED" || detail["trace_state"] != "AVAILABLE" {
		t.Fatal(detail)
	}
	trace := detail["trace"].(map[string]any)
	for _, part := range []string{"operation_receipts", "audit_events"} {
		p := trace[part].(map[string]any)
		if p["source_state"] != "AVAILABLE" || len(p["items"].([]any)) != 1 {
			t.Fatal(trace)
		}
	}
	raw, _ := json.Marshal(detail)
	for _, secret := range []string{"private-path", "never expose", "foreign"} {
		if strings.Contains(string(raw), secret) {
			t.Fatalf("leaked %s", secret)
		}
	}
	stats := mgRequest(t, a, "GET", reviewPath(s, "/summary"), "admin", "", nil, 200)
	if stats["archive_verified"] != float64(1) {
		t.Fatal(stats)
	}
	mrUpdate(t, a, &FileRecord{}, "id = ?", "file", map[string]any{"created_by": "foreign"})
	stats = mgRequest(t, a, "GET", reviewPath(s, "/summary"), "admin", "", nil, 200)
	if stats["archive_verified"] != float64(0) || stats["archive_pending"] != float64(1) {
		t.Fatal(stats)
	}
	if err := a.DB.Migrator().DropTable(&OperationReceipt{}); err != nil {
		t.Fatal(err)
	}
	detail = mgRequest(t, a, "GET", reviewPath(s, "/task"), "admin", "", nil, 200)
	if detail["trace"].(map[string]any)["operation_receipts"].(map[string]any)["source_state"] != "UNAVAILABLE" {
		t.Fatal(detail)
	}
}
func TestReviewCollectionKeyBindingAndDateFilters(t *testing.T) {
	a, s := seedReviewCollection(t, "p4-bape-price-verification")
	d := reviewFixture("task", s)
	at := time.Date(2026, 12, 9, 0, 0, 0, 0, auditShanghai)
	d.CreatedAt = &at
	addReviewFixture(t, a, s, "task", d, true)
	for query, want := range map[string]float64{"&from=2026-12-09&to=2026-12-09": 1, "&from=2026-12-08&to=2026-12-08": 0, "&state=COMPLETED&operation=price": 1, "&operation=web": 0} {
		out := mgRequest(t, a, "GET", reviewPath(s, "/summary")+query, "admin", "", nil, 200)
		if out["total"] != want {
			t.Fatal(out)
		}
	}
	mgRequest(t, a, "GET", reviewPath(s, "/summary")+"&from=2026-12-10&to=2026-12-09", "admin", "", nil, 422)
	mrUpdate(t, a, &serviceTaskBinding{}, "task_id = ?", "task", map[string]any{"execution_id": "missing-execution"})
	detail := mgRequest(t, a, "GET", reviewPath(s, "/task"), "admin", "", nil, 200)
	if detail["binding_state"] != "CONFLICT" || detail["outcome"] != "UNKNOWN" {
		t.Fatal(detail)
	}
	mrUpdate(t, a, &serviceTaskWorkspace{}, "task_id = ?", "task", map[string]any{"task_key": "forged"})
	mgRequest(t, a, "GET", reviewPath(s, "/task"), "admin", "", nil, 404)
	stats := mgRequest(t, a, "GET", reviewPath(s, "/summary"), "admin", "", nil, 200)
	if stats["total"] != float64(0) {
		t.Fatal(stats)
	}
}

func TestReviewCollectionUnregisteredScopeIsNotConnected(t *testing.T) {
	a, s := seedReviewCollection(t, "p4-unregistered")
	addReviewFixture(t, a, s, "task", reviewFixture("task", s), true)
	stats := mgRequest(t, a, "GET", reviewPath(s, "/summary"), "admin", "", nil, 200)
	if stats["source_state"] != "NOT_CONNECTED" || stats["total"] != nil {
		t.Fatal(stats)
	}
}

func TestReviewCollectionColumbiaRequiresExplicitRegisteredScope(t *testing.T) {
	a, s := seedReviewCollection(t, "p4-columbia-review")
	addReviewFixture(t, a, s, "task", reviewFixture("task", s), true)
	a.Config.SharedWorkload.ReviewPilots = nil
	stats := mgRequest(t, a, "GET", reviewPath(s, "/summary"), "admin", "", nil, 200)
	if stats["source_state"] != "NOT_CONNECTED" || stats["total"] != nil {
		t.Fatal(stats)
	}
	a.Config.SharedWorkload.WorkspaceScopes = []TaskWorkspaceScope{{ModuleID: "P4", ApplicationID: s.app, BrandID: "different-brand", VerifierRef: "fixture"}}
	stats = mgRequest(t, a, "GET", reviewPath(s, "/summary"), "admin", "", nil, 200)
	if stats["source_state"] != "NOT_CONNECTED" {
		t.Fatal(stats)
	}
	a.Config.SharedWorkload.WorkspaceScopes[0].BrandID = s.brand
	stats = mgRequest(t, a, "GET", reviewPath(s, "/summary"), "admin", "", nil, 200)
	if stats["source_state"] != "AVAILABLE" || stats["total"] != float64(1) {
		t.Fatal(stats)
	}
}

func TestReviewCollectionRapidoMerchantGlobalFactsDoNotCertifyShopOrChangeOutcome(t *testing.T) {
	a, s := seedReviewCollection(t, "p4-rapido-review")
	raw := reviewFixture("task", s)
	raw.Identity.Operation = "coupon"
	raw.Collection.IdentitySource = "COLLECTOR_OBSERVED"
	raw.Collection.ContextKind = "MERCHANT_GLOBAL"
	raw.Collection.CouponShopScope = "UNKNOWN"
	raw.Collection.CouponBrandScope = "UNKNOWN"
	addReviewFixture(t, a, s, "task", raw, true)
	detail := mgRequest(t, a, "GET", reviewPath(s, "/task"), "admin", "", nil, 200)
	collection := detail["collection"].(map[string]any)
	for key, want := range map[string]string{"identity_source": "COLLECTOR_OBSERVED", "context_kind": "MERCHANT_GLOBAL", "coupon_shop_scope": "UNKNOWN", "coupon_brand_scope": "UNKNOWN"} {
		if collection[key] != want {
			t.Fatal(detail)
		}
	}
	if detail["outcome"] != "PASS" {
		t.Fatal("scope uncertainty rewrote the independent original algorithm result", detail)
	}
	for _, field := range []string{"merchant_name", "url", "selector", "expected_shop", "records"} {
		if collection[field] != nil {
			t.Fatal("monitor disclosed raw identity or capture data")
		}
	}
	var row serviceTaskWorkspace
	a.DB.Where("task_id = ?", "task").Take(&row)
	raw.Collection.IdentitySource = "FORGED"
	raw.Collection.ContextKind = "SHOP_VERIFIED"
	raw.Collection.CouponShopScope = "PASS"
	raw.Collection.CouponBrandScope = "PASS"
	encoded, _ := json.Marshal(raw)
	if err := a.DB.Model(&row).Update("summary", workspaceJSON(encoded)).Error; err != nil {
		t.Fatal(err)
	}
	detail = mgRequest(t, a, "GET", reviewPath(s, "/task"), "admin", "", nil, 200)
	collection = detail["collection"].(map[string]any)
	for _, field := range []string{"identity_source", "context_kind", "coupon_shop_scope", "coupon_brand_scope"} {
		if collection[field] != nil {
			t.Fatal("unsupported identity claims escaped the projection")
		}
	}
}
