package core

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"gorm.io/gorm"
)

func dropAuditDashboardSchema(t *testing.T, db *gorm.DB) {
	t.Helper()
	for _, name := range []string{auditChronologicalIndex, auditFailureIndex} {
		if err := db.Migrator().DropIndex(&AuditEvent{}, name); err != nil {
			t.Fatal(err)
		}
	}
	if err := db.Delete(&SchemaMigration{}, "version = ?", CurrentSchemaVersion).Error; err != nil {
		t.Fatal(err)
	}
}

func auditTestConfig(c Config, vault *MemoryVault, verified bool) Config {
	c.AuditDashboard = &AuditDashboardConfig{ActiveCursorKey: "v1", CursorKeyRefs: map[string]string{"v1": "synthetic-audit-key"}, VerifiedBusinessActors: verified}
	_ = vault.Put("synthetic-audit-key", base64.StdEncoding.EncodeToString([]byte(strings.Repeat("k", 32))))
	return c
}

func auditDashboardTestApp(t *testing.T, verified bool) *App {
	t.Helper()
	base := testApp(t)
	vault := &MemoryVault{}
	config := auditTestConfig(base.Config, vault, verified)
	app, err := NewApp(config, base.DB, vault, base.Identity)
	if err != nil {
		t.Fatal(err)
	}
	return app
}

func insertDashboardAudit(t *testing.T, db *gorm.DB, id, actor, brand, category, status string, at, received time.Time) {
	t.Helper()
	source := "ops-core"
	if category == "BUSINESS" {
		source = "ops-p1-data"
	}
	if err := db.Create(&AuditEvent{ID: id, EventID: id, Source: source, ActorID: actor, BrandID: brand, ApplicationID: "synthetic-app",
		Action: "synthetic-action", Category: category, Status: status, OccurredAt: at, ReceivedAt: received}).Error; err != nil {
		t.Fatal(err)
	}
}

func assertAuditCount(t *testing.T, value *int64, expected int64) {
	t.Helper()
	if value == nil || *value != expected {
		t.Fatalf("want count %d, got %v", expected, value)
	}
}

func TestAuditDashboardSummary(t *testing.T) {
	app := auditDashboardTestApp(t, true)
	start := time.Date(2020, 5, 1, 0, 0, 0, 0, auditShanghai).UTC()
	asOf := start.Add(150 * time.Minute)
	insertDashboardAudit(t, app.DB, "excluded-before", "actor", "brand-a", "BUSINESS", "failed", start.Add(-time.Microsecond), asOf)
	insertDashboardAudit(t, app.DB, "failure", "actor", "brand-a", "BUSINESS", "failed", start, asOf)
	insertDashboardAudit(t, app.DB, "partial", "actor", "brand-b", "BUSINESS", "partial", start.Add(time.Hour), asOf)
	insertDashboardAudit(t, app.DB, "management", "service", "", "MANAGEMENT", "success", start.Add(2*time.Hour), asOf)
	insertDashboardAudit(t, app.DB, "excluded-late", "other", "brand-a", "BUSINESS", "failed", start.Add(time.Hour), asOf.Add(time.Microsecond))
	insertDashboardAudit(t, app.DB, "excluded-future", "other", "brand-a", "BUSINESS", "failed", asOf, asOf)
	summary, err := queryAuditSummary(app.DB, auditEventFilters{}, "", asOf, true, false)
	if err != nil {
		t.Fatal(err)
	}
	if summary.Date != "2020-05-01" || summary.Timezone != "Asia/Shanghai" || len(summary.Hourly) != 24 || summary.Coverage.Complete {
		t.Fatalf("invalid window or coverage: %+v", summary)
	}
	assertAuditCount(t, summary.Totals.AuditEvents, 3)
	assertAuditCount(t, summary.Totals.Employees, 1)
	assertAuditCount(t, summary.Totals.Failed, 1)
	assertAuditCount(t, summary.Hourly[0].Employees, 1)
	assertAuditCount(t, summary.Hourly[1].Employees, 1)
	assertAuditCount(t, summary.Hourly[2].Employees, 0)
	if !summary.Hourly[2].Partial || summary.Hourly[3].Partial || summary.Hourly[3].AuditEvents != nil {
		t.Fatal("invalid current or future bucket")
	}
	filtered, err := queryAuditSummary(app.DB, auditEventFilters{brandID: "brand-a"}, "", asOf, false, false)
	if err != nil || filtered.Totals.Employees != nil || filtered.Coverage.EmployeeScope != "UNVERIFIED" {
		t.Fatalf("unverified scope returned an employee count: %v", err)
	}
	assertAuditCount(t, filtered.Totals.AuditEvents, 1)
	raw, _ := json.Marshal(filtered)
	if !strings.Contains(string(raw), `"audited_employee_count":null`) {
		t.Fatal("null employee count missing from JSON")
	}
	path := "/statistics/audit-summary?date=2020-05-01&brand_id=brand-a"
	mgRequest(t, app, http.MethodGet, path, "", "", nil, 401)
	mgRequest(t, app, http.MethodGet, path, "user", "", nil, 403)
	mgRequest(t, app, http.MethodGet, path, "admin", "", nil, 200)
	for _, query := range []string{"date=2999-01-01", "date=1999-12-31", "date=2020-02-30", "date=2020-05-01&date=2020-05-01", "brand_id=%ZZ"} {
		mgRequest(t, app, http.MethodGet, "/statistics/audit-summary?"+query, "admin", "", nil, 422)
	}
}

