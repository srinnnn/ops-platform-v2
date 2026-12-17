//go:build baseplatform

package core

import (
	"encoding/json"
	"testing"
)

// AF and HCO have a separate activity projection. The remaining seven use
// the same workspace filters, even when their result receipts differ.
func TestReviewCollectionDispatchAndAuditAcrossRegisteredPilots(t *testing.T) {
	t.Setenv("OPS_P4_AAPE_BRAND_ID", syntheticaapeBrand)
	t.Setenv("OPS_P4_AAPE_SHOP_ID", "98123")
	t.Setenv("OPS_P4_NESPRESSO_BRAND_ID", syntheticnespressoBrand)
	t.Setenv("OPS_P4_NESPRESSO_SHOP_ID", "98123")
	for _, tool := range []string{"bape", "rapido", "columbia", "rituals", "aape", "biore", "nespresso"} {
		t.Run(tool, func(t *testing.T) {
			f := newP4RegisteredFixture(t, tool)
			admin := companyMonitorAdmin(t, f.a, "synthetic-csrf")
			scope := workspaceScope{service: f.a.Config.SharedWorkload.ServiceID, module: "P4", brand: f.brand, app: f.app}
			var task, eid string
			if tool == "biore" {
				task, eid = f.queueBiore(t)
			} else {
				task = newID()
				f.send(t, "POST", f.workspacePath(), "", f.workspace, f.source(task), 201)
				f.prepareOriginal(t, task)
				envelope := f.envelope(task)
				if tool == "rituals" {
					f.reserveRituals(t, task, envelope)
				}
				eid = mapString(f.send(t, "POST", "/automation/my-review-executions", f.login, "", envelope, 202), "execution_id")
			}
			// Simulate a stale Functions summary while the real execution proceeds.
			var row serviceTaskWorkspace
			if err := f.a.DB.Take(&row, "task_id = ?", task).Error; err != nil {
				t.Fatal(err)
			}
			var public map[string]any
			if err := json.Unmarshal([]byte(row.Summary), &public); err != nil {
				t.Fatal(err)
			}
			public["created_at"] = "2026-12-14T16:00:00Z"
			public["state"] = "QUEUED"
			public["execution_id"] = eid
			f.send(t, "PUT", f.workspacePath()+"/"+task, "", f.workspace, replaceWorkspaceRequest{ExpectedRevision: row.Revision, Payload: json.RawMessage(row.Payload), Summary: mustJSON(public)}, 200)
			token, _, assigned := f.claimReview(t, task, eid)
			path := "/automation/executions/" + eid + "/events"
			running := copyMap(assigned)
			running["message_type"], running["status"], running["event_revision"], running["event_id"] = "EXECUTION_REPORT", "RUNNING", 1, newID()
			running["progress"], running["result_ref"], running["error_code"] = 1, nil, nil
			f.send(t, "POST", path, "", token, running, 200)
			failed := copyMap(running)
			failed["status"], failed["event_revision"], failed["event_id"], failed["error_code"] = "FAILED", 2, newID(), "COLLECTION_FAILED"
			for range 2 {
				f.send(t, "POST", path, "", token, failed, 200)
			}
			base := "&date_basis=task_created&from=2026-12-15&to=2026-12-15"
			query := func(suffix, filter string) map[string]any {
				t.Helper()
				return f.send(t, "GET", reviewPath(scope, suffix)+base+filter, admin, "", nil, 200)
			}
			f.send(t, "GET", reviewPath(scope, "/summary")+base, f.login, "", nil, 403)
			stats := query("/summary", "")
			if stats["source_state"] != "AVAILABLE" || stats["total"] != float64(1) || stats["result_count"] != float64(0) || stats["technical_failure_count"] != float64(1) || stats["exception_count"] != float64(1) || stats["business_difference_count"] != float64(0) {
				t.Errorf("actual failure not represented: %v", stats)
			}
			for filter, want := range map[string]int{"&exception=true": 1, "&state=FAILED&employee_id=user": 1, "&exception=technical_failure": 1, "&exception=business_difference": 0, "&employee_id=admin": 0} {
				if query("/summary", filter)["total"] != float64(want) || len(mrItems(t, query("", filter))) != want {
					t.Errorf("summary/list mismatch for %s", filter)
				}
			}
			detail := query("/"+task, "")
			if detail["state"] != "FAILED" || detail["execution_id"] != eid || detail["task_id"] != task || detail["brand_id"] != f.brand {
				t.Errorf("stale detail %v", detail["state"])
			}
			var claimed AuditEvent
			if err := f.a.DB.Take(&claimed, "action = ? AND brand_id = ? AND application_id = ?", "automation.execution.claim", f.brand, f.app).Error; err != nil {
				t.Fatal(err)
			}
			usage := f.send(t, "GET", "/statistics/usage?module_id=P4&brand_id="+f.brand+"&application_id="+f.app+"&actor_id=user&action=automation.execution.claim&date="+claimed.OccurredAt.In(auditShanghai).Format("2006-01-02"), admin, "", nil, 200)
			if rows := mrItems(t, usage); len(rows) != 1 || rows[0]["count"] != float64(1) || rows[0]["category"] != "MANAGEMENT" || usage["business_execute_count"] != float64(0) {
				t.Errorf("unexpected audit totals %v", usage)
			}
			trace := detail["trace"].(map[string]any)["audit_events"].(map[string]any)
			counts := map[string]int{}
			for _, event := range mrItems(t, trace) {
				counts[mapString(event, "action")]++
			}
			if counts["automation.execution.claim"] != 1 || counts["automation.review_session.redeem"] != 1 || counts["automation.execution.event"] != 2 {
				t.Errorf("missing or duplicate audit links: %v", counts)
			}
		})
	}
}
