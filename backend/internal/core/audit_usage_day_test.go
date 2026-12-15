package core

import (
	"net/url"
	"testing"
	"time"
)

// Verify the same scoped daily read used by Portal after a real handler ran.
func checkManagementUsage(t *testing.T, a *App, actor, brand, app, module, action, status string, count int) {
	t.Helper()
	q := url.Values{"actor_id": {actor}, "action": {action}}
	if brand != "" {
		q.Set("brand_id", brand)
	}
	if app != "" {
		q.Set("application_id", app)
		q.Set("module_id", module)
	}
	var events []AuditEvent
	if err := a.DB.Where("actor_id = ? AND brand_id = ? AND application_id = ? AND action = ?", actor, brand, app, action).Find(&events).Error; err != nil {
		t.Fatal(err)
	}
	if len(events) != count {
		t.Fatalf("%s: got %d events, want %d", action, len(events), count)
	}
	byDay := map[string]int{}
	for _, event := range events {
		byDay[event.OccurredAt.In(auditShanghai).Format(time.DateOnly)]++
	}
	for day, n := range byDay {
		q.Set("date", day)
		page := mgRequest(t, a, "GET", "/statistics/usage?"+q.Encode(), "admin", "", nil, 200)
		items := mrItems(t, page)
		if len(items) != 1 || items[0]["category"] != "MANAGEMENT" || items[0]["action"] != action ||
			items[0]["status"] != status || items[0]["count"] != float64(n) || items[0]["module_id"] != module ||
			items[0]["actor_id"] != actor || items[0]["brand_id"] != brand || items[0]["application_id"] != app ||
			page["business_execute_count"] != float64(0) {
			t.Fatal(action, page)
		}
	}
}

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

func TestAdminReportAndReviewUsage(t *testing.T) {
	a, brand := auditTestApp(t)
	a.Config.AuditDashboard = &AuditDashboardConfig{VerifiedBusinessActors: true}
	a.Identity.(*SyntheticIdentity).Principals["review"] = Principal{Subject: "review", Kind: "service", EmployeeID: "admin", SourceApplication: "ops-p4-review", Scopes: map[string]bool{"audit.event.append": true}}
	mgWrite(t, a, "POST", "/applications", map[string]any{"application_id": "review", "module_id": "P4", "name": "合成复查", "actions": []string{"execute"}}, 201)
	mgWrite(t, a, "PUT", "/brands/"+brand+"/applications/review", map[string]any{"module_id": "P4", "enabled": true, "expected_revision": 0, "reason": "fixture"}, 200)
	at := now().Add(-time.Second)
	for _, tc := range []struct{ actor, task, kind, status string }{
		{"service", "daily1", "REPORT_COMPLETED", "success"},
		{"review", "clean", "review.result", "success"},
		{"review", "difference", "review.result.difference", "success"},
		{"review", "unknown", "review.result", "partial"},
	} {
		body := auditPayload(brand)
		body["event_id"], body["event_type"], body["status"] = tc.task+".result", tc.kind, tc.status
		body["occurred_at"], body["duration_ms"] = at, nil
		body["resource_id"], body["task_id"], body["correlation_id"] = tc.task, tc.task, tc.task
		body["resource_type"] = "report"
		if tc.actor == "review" {
			body["module_id"], body["application_id"], body["source_application"], body["resource_type"] = "P4", "review", "ops-p4-review", "review"
		}
		first := mgRequest(t, a, "POST", "/audit-events", tc.actor, "", body, 202)
		replay := mgRequest(t, a, "POST", "/audit-events", tc.actor, "", body, 200)
		if first["receipt_id"] != replay["receipt_id"] || replay["duplicate"] != true {
			t.Fatal("replay changed audit identity")
		}
	}
	path := "/statistics/usage?date=" + at.In(auditShanghai).Format(time.DateOnly) + "&brand_id=" + brand
	for filter, count := range map[string]float64{"": 3, "&module_id=P1": 1, "&module_id=P4&application_id=review": 2} {
		page := mgRequest(t, a, "GET", path+filter, "admin", "", nil, 200)
		if page["business_execute_count"] != count || page["business_employee_count"] != float64(1) {
			t.Fatal(page)
		}
	}
	events := mrItems(t, mgRequest(t, a, "GET", "/audit-events?brand_id="+brand+"&application_id=review", "admin", "", nil, 200))
	want := map[string]string{"clean": "success", "difference": "success", "unknown": "partial"}
	for _, event := range events {
		if event["category"] != "BUSINESS" {
			continue
		}
		details := event["details"].(map[string]any)
		task := details["task_id"].(string)
		if task == "unknown" && (event["source_application"] != "ops-p4-review" || event["action"] != "execute" || details["event_type"] != "review.result") {
			t.Fatal(event)
		}
		if want[task] != event["status"] || details["duration_ms"] != nil || (task == "difference") != (details["review_outcome"] == "FAIL") {
			t.Fatal(event)
		}
		delete(want, task)
	}
	if len(want) != 0 {
		t.Fatal(want)
	}
}