func TestAuditDashboardManagementMetricsOptIn(t *testing.T) {
	testAuditDashboardManagementMetricsOptIn(t, auditDashboardTestApp(t, false))
}

func TestAuditDashboardManagementMetricsOptInPostgres(t *testing.T) {
	app, tx := localOutcomePostgres(t)
	app.Config.AuditDashboard = &AuditDashboardConfig{}
	if err := tx.AutoMigrate(&AuditEvent{}); err != nil {
		t.Fatal(err)
	}
	testAuditDashboardManagementMetricsOptIn(t, app)
}

func testAuditDashboardManagementMetricsOptIn(t *testing.T, app *App) {
	t.Helper()
	at := time.Date(2020, 5, 1, 1, 0, 0, 0, auditShanghai)
	events := []AuditEvent{
		{ID: "grant", EventID: "grant", Category: "MANAGEMENT", Action: "grant.create", Status: "success", BrandID: "brand-a"},
		{ID: "failed-grant", EventID: "failed-grant", Category: "MANAGEMENT", Action: "grant.create", Status: "failed", BrandID: "brand-a"},
		{ID: "account", EventID: "account", Category: "MANAGEMENT", Action: "employee.update", Status: "success", BrandID: "brand-a"},
		{ID: "other-brand", EventID: "other-brand", Category: "MANAGEMENT", Action: "membership.update", Status: "success", BrandID: "brand-b"},
		{ID: "business", EventID: "business", Category: "BUSINESS", Action: "grant.create", Status: "success", BrandID: "brand-a"},
	}
	for i := range events {
		events[i].Source, events[i].OccurredAt, events[i].ReceivedAt = "ops-core", at, at
	}
	if err := app.DB.Create(&events).Error; err != nil {
		t.Fatal(err)
	}
	read := func(actor, brand, view string, status int) auditSummaryResponse {
		t.Helper()
		req := httptest.NewRequest("GET", "/api/core/v1/statistics/audit-summary?date=2020-05-01&brand_id="+brand, nil)
		req.Header.Set("X-Synthetic-Identity", actor)
		if view != "" {
			req.Header.Set("X-Ops-Audit-Metrics", view)
		}
		w := httptest.NewRecorder()
		app.ServeHTTP(w, req)
		if w.Code != status {
			t.Fatalf("want status %d, got %d: %s", status, w.Code, w.Body.String())
		}
		var result auditSummaryResponse
		if status == 200 {
			if err := json.Unmarshal(w.Body.Bytes(), &result); err != nil {
				t.Fatal(err)
			}
		}
		return result
	}
	legacy := read("admin", "brand-a", "", 200)
	if legacy.Totals.ManagementEvents != nil || legacy.Totals.PermissionChanges != nil {
		t.Fatal("unexpected extra totals for legacy consumer")
	}
	optIn := read("admin", "brand-a", "management", 200)
	assertAuditCount(t, optIn.Totals.AuditEvents, 4)
	assertAuditCount(t, optIn.Totals.Failed, 1)
	assertAuditCount(t, optIn.Totals.ManagementEvents, 3)
	assertAuditCount(t, optIn.Totals.PermissionChanges, 1)
	if optIn.Hourly[1].ManagementEvents != nil || optIn.Hourly[1].PermissionChanges != nil {
		t.Fatal("management totals must not change hourly response")
	}
	empty := read("admin", "brand-empty", "management", 200)
	assertAuditCount(t, empty.Totals.ManagementEvents, 0)
	assertAuditCount(t, empty.Totals.PermissionChanges, 0)
	read("user", "brand-a", "management", 403)
}

