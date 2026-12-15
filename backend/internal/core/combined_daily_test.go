package core

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestCombinedDailyRecoversOneStoreAndPreservesEmployeeDraft(t *testing.T) {
	app := testApp(t)
	if err := MigrateTaskBindings(app.DB); err != nil {
		t.Fatal(err)
	}
	if err := MigrateTaskWorkspaces(app.DB); err != nil {
		t.Fatal(err)
	}
	app.Config.SharedWorkload = &SharedWorkloadConfig{ServiceID: "fixture-daily"}
	mgWrite(t, app, "POST", "/applications", map[string]any{"application_id": anfHcoDailyWorkspaceApp, "module_id": "P1", "name": "synthetic", "actions": []string{"view", "execute"}}, 201)
	var grant string
	for i, b := range []string{anfToolkitBrand, hcoToolkitBrand} {
		if err := app.DB.Create(&Brand{ID: b, Name: b, Status: "ACTIVE", Epoch: 1, Revision: 1}).Error; err != nil {
			t.Fatal(err)
		}
		mgWrite(t, app, "PUT", "/brands/"+b+"/applications/"+anfHcoDailyWorkspaceApp, map[string]any{"module_id": "P1", "enabled": true, "expected_revision": 0, "reason": "fixture"}, 200)
		for _, s := range []string{"", "/modules/P1"} {
			mgWrite(t, app, "PUT", "/employees/user/brands/"+b+s, map[string]any{"active": true, "expected_revision": 0, "expected_brand_epoch": 1, "reason": "fixture"}, 200)
		}
		grant = mgWrite(t, app, "POST", "/employees/user/grants", map[string]any{"brand_id": b, "module_id": "P1", "application_id": anfHcoDailyWorkspaceApp, "actions": []string{"view", "execute"}, "expected_revision": i + 1, "reason": "fixture"}, 201)["grant_id"].(string)
	}
	seed := func(code, id, key, state, employee string, include bool) {
		scope := workspaceScope{service: "fixture-daily", module: "P1", app: anfHcoDailyWorkspaceApp, brand: combinedDailyStores[code]}
		run := map[string]any{"job_id": id, "owner_id": employee, "brand": code, "state": state, "report_date": "2025-01-01", "comparison_date": "2024-01-01", "results": map[string]any{"current": map[string]any{"include_rprl": include}, "prior": nil}}
		body, _ := json.Marshal(map[string]any{"run": run, "files": map[string]string{"report-text": "archived"}})
		if err := app.DB.Create(&serviceTaskWorkspace{TaskKey: scope.key("task", id), OwnerKey: scope.key("request", employee, key), EmployeeScope: scope.key("employee", employee), CreationNonce: newID(), TaskID: id, EmployeeID: employee, IdempotencyKey: key, RequestSHA256: textHash(key), Revision: 1, Payload: workspaceJSON(body), Summary: "{}"}).Error; err != nil {
			t.Fatal(err)
		}
	}
	path := "/anf-hco-daily/combined-reports"
	spec := combinedDailySpec{"2025-01-01", "2024-01-01", map[string]dailySourceRef{"ANF": {Submission: "anf-input"}, "HCO": {Submission: "hco-input"}}}
	first := mgRequest(t, app, "POST", path, "user", "", spec, 200)
	id := first["report_id"].(string)
	if first["state"] != "PENDING" || len(first["source_task_ids"].(map[string]any)) != 0 {
		t.Fatal(first)
	}
	if mgRequest(t, app, "POST", path, "user", "", spec, 200)["report_id"] != id {
		t.Fatal("retry created another combined report")
	}
	anf, hco, fixed := strings.Repeat("a", 32), strings.Repeat("b", 32), strings.Repeat("c", 32)
	seed("ANF", anf, "anf-input", "COMPLETED", "user", true)
	doc := mgRequest(t, app, "GET", path+"/"+id, "user", "", nil, 200)
	if doc["state"] != "PENDING" || doc["source_task_ids"].(map[string]any)["ANF"] != anf {
		t.Fatal(doc)
	}
	seed("HCO", hco, "hco-input", "FAILED", "user", true)
	doc = mgRequest(t, app, "GET", path+"/"+id, "user", "", nil, 200)
	if doc["state"] != "FAILED" {
		t.Fatal(doc)
	}
	call := func(method, suffix string, in any, status int) map[string]any {
		return mgRequest(t, app, method, path+"/"+id+suffix, "user", "", in, status)
	}
	swap := map[string]any{"expected_revision": 1, "source": map[string]string{"submission_key": "fix-hco"}}
	call("PATCH", "/sources/ANF", swap, 409)
	call("PATCH", "/draft", map[string]any{"expected_revision": 0, "text": "too early"}, 409)
	doc = call("PATCH", "/sources/HCO", swap, 200)
	if doc["revision"] != float64(2) || doc["source_task_ids"].(map[string]any)["ANF"] != anf {
		t.Fatal(doc)
	}
	seed("HCO", fixed, "fix-hco", "PARTIAL", "user", true)
	doc = call("GET", "", nil, 200)
	if doc["state"] != "PARTIAL" || len(doc["source_reports"].(map[string]any)) != 2 {
		t.Fatal(doc)
	}
	draft := map[string]any{"expected_revision": 0, "text": "合成组合草稿"}
	call("PATCH", "/draft", draft, 200)
	call("PATCH", "/draft", draft, 409)
	doc = call("GET", "", nil, 200)
	if doc["draft_text"] != draft["text"] || doc["draft_revision"] != float64(1) || doc["source_task_ids"].(map[string]any)["HCO"] != fixed {
		t.Fatal(doc)
	}
	// A new Core process restores the same record and draft entirely from the shared DB.
	cfg := app.Config
	cfg.SharedWorkload = nil
	replica, err := NewApp(cfg, app.DB, app.Vault, app.Identity)
	if err != nil {
		t.Fatal(err)
	}
	replica.Config.SharedWorkload = app.Config.SharedWorkload
	resumed := mgRequest(t, replica, "GET", path+"/"+id, "user", "", nil, 200)
	if resumed["draft_text"] != draft["text"] {
		t.Fatal(resumed)
	}
	// Historical task IDs and both the initial and repaired submissions reuse the stable ID.
	byID := combinedDailySpec{spec.Date, spec.Comparison, map[string]dailySourceRef{"ANF": {Task: anf}, "HCO": {Task: fixed}}}
	if mgRequest(t, app, "POST", path, "user", "", byID, 200)["report_id"] != id ||
		mgRequest(t, app, "POST", path, "user", "", spec, 200)["report_id"] != id {
		t.Fatal("history import duplicated repaired record")
	}
	events := mrItems(t, mgRequest(t, app, "GET", "/audit-events?actor_id=user&application_id="+anfHcoDailyWorkspaceApp, "admin", "", nil, 200))
	want := map[string]float64{"p1.combined.create": 1, "p1.combined.source": 2, "p1.combined.draft": 3}
	for _, event := range events {
		action := event["action"].(string)
		details := event["details"].(map[string]any)
		if event["brand_id"] != "" || event["category"] != "MANAGEMENT" || details["resource_id"] != id ||
			len(details) != 3 || len(details["brands"].([]any)) != 2 || details["revision"] != want[action] {
			t.Fatal("unexpected cross-brand audit", event)
		}
		delete(want, action)
	}
	if len(want) != 0 {
		t.Fatal("missing combined daily audit", want)
	}
	checkManagementUsage(t, app, "user", "", anfHcoDailyWorkspaceApp, "P1", "p1.combined.create", "success", 1)
	// A single-brand task may even have the same opaque bytes; its workspace is distinct.
	seed("ANF", id, "other-unrelated-single", "COMPLETED", "user", true)
	if call("GET", "", nil, 200)["source_task_ids"].(map[string]any)["ANF"] != anf {
		t.Fatal("single/combined ID collision")
	}
	history := mgRequest(t, app, "GET", path+"?page=1&page_size=1&start_date=2025-01-01&end_date=2025-01-01", "user", "", nil, 200)
	if history["total"] != float64(1) || history["items"].([]any)[0].(map[string]any)["report_id"] != id {
		t.Fatal(history)
	}
	mgRequest(t, app, "GET", path+"/"+id, "admin", "", nil, 404)
	if mgRequest(t, app, "GET", path, "admin", "", nil, 200)["total"] != float64(0) {
		t.Fatal("other employee saw history")
	}
	other := strings.Repeat("d", 32)
	seed("HCO", other, "other-source", "COMPLETED", "admin", true)
	spec.Sources["HCO"] = dailySourceRef{Task: other}
	mgRequest(t, app, "POST", path, "user", "", spec, 404)
	if mgRequest(t, app, "GET", path, "user", "", nil, 200)["total"] != float64(1) {
		t.Fatal("failed cross-employee creation left a record")
	}
	// A key reserved before upload can subsequently resolve to another employee workflow.
	// Keep the history readable, permit repairing just that side, and protect the good one.
	waiting := combinedDailySpec{"2025-01-01", "2024-01-01", map[string]dailySourceRef{"ANF": {Task: anf}, "HCO": {Submission: "wrong-kind"}}}
	unfinished := mgRequest(t, app, "POST", path, "user", "", waiting, 200)["report_id"].(string)
	sourceID := strings.Repeat("e", 32)
	seed("HCO", sourceID, "wrong-kind", "COMPLETED", "user", true)
	scope := workspaceScope{service: "fixture-daily", module: "P1", app: anfHcoDailyWorkspaceApp, brand: hcoToolkitBrand}
	capture := map[string]any{"run": map[string]any{"kind": "DAILY_TRADE_CAPTURE", "job_id": sourceID}}
	captureJSON, _ := json.Marshal(capture)
	if err := app.DB.Model(&serviceTaskWorkspace{}).Where("task_key = ?", scope.key("task", sourceID)).Update("payload", string(captureJSON)).Error; err != nil {
		t.Fatal(err)
	}
	mismatch := mgRequest(t, app, "GET", path+"/"+unfinished, "user", "", nil, 200)
	if mismatch["state"] != "SOURCE_MISMATCH" || len(mismatch["source_task_ids"].(map[string]any)) != 1 {
		t.Fatal(mismatch)
	}
	if rows := mgRequest(t, app, "GET", path, "user", "", nil, 200); rows["total"] != float64(2) {
		t.Fatal(rows)
	}
	mgRequest(t, app, "PATCH", path+"/"+unfinished+"/sources/ANF", "user", "", swap, 409)
	mgRequest(t, app, "PATCH", path+"/"+unfinished+"/sources/HCO", "user", "", swap, 409) // already paired in first report
	fixedSide := map[string]any{"expected_revision": 1, "source": map[string]string{"submission_key": "next-good"}}
	mgRequest(t, app, "PATCH", path+"/"+unfinished+"/sources/HCO", "user", "", fixedSide, 200)
	mgRequest(t, app, "POST", path, "user", "", map[string]any{"overflow": strings.Repeat("x", 4100)}, 413)
	mgWrite(t, app, "POST", "/employees/user/grants/"+grant+"/revoke", map[string]any{"brand_id": hcoToolkitBrand, "expected_revision": 1, "reason": "fixture"}, 200)
	mgRequest(t, app, "GET", path+"/"+id, "user", "", nil, 403)
	mgRequest(t, app, "GET", path, "user", "", nil, 403)
	call("PATCH", "/draft", map[string]any{"expected_revision": 1, "text": "forbidden"}, 403)
}
