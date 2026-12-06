package core

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"gorm.io/gorm"
)

func TestAdminRuntimeStatusReadsPoolAndReportsUnconnectedMetrics(t *testing.T) {
	a := testApp(t)
	a.Config.OperationReceipts = true
	a.Config.OperationReceiptUploads = true
	oldRevision := RuntimeSourceVersion
	t.Cleanup(func() { RuntimeSourceVersion = oldRevision })
	RuntimeSourceVersion = strings.Repeat("a", 40)
	const path = "/admin/runtime-status?from=2025-01-01&to=2025-03-31"

	w, out := requestIDCall(t, a, "GET", path, "admin", "runtime", nil, http.StatusOK)
	if w.Header().Get("Cache-Control") != "no-store" || out["from"] != "2025-01-01" || out["to"] != "2025-03-31" {
		t.Fatalf("unexpected runtime status response: %v %v", w.Header(), out)
	}
	checked, err := time.Parse(time.RFC3339Nano, out["checked_at"].(string))
	if err != nil || checked.Location() != time.UTC || time.Since(checked) > time.Minute {
		t.Fatalf("unexpected runtime snapshot time: %v", out["checked_at"])
	}
	instance := out["instance"].(map[string]any)
	functionsGate := "NOT_REPORTED"
	if basePlatformDelivery {
		functionsGate = "BLOCKED"
	}
	if instance["source_version"] != RuntimeSourceVersion || instance["database_engine"] != "sqlite" ||
		instance["functions_gate"] != functionsGate || instance["review_dispatch_enabled"] != false ||
		instance["operation_receipts"] != true || instance["operation_receipt_uploads"] != true {
		t.Fatalf("unexpected instance snapshot: %v", instance)
	}
	pool := out["database_pool"].(map[string]any)
	probed, err := time.Parse(time.RFC3339Nano, pool["last_successful_probe_at"].(string))
	if err != nil || probed.Location() != time.UTC || probed.After(checked) || checked.Sub(probed) > time.Second {
		t.Fatalf("invalid successful probe time: %v", pool["last_successful_probe_at"])
	}
	if pool["limit"] != float64(1) || pool["open"] != pool["idle"] || pool["in_use"] != float64(0) ||
		pool["wait_count_total"] == nil || pool["wait_duration_ms_total"] == nil {
		t.Fatalf("unexpected current process pool status: %v", pool)
	}
	for _, group := range []string{"api_metrics", "database_query_metrics"} {
		values := out[group].(map[string]any)
		if values["state"] != "NOT_CONNECTED" {
			t.Fatalf("unexpected data source status: %v", values)
		}
		for key, value := range values {
			if key != "state" && value != nil {
				t.Fatalf("expected no value for unconnected metric %s.%s, got %v", group, key, value)
			}
		}
	}
	infra := out["infrastructure"].(map[string]any)
	for _, key := range []string{"gateway", "nas", "logging", "scheduler"} {
		if infra[key] != "NOT_CONNECTED" {
			t.Fatalf("unexpected infrastructure status: %v", infra)
		}
	}
	alerts := out["alerts"].(map[string]any)
	items, isArray := alerts["items"].([]any)
	if alerts["state"] != "NOT_CONNECTED" || !isArray || len(items) != 0 {
		t.Fatalf("unexpected alerts result: %v", alerts)
	}
	RuntimeSourceVersion = "not-a-git-revision"
	sqlDB, err := a.DB.DB()
	if err != nil {
		t.Fatal(err)
	}
	sqlDB.SetMaxOpenConns(0)
	_, out = requestIDCall(t, a, "GET", path, "admin", "runtime", nil, http.StatusOK)
	if out["instance"].(map[string]any)["source_version"] != nil || out["database_pool"].(map[string]any)["limit"] != nil {
		t.Fatalf("unavailable source version and unlimited connections must be null: %v", out)
	}
}

func TestAdminRuntimeStatusRejectsUnauthorizedReadersAndInvalidDates(t *testing.T) {
	a := testApp(t)
	a.Identity.(*SyntheticIdentity).Principals["service"] = Principal{Kind: "service", SourceApplication: "ops-p1-data"}
	const base = "/admin/runtime-status"
	const path = base + "?from=2025-01-01&to=2025-01-01"
	requestIDCall(t, a, "GET", path, "", "runtime", nil, http.StatusUnauthorized)
	requestIDCall(t, a, "GET", path, "user", "runtime", nil, http.StatusForbidden)
	requestIDCall(t, a, "GET", path, "service", "runtime", nil, http.StatusForbidden)
	for _, query := range []string{
		"",
		"?from=2025-01-01",
		"?from=2025-01-01&from=2025-01-01&to=2025-01-01",
		"?from=2025-01-01&to=2025-01-01&brand_id=something",
		"?from=2025-01-01&to=2025-01-01%ZZ",
		"?from=2025-01-1&to=2025-01-01",
		"?from=2025-02-29&to=2025-03-01",
		"?from=2025-01-02&to=2025-01-01",
		"?from=2025-01-01&to=2025-04-01",
	} {
		t.Run(query, func(t *testing.T) {
			requestIDCall(t, a, "GET", base+query, "admin", "runtime", nil, http.StatusUnprocessableEntity)
		})
	}
}

func TestAdminRuntimeStatusRefusesSnapshotIfDatabaseProbeFails(t *testing.T) {
	a := testApp(t)
	pool, err := a.DB.DB()
	if err != nil {
		t.Fatal(err)
	}
	closedAfterLookup := false
	if err := a.DB.Callback().Query().After("gorm:query").Register("test:close_pool_after_admin_lookup", func(tx *gorm.DB) {
		if tx.Error == nil && tx.Statement.Table == "employees" {
			closedAfterLookup = pool.Close() == nil
		}
	}); err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodGet, "/api/core/v1/admin/runtime-status?from=2025-01-01&to=2025-01-01", nil)
	result, err := a.readRuntimeStatus(a.DB, req, Principal{Kind: "employee", EmployeeID: "admin"})
	var failure *APIError
	if !closedAfterLookup || result != nil || !errors.As(err, &failure) || failure.Status != http.StatusServiceUnavailable || failure.Code != "DEPENDENCY_UNAVAILABLE" {
		t.Fatalf("expected an unavailable probe and no snapshot, got result=%v error=%v", result, err)
	}
}