func TestAuditDashboardDependencyFailureAndLegacyMode(t *testing.T) {
	app := auditDashboardTestApp(t, false)
	legacy := testApp(t)
	mgRequest(t, legacy, "GET", "/statistics/audit-summary", "admin", "", nil, 503)
	mgRequest(t, legacy, "GET", "/audit-events", "admin", "", nil, 200)
	mgRequest(t, legacy, "GET", "/statistics/usage", "admin", "", nil, 200)
	if err := app.DB.Migrator().DropTable(&AuditEvent{}); err != nil {
		t.Fatal(err)
	}
	paths := []string{"/statistics/audit-summary?date=2020-05-01",
		"/audit-events?sort=occurred_at_desc&occurred_from=2020-05-01T00:00:00Z&occurred_to=2020-05-02T00:00:00Z"}
	for _, path := range paths {
		body := mgRequest(t, app, "GET", path, "admin", "", nil, 503)
		if body["error"].(map[string]any)["code"] != "DEPENDENCY_UNAVAILABLE" {
			t.Fatalf("unexpected dependency error: %v", body)
		}
	}
}

func TestAuditDashboardChronologicalCursor(t *testing.T) {
	app := auditDashboardTestApp(t, false)
	at := time.Date(2020, 5, 1, 1, 2, 3, 123456000, time.UTC)
	for _, id := range []string{"A", "a", "a1", "Z"} {
		insertDashboardAudit(t, app.DB, id, "admin", "brand-a", "BUSINESS", "failed", at, at)
	}
	insertDashboardAudit(t, app.DB, "newer", "admin", "brand-b", "BUSINESS", "failed", at.Add(time.Microsecond), at)
	path := "/audit-events?sort=occurred_at_desc&occurred_from=2020-05-01T00:00:00Z&occurred_to=2020-05-02T00:00:00Z&status=failed&brand_id=brand-a&limit=2"
	page := mgRequest(t, app, http.MethodGet, path, "admin", "", nil, 200)
	if auditPageIDs(page) != "a1,a" {
		t.Fatalf("first page: %v", page)
	}
	token := page["next_cursor"].(string)
	next := mgRequest(t, app, http.MethodGet, path+"&cursor="+token, "admin", "", nil, 200)
	if auditPageIDs(next) != "Z,A" || next["next_cursor"] != nil {
		t.Fatalf("second page: %v", next)
	}
	mgRequest(t, app, http.MethodGet, path+"&cursor="+token, "admin", "", nil, 200)
	mgRequest(t, app, http.MethodGet, path+"&cursor="+token+"x", "admin", "", nil, 422)
	mgRequest(t, app, http.MethodGet, strings.Replace(path, "limit=2", "limit=1", 1)+"&cursor="+token, "admin", "", nil, 422)
	mgRequest(t, app, http.MethodGet, "/audit-events?status=failed", "admin", "", nil, 422)
	mgRequest(t, app, http.MethodGet, "/audit-events?sort=occurred_at_desc&occurred_from=2020-05-01T00:00:00Z&occurred_to=2020-06-02T00:00:00Z", "admin", "", nil, 422)
	if _, err := app.decodeAuditCursor(token, auditCursorContext(auditChronologicalQuery{
		Filters: auditEventFilters{brandID: "brand-a"}, From: time.Date(2020, 5, 1, 0, 0, 0, 0, time.UTC), To: time.Date(2020, 5, 2, 0, 0, 0, 0, time.UTC), Status: "failed", Limit: 2,
	}, Principal{Kind: "employee", EmployeeID: "admin", Subject: "admin"}), now().Add(auditCursorTTL)); err == nil {
		t.Fatal("expired cursor accepted")
	}
	if err := app.DB.Model(&Employee{}).Where("id = ?", "admin").Update("superadmin", false).Error; err != nil {
		t.Fatal(err)
	}
	mgRequest(t, app, http.MethodGet, path+"&cursor="+token, "admin", "", nil, 403)
}

func TestAuditDashboardFractionalTimeWindow(t *testing.T) {
	app := auditDashboardTestApp(t, false)
	testAuditDashboardFractionalTimeWindow(t, app)
}

