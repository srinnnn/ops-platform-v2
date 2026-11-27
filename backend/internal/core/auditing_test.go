package core

import (
	"bytes"
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"gorm.io/gorm"
)

func auditTestApp(t *testing.T) (*App, string) {
	t.Helper()
	a := testApp(t)
	bid := mgSeed(t, a)
	provider := a.Identity.(*SyntheticIdentity)
	provider.Principals["service"] = Principal{Subject: "p1-service", Kind: "service", EmployeeID: "admin", SourceApplication: "ops-p1-data", Scopes: map[string]bool{"audit.event.append": true}}
	return a, bid
}
func auditPayload(bid string) map[string]any {
	return map[string]any{"event_id": "event1", "event_type": "task.executed", "occurred_at": now().Add(-time.Second), "actor_id": "admin", "brand_id": bid, "module_id": "P1", "application_id": "daily", "action": "execute", "resource_type": "task", "resource_id": "task1", "task_id": "task1", "correlation_id": "correlation", "status": "success", "duration_ms": 15, "error_code": nil, "error_summary": nil, "source_application": "ops-p1-data", "event_schema_version": 1}
}
func TestAuditingTrustedSourceDedupAndStats(t *testing.T) {
	a, bid := auditTestApp(t)
	body := auditPayload(bid)
	first := mgRequest(t, a, "POST", "/audit-events", "service", "", body, 202)
	second := mgRequest(t, a, "POST", "/audit-events", "service", "", body, 200)
	if first["receipt_id"] != second["receipt_id"] || second["duplicate"] != true {
		t.Fatal("audit dedup failed")
	}
	body["status"] = "failed"
	mgRequest(t, a, "POST", "/audit-events", "service", "", body, 409)
	events := mgRequest(t, a, "GET", "/audit-events?brand_id="+bid, "admin", "", nil, 200)
	if len(events["items"].([]any)) == 0 {
		t.Fatal("missing audit records")
	}
	stats := mgRequest(t, a, "GET", "/statistics/usage", "admin", "", nil, 200)
	business := false
	for _, row := range stats["items"].([]any) {
		item := row.(map[string]any)
		if item["category"] == "BUSINESS" {
			business = true
			if item["count"] != float64(1) {
				t.Fatal("duplicate increased usage count")
			}
		}
	}
	if !business {
		t.Fatal("no business category stats")
	}
	mgRequest(t, a, "GET", "/audit-events", "user", "", nil, 403)
	mgRequest(t, a, "GET", "/statistics/usage", "user", "", nil, 403)
}
func TestAuditingRejectsForgeryCrossModuleAndSensitiveText(t *testing.T) {
	a, bid := auditTestApp(t)
	body := auditPayload(bid)
	mgRequest(t, a, "POST", "/audit-events", "user", "", body, 403)
	body["actor_id"] = "user"
	mgRequest(t, a, "POST", "/audit-events", "service", "", body, 403)
	body["actor_id"] = "admin"
	body["source_application"] = "ops-p3-config"
	mgRequest(t, a, "POST", "/audit-events", "service", "", body, 403)
	body["source_application"] = "ops-p1-data"
	body["error_summary"] = "sensitive raw details"
	mgRequest(t, a, "POST", "/audit-events", "service", "", body, 422)
	body["error_summary"] = nil
	mgWrite(t, a, "POST", "/applications", map[string]any{"application_id": "publish", "module_id": "P3", "name": "Publish", "actions": []string{"execute"}}, 201)
	body["module_id"] = "P3"
	body["application_id"] = "publish"
	mgRequest(t, a, "POST", "/audit-events", "service", "", body, 403)
}
func TestAuditingRejectsDisabledBrandAndInvalidInput(t *testing.T) {
	a, bid := auditTestApp(t)
	body := auditPayload(bid)
	body["duration_ms"] = -1
	mgRequest(t, a, "POST", "/audit-events", "service", "", body, 422)
	body["duration_ms"] = 15
	body["unexpected"] = "value"
	mgRequest(t, a, "POST", "/audit-events", "service", "", body, 422)
	delete(body, "unexpected")
	mgWrite(t, a, "PATCH", "/brands/"+bid, map[string]any{"status": "INACTIVE", "expected_revision": 2, "reason": "disable"}, 200)
	mgRequest(t, a, "POST", "/audit-events", "service", "", body, 403)
}

func TestAuditingApplicationLookupFailureLeavesNoReceipt(t *testing.T) {
	for _, mode := range []string{"database-fault", "request-canceled", "not-found", "module-mismatch"} {
		t.Run(mode, func(t *testing.T) {
			app, brand := auditTestApp(t)
			if mode == "request-canceled" {
				// Cancellation may discard the app pool's only connection. Keep the
				// shared in-memory fixture alive for the rollback/recovery assertions.
				keepAlive, err := OpenDB(app.Config, &MemoryVault{})
				if err != nil {
					t.Fatal(err)
				}
				pool, err := keepAlive.DB()
				if err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() { _ = pool.Close() })
			}
			body := auditPayload(brand)
			switch mode {
			case "not-found":
				body["application_id"] = "missing-application"
			case "module-mismatch":
				mgWrite(t, app, "POST", "/applications", map[string]any{"application_id": "other-module", "module_id": "P3", "name": "Synthetic", "actions": []string{"execute"}}, 201)
				body["application_id"] = "other-module"
			}

			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			const callback = "test:audit_application_lookup"
			table := app.DB.NamingStrategy.TableName("Application")
			hits := 0
			if err := app.DB.Callback().Query().Before("gorm:query").Register(callback, func(tx *gorm.DB) {
				if tx.Statement.Table != table {
					return
				}
				hits++
				switch mode {
				case "database-fault":
					tx.AddError(errors.New("synthetic-private-driver-detail"))
				case "request-canceled":
					cancel()
				}
			}); err != nil {
				t.Fatal(err)
			}
			req := httptest.NewRequest(http.MethodPost, "/api/core/v1/audit-events", bytes.NewReader(mustJSON(body))).WithContext(ctx)
			req.Header.Set("X-Synthetic-Identity", "service")
			response := httptest.NewRecorder()
			app.ServeHTTP(response, req)
			if err := app.DB.Callback().Query().Remove(callback); err != nil {
				t.Fatal(err)
			}
			status, code := http.StatusServiceUnavailable, "DEPENDENCY_UNAVAILABLE"
			if mode == "not-found" || mode == "module-mismatch" {
				status, code = http.StatusUnprocessableEntity, "VALIDATION_ERROR"
			}
			if hits != 1 || response.Code != status {
				t.Fatalf("expected one lookup and %d, got hits=%d status=%d: %s", status, hits, response.Code, response.Body)
			}
			assertAuthError(t, response, code)
			var count int64
			if err := app.DB.Model(&AuditEvent{}).Where("source = ? AND event_id = ?", body["source_application"], body["event_id"]).Count(&count).Error; err != nil || count != 0 {
				t.Fatalf("rejected event created a receipt: count=%d err=%v", count, err)
			}
			if status == http.StatusServiceUnavailable {
				first := mgRequest(t, app, "POST", "/audit-events", "service", "", body, 202)
				replay := mgRequest(t, app, "POST", "/audit-events", "service", "", body, 200)
				if replay["duplicate"] != true || first["receipt_id"] != replay["receipt_id"] {
					t.Fatal("event did not deduplicate after recovery")
				}
			}
		})
	}
}
