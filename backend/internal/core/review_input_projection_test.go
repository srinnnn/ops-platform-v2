package core

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

func reviewInputFixture(t *testing.T) (map[string]any, workspaceScope) {
	t.Helper()
	raw := `{"source_state":"AVAILABLE","schema_version":1,"rule_version":"paired-review-rules-v1","standard_sha256":"` + strings.Repeat("a", 64) + `","parameters":{"activity_id":"P123","sheets":["current"],"baseline_sheet":"baseline","filters":[{"sheet_name":"current","price_flags":["RL"],"columns":[{"column_index":0,"values":["s:0001","s:0002"]}]}],"product_source":"DATA_QUERY"}}`
	var value map[string]any
	decoder := json.NewDecoder(strings.NewReader(raw))
	decoder.UseNumber()
	if err := decoder.Decode(&value); err != nil {
		t.Fatal(err)
	}
	return value, workspaceScope{service: "synthetic-p4", module: "P4", brand: "11111111111111111111111111111111", app: "p4-paired-review"}
}

func TestReviewInputProjectionPreservesOriginalPlanAndNoInternals(t *testing.T) {
	value, scope := reviewInputFixture(t)
	before := string(mustJSON(value))
	out := publicReviewInput(value, true, scope, strings.Repeat("a", 64), releasedReviewContract)
	if string(mustJSON(out)) != before || out["source_state"] != "AVAILABLE" {
		t.Fatal(out)
	}
	out["parameters"].(map[string]any)["sheets"] = []any{"changed"}
	if string(mustJSON(value)) != before {
		t.Fatal("projection mutated original plan")
	}
	parameters := value["parameters"].(map[string]any)
	delete(parameters, "baseline_sheet")
	parameters["filters"] = []any{}
	if got := publicReviewInput(value, true, scope, strings.Repeat("a", 64), releasedReviewContract); got["source_state"] != "AVAILABLE" || len(got["parameters"].(map[string]any)["filters"].([]any)) != 0 {
		t.Fatal("known empty plan filters became unknown", got)
	}
}

func TestReviewInputProjectionPriceFlags(t *testing.T) {
	value, scope := reviewInputFixture(t)
	parameters := value["parameters"].(map[string]any)
	baseline := map[string]any{"sheet_name": "baseline", "price_flags": []any{}, "columns": []any{}}
	parameters["filters"] = append(parameters["filters"].([]any), baseline)
	project := func() map[string]any {
		return publicReviewInput(value, true, scope, strings.Repeat("a", 64), releasedReviewContract)
	}
	for _, brand := range []string{"11111111111111111111111111111111", "22222222222222222222222222222222"} {
		scope.brand = brand
		if got := project(); string(mustJSON(got)) != string(mustJSON(value)) {
			t.Fatal("mixed price selections changed", got)
		}
	}
	delete(baseline, "price_flags")
	if got := project(); got["source_state"] != "UNAVAILABLE" {
		t.Fatal("missing price_flags accepted", got)
	}
	for _, invalid := range []any{nil, []any(nil), "RL", false, []any{nil}, []any{1}, []any{""}, []any{"RL", "RL"}} {
		baseline["price_flags"] = invalid
		if got := project(); got["source_state"] != "UNAVAILABLE" {
			t.Fatal("invalid price_flags accepted", invalid, got)
		}
	}
}

func TestReviewInputProjectionMissingMalformedAndOversize(t *testing.T) {
	for _, change := range []func(map[string]any){
		func(v map[string]any) { v["standard_sha256"] = strings.Repeat("b", 64) },
		func(v map[string]any) { v["token"] = "must-not-leak" },
		func(v map[string]any) { v["schema_version"] = json.Number("2") },
		func(v map[string]any) { v["parameters"].(map[string]any)["cookie"] = "must-not-leak" },
		func(v map[string]any) { v["parameters"].(map[string]any)["activity_id"] = "123" },
		func(v map[string]any) { v["parameters"].(map[string]any)["baseline_sheet"] = "current" },
		func(v map[string]any) { v["parameters"].(map[string]any)["sheets"] = []any{"current", "current"} },
		func(v map[string]any) { v["parameters"].(map[string]any)["sheets"] = []any{} },
		func(v map[string]any) {
			v["parameters"].(map[string]any)["filters"].([]any)[0].(map[string]any)["sheet_name"] = "outside"
		},
		func(v map[string]any) {
			v["parameters"].(map[string]any)["filters"].([]any)[0].(map[string]any)["columns"].([]any)[0].(map[string]any)["column_index"] = true
		},
		func(v map[string]any) {
			v["parameters"].(map[string]any)["filters"].([]any)[0].(map[string]any)["columns"].([]any)[0].(map[string]any)["values"] = []any{"0001"}
		},
		func(v map[string]any) {
			v["parameters"].(map[string]any)["filters"].([]any)[0].(map[string]any)["columns"].([]any)[0].(map[string]any)["values"] = []any{}
		},
		func(v map[string]any) {
			v["parameters"].(map[string]any)["filters"].([]any)[0].(map[string]any)["columns"].([]any)[0].(map[string]any)["values"] = []any{"same", "same"}
		},
		func(v map[string]any) {
			items := []any{}
			for i := 0; i < 2000; i++ {
				items = append(items, "s:"+strings.Repeat("x", 8)+string(rune(0x1000+i)))
			}
			v["parameters"].(map[string]any)["filters"].([]any)[0].(map[string]any)["columns"].([]any)[0].(map[string]any)["values"] = items
		},
	} {
		value, scope := reviewInputFixture(t)
		change(value)
		before := string(mustJSON(value))
		out := publicReviewInput(value, true, scope, strings.Repeat("a", 64), releasedReviewContract)
		if string(mustJSON(out)) != `{"source_state":"UNAVAILABLE"}` || string(mustJSON(value)) != before {
			t.Fatal(out)
		}
	}
	value, scope := reviewInputFixture(t)
	if got := publicReviewInput(nil, false, scope, nil, nil); got["source_state"] != "NOT_CONNECTED" {
		t.Fatal(got)
	}
	for _, contract := range []any{nil, "old", map[string]any{"token": "secret"}} {
		if got := publicReviewInput(value, true, scope, strings.Repeat("a", 64), contract); got["source_state"] != "UNAVAILABLE" {
			t.Fatal(got)
		}
	}
	scope.brand = "other"
	if got := publicReviewInput(value, true, scope, strings.Repeat("a", 64), releasedReviewContract); got["source_state"] != "UNAVAILABLE" {
		t.Fatal(got)
	}
}