func testAuditDashboardFractionalTimeWindow(t *testing.T, app *App) {
	t.Helper()
	from := time.Date(2026, 11, 13, 10, 0, 0, 100000000, time.UTC)
	to := from.Add(23456 * time.Microsecond)
	const brand = "audit-time-boundary"
	for _, event := range []struct {
		id string
		at time.Time
	}{
		{"audit-time-before", from.Add(-time.Microsecond)},
		{"audit-time-start", from},
		{"audit-time-before-end", to.Add(-time.Microsecond)},
		{"audit-time-end", to},
	} {
		insertDashboardAudit(t, app.DB, event.id, "audit-time-actor", brand, "BUSINESS", "failed", event.at, event.at)
	}
	for _, tc := range []struct {
		name       string
		from       string
		to         string
		wantStatus int
	}{
		{"one-digit-fraction", "2026-11-13T10:00:00.1Z", "2026-11-13T10:00:00.123456Z", http.StatusOK},
		{"six-digit-fraction", "2026-11-13T10:00:00.100000Z", "2026-11-13T10:00:00.123456Z", http.StatusOK},
		{"fraction-with-offset", "2026-11-13T18:00:00.1+08:00", "2026-11-13T15:30:00.123456+05:30", http.StatusOK},
		{"seven-digit-from", "2026-11-13T10:00:00.1000000Z", "2026-11-13T10:00:00.123456Z", http.StatusUnprocessableEntity},
		{"seven-digit-to", "2026-11-13T10:00:00.1Z", "2026-11-13T10:00:00.1234560Z", http.StatusUnprocessableEntity},
	} {
		t.Run(tc.name, func(t *testing.T) {
			params := url.Values{
				"sort": {"occurred_at_desc"}, "brand_id": {brand},
				"occurred_from": {tc.from}, "occurred_to": {tc.to},
			}
			body := mgRequest(t, app, http.MethodGet, "/audit-events?"+params.Encode(), "admin", "", nil, tc.wantStatus)
			if tc.wantStatus == http.StatusUnprocessableEntity {
				if code := body["error"].(map[string]any)["code"]; code != "VALIDATION_ERROR" {
					t.Fatalf("error code = %v, want VALIDATION_ERROR", code)
				}
				return
			}
			const want = "audit-time-before-end,audit-time-start"
			if got := auditPageIDs(body); got != want || body["next_cursor"] != nil {
				t.Fatalf("ids = %q, cursor = %v, want %q and no cursor", got, body["next_cursor"], want)
			}
		})
	}
}

func auditPageIDs(body map[string]any) string {
	var ids []string
	for _, row := range body["items"].([]any) {
		ids = append(ids, row.(map[string]any)["receipt_id"].(string))
	}
	return strings.Join(ids, ",")
}

