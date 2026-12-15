package core

import (
	"testing"
	"time"
)

func TestAdminUsageDay(t *testing.T) {
	a, b := auditTestApp(t)
	day := now().In(auditShanghai).AddDate(0, 0, -1)
	start := time.Date(day.Year(), day.Month(), day.Day(), 0, 0, 0, 0, auditShanghai)
	for i, row := range []struct {
		kind, action, person, brand, app string
		offset                           time.Duration
	}{
		{"BUSINESS", "execute", "a", b, "daily", 0},
		{"BUSINESS", "execute", "a", "another", "daily", time.Hour},
		{"BUSINESS", "execute", "z", b, "daily", -time.Nanosecond},
		{"BUSINESS", "execute", "z", b, "daily", 24 * time.Hour},
		{"BUSINESS", "execute", "fixture", "another", "daily", time.Second},
		{"BUSINESS", "execute", "untrusted", "another", "daily", time.Second},
		{"MANAGEMENT", "automation.review_start.poll", "worker", b, "daily", time.Second},
		{"AUTHENTICATION", "identity.login.success", "b", "", "", 2 * time.Second},
		{"AUTHENTICATION", "identity.login.success", "b", "", "", 3 * time.Second},
	} {
		ev := AuditEvent{ID: newID(), Source: "ops-core", EventID: newID(), ActorID: row.person, BrandID: row.brand, ApplicationID: row.app, Action: row.action, Status: "success", Category: row.kind, ContentHash: digest(i), OccurredAt: start.Add(row.offset).UTC(), ReceivedAt: now().Add(-time.Millisecond)}
		if row.kind == "BUSINESS" && row.person != "untrusted" {
			ev.Source = "ops-p1-data"
		}
		if row.person == "fixture" {
			ev.Source = platformValidationSource
		}
		if err := a.DB.Create(&ev).Error; err != nil {
			t.Fatal(err)
		}
	}
	path := "/statistics/usage?date=" + start.Format(time.DateOnly)
	d := mgRequest(t, a, "GET", path, "admin", "", nil, 200)
	if d["business_employee_count"] != nil {
		t.Fatal("unverified users reported")
	}
	a.Config.AuditDashboard = &AuditDashboardConfig{VerifiedBusinessActors: true}
	d = mgRequest(t, a, "GET", path, "admin", "", nil, 200)
	if d["business_employee_count"] != float64(1) || d["login_employee_count"] != float64(1) || d["business_execute_count"] != float64(2) {
		t.Fatal(d)
	}
	scope := path + "&module_id=P1&application_id=daily&action=execute&brand_id=" + b
	d = mgRequest(t, a, "GET", scope, "admin", "", nil, 200)
	if d["login_employee_count"] != nil || len(d["items"].([]any)) != 1 || d["business_execute_count"] != float64(1) {
		t.Fatal(d)
	}
	mgRequest(t, a, "GET", path+"&date=2026-01-01", "admin", "", nil, 422)
	mgRequest(t, a, "GET", path, "user", "", nil, 403)
}
func TestAuditOptionalDuration(t *testing.T) {
	a, b := auditTestApp(t)
	for i, v := range []any{nil, 0, 42} {
		body := auditPayload(b)
		body["duration_ms"] = v
		body["event_id"] = newID()
		first := mgRequest(t, a, "POST", "/audit-events", "service", "", body, 202)
		mgRequest(t, a, "POST", "/audit-events", "service", "", body, 200)
		var row AuditEvent
		if err := a.DB.Take(&row, "id = ?", first["receipt_id"]).Error; err != nil {
			t.Fatal(err)
		}
		value, present := row.Details["duration_ms"]
		if !present || i == 0 && value != nil || i > 0 && value != float64(v.(int)) {
			t.Fatal(value)
		}
	}
	body := auditPayload(b)
	body["event_type"] = "review.result.difference"
	mgRequest(t, a, "POST", "/audit-events", "service", "", body, 422)
}
