package core

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

func TestBAPEPromotionMetricsScopedAndSeparate(t *testing.T) {
	seed := testApp(t)
	const legacyPath = "/statistics/task-summary"
	const path = legacyPath + "?include_promotion=true"
	for _, row := range []any{
		&Brand{ID: bapeToolkitBrand, Name: "BAPE", Status: "ACTIVE", VerificationStatus: "VERIFIED"},
		&Application{ID: bapePromotionApp, ModuleID: "P3", Active: true},
		&BrandApplication{BrandID: bapeToolkitBrand, ApplicationID: bapePromotionApp, Active: true},
	} {
		if err := seed.DB.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	mgRequest(t, seed, "GET", legacyPath, "admin", "", nil, 503)
	mgRequest(t, seed, "GET", path, "admin", "", nil, 503)
	a := newPromotionWorkspaceTestApp(t, seed, portableTestProof(t))
	mgRequest(t, a, "GET", path, "", "", nil, 401)
	mgRequest(t, a, "GET", path, "user", "", nil, 403)
	for _, query := range []string{"brand=other", "include_promotion=false", "include_promotion=", "include_promotion=true&brand=other", "include_promotion=true&include_promotion=true"} {
		mgRequest(t, a, "GET", legacyPath+"?"+query, "admin", "", nil, 422)
	}
	scope := workspaceScope{service: "fixture", module: "P3", app: bapePromotionApp, brand: bapeToolkitBrand}
	empty := mgRequest(t, a, "GET", path, "admin", "", nil, 200)["promotion"].(map[string]any)
	if empty["readonly"].(map[string]any)["tasks"] != float64(0) || empty["isolated"].(map[string]any)["mean_elapsed_seconds"] != nil {
		t.Fatal("an empty scope must not report a measured duration")
	}
	at := now()
	add := func(s workspaceScope, id, phase, environment string, stamp time.Time, interrupted any) {
		data, err := json.Marshal(map[string]any{"phase": phase, "updated_at": stamp, "environment": environment, "kind": "COUPON", "elapsed_seconds": 25, "last_interruption": interrupted, "name": "private-name"})
		if err != nil {
			t.Fatal(err)
		}
		row := serviceTaskWorkspace{TaskID: id, TaskKey: s.key("task", id), EmployeeID: "user", EmployeeScope: s.key("employee", "user"), OwnerKey: s.key("request", "user", id), Revision: 5, Summary: workspaceJSON(data), Payload: "private-payload"}
		if err = a.DB.Create(&row).Error; err != nil {
			t.Fatal(err)
		}
	}
	add(scope, "r1", "preview", "readonly", at, nil)
	add(scope, "r2", "collect", "readonly", at, "login")
	add(scope, "t1", "passed", "isolated", at, nil)
	add(scope, "t2", "differences", "isolated", at, nil)
	add(scope, "t3", "uncertain", "isolated", at, nil)
	add(scope, "t4", "running", "isolated", at, nil)
	add(scope, "t5", "uncertain", "isolated", at, "login")
	add(scope, "old", "passed", "isolated", at.Add(-24*time.Hour), nil)
	other := scope
	other.app = bapePriceApp
	add(other, "t1", "passed", "isolated", at, nil)
	// A usable P3 snapshot must not mask a P1/P4 outage for legacy consumers.
	mgRequest(t, a, "GET", legacyPath, "admin", "", nil, 503)
	result := mgRequest(t, a, "GET", path, "admin", "", nil, 200)
	encoded, _ := json.Marshal(result)
	if strings.Contains(string(encoded), "private-") || strings.Contains(string(encoded), "employee") || len(result["sources"].([]any)) != 2 || result["totals"].(map[string]any)["created_task_count"] != nil {
		t.Fatal("invalid scope or projection")
	}
	metrics := result["promotion"].(map[string]any)
	ro := metrics["readonly"].(map[string]any)
	iso := metrics["isolated"].(map[string]any)
	if iso["waiting"] != float64(1) || iso["exceptions"] != float64(2) {
		t.Fatalf("an uncertain task requiring login should count only as waiting: %v", iso)
	}
	if ro["tasks"] != float64(2) || ro["preview"] != float64(1) || ro["waiting"] != float64(1) || ro["verified"] != float64(0) || iso["tasks"] != float64(5) || iso["processing"] != float64(1) || iso["verified"] != float64(1) || iso["mean_elapsed_seconds"] != float64(25) {
		t.Fatal(metrics)
	}
	if err := a.DB.Model(&serviceTaskWorkspace{}).Where("task_key = ?", scope.key("task", "t1")).Update("revision", 6).Error; err != nil {
		t.Fatal(err)
	}
	again := mgRequest(t, a, "GET", path, "admin", "", nil, 200)["promotion"].(map[string]any)
	if again["isolated"].(map[string]any)["tasks"] != iso["tasks"] {
		t.Fatal("same task counted twice")
	}
	if err := a.DB.Model(&Brand{}).Where("id=?", bapeToolkitBrand).Update("verification_status", "PENDING").Error; err != nil {
		t.Fatal(err)
	}
	mgRequest(t, a, "GET", path, "admin", "", nil, 503)
	if err := a.DB.Model(&Brand{}).Where("id=?", bapeToolkitBrand).Update("verification_status", "VERIFIED").Error; err != nil {
		t.Fatal(err)
	}
	if err := a.DB.Model(&BrandApplication{}).Where("brand_id=? AND application_id=?", bapeToolkitBrand, bapePromotionApp).Update("active", false).Error; err != nil {
		t.Fatal(err)
	}
	mgRequest(t, a, "GET", path, "admin", "", nil, 503)
}

func TestBAPEPromotionMetricsRejectInvalidCoverage(t *testing.T) {
	m := promotionMetrics{AsOf: now()}
	start := taskMetricWindow(m.AsOf).WindowStart
	for _, bad := range []workspaceJSON{`{}`, `{"kind":"COUPON","phase":"passed","environment":"readonly","updated_at":"` + workspaceJSON(m.AsOf.Format(time.RFC3339Nano)) + `","elapsed_seconds":20}`} {
		if m.observe(bad, start) {
			t.Fatal("accepted invalid fixture")
		}
	}
}