func testAuditDashboardAcrossPools(t *testing.T, c Config, db, writer *gorm.DB, vault *MemoryVault, provider IdentityProvider, admin string) {
	t.Helper()
	cfg := auditTestConfig(c, vault, true)
	if err := RenewHAContract(cfg, db, vault); err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := RenewHAContract(c, db, vault); err != nil {
			t.Error(err)
		}
	}()
	first, err := NewApp(cfg, db, vault, provider)
	if err != nil {
		t.Fatal(err)
	}
	second, err := NewApp(cfg, writer, vault, provider)
	if err != nil {
		t.Fatal(err)
	}
	start := time.Date(2020, 5, 1, 0, 0, 0, 0, auditShanghai).UTC()
	brand := "snapshot-brand"
	when := start.Add(time.Hour).Add(123456 * time.Microsecond)
	insertDashboardAudit(t, writer, "audit-A", "audit-actor", brand, "BUSINESS", "failed", when, when)
	insertDashboardAudit(t, writer, "audit-a", "audit-actor", brand, "BUSINESS", "failed", when, when)
	insertDashboardAudit(t, writer, "audit-a1", "audit-other", brand, "BUSINESS", "failed", when, when)
	principal := Principal{Kind: "employee", EmployeeID: admin, Subject: admin}
	req := httptest.NewRequest("GET", "/api/core/v1/statistics/audit-summary?date=2020-05-01&brand_id="+brand, nil)
	if c.DatabaseDriver != "sqlite" {
		// Commit one row before the authorization table read establishes the
		// snapshot, and one after the table read but before the DB clock sample.
		before := writer.Begin()
		if before.Error != nil {
			t.Fatal(before.Error)
		}
		defer before.Rollback()
		insertDashboardAudit(t, before, "audit-before", "audit-other", brand, "BUSINESS", "failed", when, when)
		after := writer.Begin()
		if after.Error != nil {
			t.Fatal(after.Error)
		}
		defer after.Rollback()
		insertDashboardAudit(t, after, "audit-after", "audit-after-actor", brand, "BUSINESS", "failed", when, when)
		armed := true
		var afterCommitAt time.Time
		beforeHook := "test:audit_snapshot_before_commit"
		afterHook := "test:audit_snapshot_after_commit"
		if err := db.Callback().Query().Before("gorm:query").Register(beforeHook, func(tx *gorm.DB) {
			if armed && tx.Statement.Table == "employees" {
				_ = tx.AddError(before.Commit().Error)
			}
		}); err != nil {
			t.Fatal(err)
		}
		defer db.Callback().Query().Remove(beforeHook)
		if err := db.Callback().Query().After("gorm:query").Register(afterHook, func(tx *gorm.DB) {
			if armed && tx.Statement.Table == "employees" {
				armed = false
				if err := after.Commit().Error; err != nil {
					_ = tx.AddError(err)
					return
				}
				var err error
				afterCommitAt, err = auditSnapshotTime(writer)
				_ = tx.AddError(err)
			}
		}); err != nil {
			t.Fatal(err)
		}
		defer db.Callback().Query().Remove(afterHook)
		out, err := first.readAuditSummary(db, req, principal)
		if err != nil {
			t.Fatal(err)
		}
		summary := out.(auditSummaryResponse)
		for _, counts := range []auditSummaryCounts{summary.Totals, summary.Hourly[1].auditSummaryCounts} {
			assertAuditCount(t, counts.AuditEvents, 4)
			assertAuditCount(t, counts.Failed, 4)
			assertAuditCount(t, counts.Employees, 2)
		}
		if afterCommitAt.IsZero() || summary.AsOf.Before(afterCommitAt) {
			t.Fatal("unexpected as_of")
		}
		out, err = first.readAuditSummary(db, req, principal)
		if err != nil {
			t.Fatal(err)
		}
		summary = out.(auditSummaryResponse)
		for _, counts := range []auditSummaryCounts{summary.Totals, summary.Hourly[1].auditSummaryCounts} {
			assertAuditCount(t, counts.AuditEvents, 5)
			assertAuditCount(t, counts.Failed, 5)
			assertAuditCount(t, counts.Employees, 3)
		}
		cutoff := summary.AsOf
		insertDashboardAudit(t, writer, "audit-cutoff", "audit-equal", brand, "BUSINESS", "failed", when, cutoff)
		insertDashboardAudit(t, writer, "audit-cutoff-late", "audit-late", brand, "BUSINESS", "failed", when, cutoff.Add(time.Microsecond))
		summary, err = queryAuditSummary(db, auditEventFilters{brandID: brand}, "2020-05-01", cutoff, true, false)
		if err != nil {
			t.Fatal(err)
		}
		for _, counts := range []auditSummaryCounts{summary.Totals, summary.Hourly[1].auditSummaryCounts} {
			assertAuditCount(t, counts.AuditEvents, 6)
			assertAuditCount(t, counts.Failed, 6)
			assertAuditCount(t, counts.Employees, 4)
		}
	}
	t.Run("FractionalTimeWindow", func(t *testing.T) {
		testAuditDashboardFractionalTimeWindow(t, second)
	})
	// Isolate the byte-order fixture from the snapshot test rows.
	path := "/audit-events?sort=occurred_at_desc&occurred_from=2020-04-30T16:00:00Z&occurred_to=2020-05-01T16:00:00Z&status=failed&brand_id=" + brand + "&actor_id=audit-actor&limit=1"
	page := mgRequest(t, first, "GET", path, "admin", "", nil, 200)
	if auditPageIDs(page) != "audit-a" {
		t.Fatalf("unexpected byte-order page: %v", page)
	}
	token := page["next_cursor"].(string)
	if page := mgRequest(t, second, "GET", path+"&cursor="+token, "admin", "", nil, 200); auditPageIDs(page) != "audit-A" {
		t.Fatalf("unexpected keyset page: %v", page)
	}

	// Stage both keys on each replica, then switch the signing version.
	rotation := *cfg.AuditDashboard
	rotation.CursorKeyRefs = map[string]string{"v1": "synthetic-audit-key", "v2": "synthetic-audit-key-2"}
	_ = vault.Put("synthetic-audit-key-2", base64.StdEncoding.EncodeToString([]byte(strings.Repeat("m", 32))))
	cfg.AuditDashboard = &rotation
	if err := RenewHAContract(cfg, db, vault); err != nil {
		t.Fatal(err)
	}
	stage, err := NewApp(cfg, db, vault, provider)
	if err != nil {
		t.Fatal(err)
	}
	mgRequest(t, stage, "GET", path+"&cursor="+token, "admin", "", nil, 200)
	rotated := rotation
	rotated.ActiveCursorKey = "v2"
	cfg.AuditDashboard = &rotated
	if err := RenewHAContract(cfg, db, vault); err != nil {
		t.Fatal(err)
	}
	mgRequest(t, stage, "GET", path+"&cursor="+token, "admin", "", nil, 503)
	second, err = NewApp(cfg, writer, vault, provider)
	if err != nil {
		t.Fatal(err)
	}
	mgRequest(t, second, "GET", path+"&cursor="+token, "admin", "", nil, 200)
	_ = vault.Put("synthetic-audit-key-2", base64.StdEncoding.EncodeToString([]byte(strings.Repeat("q", 32))))
	if _, err := NewApp(cfg, writer, vault, provider); err == nil || err.Error() != "HA_CONTRACT_MISMATCH" {
		t.Fatalf("mismatched HA key admitted: %v", err)
	}
	_ = vault.Put("synthetic-audit-key-2", base64.StdEncoding.EncodeToString([]byte(strings.Repeat("m", 32))))
	if err := vault.Delete("synthetic-audit-key-2"); err != nil {
		t.Fatal(err)
	}
	var api *APIError
	if _, err := NewApp(cfg, writer, vault, provider); !errors.As(err, &api) || api.Code != "SECRET_UNAVAILABLE" {
		t.Fatalf("missing HA key admitted: %v", err)
	}
	_ = vault.Put("synthetic-audit-key-2", base64.StdEncoding.EncodeToString([]byte(strings.Repeat("m", 32))))
	newToken := mgRequest(t, second, "GET", path, "admin", "", nil, 200)["next_cursor"].(string)
	retired := rotated
	retired.CursorKeyRefs = map[string]string{"v2": "synthetic-audit-key-2"}
	cfg.AuditDashboard = &retired
	if err := RenewHAContract(cfg, db, vault); err != nil {
		t.Fatal(err)
	}
	second, err = NewApp(cfg, writer, vault, provider)
	if err != nil {
		t.Fatal(err)
	}
	mgRequest(t, second, "GET", path+"&cursor="+token, "admin", "", nil, 422)
	mgRequest(t, second, "GET", path+"&cursor="+newToken, "admin", "", nil, 200)
}