func TestReviewInputExecutionSourceUsesOnlyTrustedCurrentResource(t *testing.T) {
	a := testApp(t)
	_, scope := reviewInputFixture(t)
	row := serviceTaskWorkspace{TaskID: "synthetic-task", EmployeeID: "user"}
	binding := serviceTaskBinding{ID: "synthetic-binding", ServiceID: scope.service, SharedTaskScope: SharedTaskScope{ModuleID: scope.module, BrandID: scope.brand, ApplicationID: scope.app, TaskID: row.TaskID}, EmployeeID: row.EmployeeID, ExecutionID: "synthetic-execution"}
	execution := Execution{ID: binding.ExecutionID, EmployeeID: row.EmployeeID, SourceApplication: "ops-p4-review", BrandID: scope.brand, Kind: "EMPLOYEE_AGENT", ResourceID: "synthetic-resource", Envelope: map[string]any{"application_id": scope.app, "task_id": row.TaskID}}
	heartbeat := time.Date(2026, 12, 7, 10, 0, 0, 0, time.UTC)
	resource := Resource{ID: execution.ResourceID, EmployeeID: row.EmployeeID, OwnerSubject: row.EmployeeID, Kind: "EMPLOYEE_AGENT", RuntimeVersion: "1.0.0", Generation: 1, LastHeartbeat: &heartbeat}
	for _, record := range []any{&execution, &resource} {
		if err := a.DB.Create(record).Error; err != nil {
			t.Fatal(err)
		}
	}
	out, err := reviewExecutionSource(a.DB, binding, row, scope)
	if err != nil || string(mustJSON(out)) != `{"observed_at":"2026-12-07T10:00:00Z","resource_id":"synthetic-resource","resource_kind":"EMPLOYEE_AGENT","source_state":"AVAILABLE","version_source":"CURRENT_CORE_RESOURCE","worker_protocol_version":"1.0.0"}` {
		t.Fatal(out, err)
	}
	for _, field := range []string{"employee_id", "owner_subject", "capabilities", "gui_version", "package_sha256", "resource_generation", "device_bearer"} {
		if _, exists := out[field]; exists {
			t.Fatal("unapproved field", field)
		}
	}
	if err := a.DB.Model(&resource).Update("last_heartbeat", nil).Error; err != nil {
		t.Fatal(err)
	}
	if got, err := reviewExecutionSource(a.DB, binding, row, scope); err != nil || got["source_state"] != "AVAILABLE" || got["observed_at"] != nil {
		t.Fatal("missing observation time was invented", got, err)
	}
	for field, wrong := range map[string]any{"employee_id": "other", "owner_subject": "other", "kind": "SERVER_WORKER", "runtime_version": "token-secret", "generation": 0} {
		if err := a.DB.Model(&resource).Update(field, wrong).Error; err != nil {
			t.Fatal(err)
		}
		got, err := reviewExecutionSource(a.DB, binding, row, scope)
		if err != nil || string(mustJSON(got)) != `{"source_state":"UNAVAILABLE"}` {
			t.Fatal(field, got, err)
		}
		if err := a.DB.Model(&resource).Updates(map[string]any{"employee_id": row.EmployeeID, "owner_subject": row.EmployeeID, "kind": "EMPLOYEE_AGENT", "runtime_version": "1.0.0", "generation": 1}).Error; err != nil {
			t.Fatal(err)
		}
	}
	if err := a.DB.Model(&execution).Update("employee_id", "other").Error; err != nil {
		t.Fatal(err)
	}
	if got, err := reviewExecutionSource(a.DB, binding, row, scope); err != nil || string(mustJSON(got)) != `{"source_state":"UNAVAILABLE"}` {
		t.Fatal(got, err)
	}
	if err := a.DB.Model(&execution).Updates(map[string]any{"employee_id": row.EmployeeID, "resource_id": ""}).Error; err != nil {
		t.Fatal(err)
	}
	if got, err := reviewExecutionSource(a.DB, binding, row, scope); err != nil || got["source_state"] != "NOT_CONNECTED" {
		t.Fatal("unclaimed task has no device yet", got, err)
	}
	binding.ExecutionID = ""
	if got, err := reviewExecutionSource(a.DB, binding, row, scope); err != nil || got["source_state"] != "NOT_CONNECTED" {
		t.Fatal(got, err)
	}
}