func testAuditDashboardQueryPlans(t *testing.T, db *gorm.DB) {
	t.Helper()
	// A synthetic plan probe exercises index selection on both engines. The
	// operational capacity gate still needs an agreed SIT data profile.
	const events = 24000
	start := time.Date(2021, 1, 1, 0, 0, 0, 0, time.UTC)
	for batch := 0; batch < events; batch += 400 {
		rows := make([]AuditEvent, 0, 400)
		for n := batch; n < batch+400; n++ {
			at := start.Add(time.Duration(n) * 9 * time.Minute)
			id := fmt.Sprintf("audit-plan-%06d", n)
			status := "success"
			if n%11 == 0 {
				status = "failed"
			}
			rows = append(rows, AuditEvent{ID: id, EventID: id, Source: "ops-p1-data", ActorID: fmt.Sprintf("audit-actor-%03d", n%151),
				BrandID: fmt.Sprintf("audit-brand-%02d", n%17), ApplicationID: "audit-plan-app", Category: "BUSINESS", Status: status,
				OccurredAt: at, ReceivedAt: at})
		}
		if err := db.Create(&rows).Error; err != nil {
			t.Fatal(err)
		}
	}
	analyze := "ANALYZE audit_events"
	if db.Dialector.Name() == "mysql" {
		analyze = "ANALYZE TABLE audit_events"
	}
	if err := db.Exec(analyze).Error; err != nil {
		t.Fatal(err)
	}
	id := auditByteOrder(db, "id")
	const rangeSQL = " FROM audit_events WHERE occurred_at >= ? AND occurred_at < ?"
	daily := start.AddDate(0, 3, 1)
	end := daily.Add(24 * time.Hour)
	month := end.AddDate(0, 0, -31)
	position := end.AddDate(0, 0, -24)
	for _, plan := range []struct {
		name string
		sql  string
		args []any
	}{
		{"daily", "SELECT COUNT(*) AS event_count, COUNT(DISTINCT CASE WHEN category = 'BUSINESS' AND actor_id <> '' AND source IN ('ops-p1-data', 'ops-p2-image', 'ops-p3-config', 'ops-p4-review') THEN " +
			auditByteOrder(db, "actor_id") + " END) AS employee_count, COALESCE(SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END), 0) AS failed_count" +
			rangeSQL + " AND received_at <= ? AND category IN ('BUSINESS','MANAGEMENT')", []any{daily, end, end}},
		{"hourly", "SELECT " + auditHourExpression(db) + " AS bucket, COUNT(*)" + rangeSQL +
			" AND received_at <= ? AND category IN ('BUSINESS','MANAGEMENT') GROUP BY bucket", []any{daily, end, end}},
		{"first", "SELECT *" + rangeSQL + " AND status = 'failed' ORDER BY occurred_at DESC, " + id + " DESC LIMIT 51", []any{month, end}},
		{"next", "SELECT *" + rangeSQL + " AND status = 'failed' AND occurred_at <= ? AND (occurred_at < ? OR (occurred_at = ? AND " +
			id + " < ?)) ORDER BY occurred_at DESC, " + id + " DESC LIMIT 51", []any{month, end, position, position, position, "audit-plan-011025"}},
	} {
		var lines []string
		if err := db.Raw("EXPLAIN ANALYZE "+plan.sql, plan.args...).Scan(&lines).Error; err != nil {
			t.Fatal(err)
		}
		output := strings.Join(lines, "\n")
		t.Logf("%s (%d synthetic rows):\n%s", plan.name, events, output)
		if !strings.Contains(output, auditChronologicalIndex) && !strings.Contains(output, auditFailureIndex) {
			t.Fatalf("%s did not use an audit time index", plan.name)
		}
		if plan.name == "next" && db.Dialector.Name() == "postgres" {
			indexBound := false
			for _, line := range lines {
				if strings.Contains(line, "Index Cond:") && strings.Contains(line, position.Format("2006-01-02 15:04:05")) {
					indexBound = true
				}
			}
			if !indexBound {
				t.Fatal("PostgreSQL did not use the cursor time as an index bound")
			}
		}
	}
}

func TestAuditDashboardMigrationPreservesRows(t *testing.T) {
	verifyAuditDashboardMigration(t, testApp(t).DB)
}

func verifyAuditDashboardMigration(t *testing.T, db *gorm.DB) {
	t.Helper()
	at := now()
	insertDashboardAudit(t, db, "existing-audit", "actor", "brand-a", "BUSINESS", "failed", at, at)
	dropAuditDashboardSchema(t, db)
	if err := checkHASchema(db); err == nil {
		t.Fatal("HA accepted incomplete schema")
	}
	for range 2 {
		if err := Migrate(db); err != nil {
			t.Fatal(err)
		}
	}
	var row AuditEvent
	if err := db.First(&row, "id = ?", "existing-audit").Error; err != nil || row.Status != "failed" {
		t.Fatalf("audit record not preserved: %v", err)
	}
	if err := db.Migrator().DropIndex(&AuditEvent{}, auditChronologicalIndex); err != nil {
		t.Fatal(err)
	}
	if err := Migrate(db); err == nil {
		t.Fatal("missing audit index accepted")
	}
	// Restore only the synthetic fixture so the following integration cases
	// can use the migrated database.
	if err := db.Migrator().DropIndex(&AuditEvent{}, auditFailureIndex); err != nil {
		t.Fatal(err)
	}
	if err := db.Delete(&SchemaMigration{}, "version = ?", CurrentSchemaVersion).Error; err != nil {
		t.Fatal(err)
	}
	if err := Migrate(db); err != nil {
		t.Fatal(err)
	}
	if err := db.Delete(&AuditEvent{}, "id = ?", row.ID).Error; err != nil {
		t.Fatal(err)
	}
}
