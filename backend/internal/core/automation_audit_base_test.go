//go:build baseplatform

package core

import (
	"strings"
	"testing"
	"time"
)

func TestAutomationAuditReviewGrants(t *testing.T) {
	for _, brand := range []string{anfToolkitBrand, hcoToolkitBrand} {
		t.Run(brand, func(t *testing.T) {
			c := startFixture(t, brand)
			c.poll(t, portableTestProof(t), false)
			ids := map[string]string{}
			for _, task := range []string{"auto-task", "manual-task"} {
				id := c.queue(t, task)
				ids[task] = id
				proof := portableTestProof(t)
				if task == "auto-task" {
					for range 2 {
						c.send(t, "POST", startPath, c.login, "", c.input(id, task), 200)
					}
					for range 2 {
						c.poll(t, proof, true)
					}
				} else {
					approval := map[string]any{"brand_id": brand, "application_id": anfHcoToolkitApp, "task_id": task, "code_challenge": reviewProofDigest(proof)}
					for range 2 {
						c.send(t, "POST", "/automation/my-review-session-grants", c.login, "", approval, 200)
					}
				}
				var grant map[string]any
				for range 2 {
					grant = c.send(t, "POST", "/automation/review-session-grants/redeem", "", "", map[string]any{"code_verifier": proof, "collection_source_protocol": reviewSourceProtocol}, 200)
				}
				if task == "auto-task" {
					token := grant["device_bearer"].(string)
					path := "/automation/resources/" + grant["resource_id"].(string)
					hb := c.send(t, "POST", path+"/heartbeats", "", token, map[string]any{"resource_generation": 1, "expected_revision": 1, "event_id": newID(), "runtime_version": "1.0.0", "observed_at": now().Format(time.RFC3339Nano)}, 200)
					claim := map[string]any{"resource_generation": 1, "expected_revision": hb["revision"], "idempotency_key": newID()}
					for range 2 {
						c.send(t, "POST", path+"/claims", "", token, claim, 200)
					}
				}
			}
			admin := portableTestProof(t)
			if err := c.a.DB.Create(&LoginSession{SessionHash: textHash(admin), CSRFHash: textHash("fixture-csrf"), EmployeeID: "admin", Active: true, ExpiresAt: now().Add(time.Hour)}).Error; err != nil {
				t.Fatal(err)
			}
			path := "/audit-events?brand_id=" + brand + "&application_id="
			counts := map[string]int{}
			for _, item := range c.send(t, "GET", path+anfHcoToolkitApp, admin, "", nil, 200)["items"].([]any) {
				ev := item.(map[string]any)
				action := mapString(ev, "action")
				if !strings.HasPrefix(action, "automation.review_") && action != "automation.execution.claim" && action != "automation.execution.submit" {
					continue
				}
				d := ev["details"].(map[string]any)
				task := mapString(d, "task_id")
				if (strings.HasPrefix(action, "automation.review_") && len(d) != 4) || ids[task] == "" || ids[task] != d["execution_id"] || d["module_id"] != "P4" || d["employee_id"] != "user" || ev["actor_id"] != "user" || ev["category"] != "MANAGEMENT" || ev["application_id"] != anfHcoToolkitApp || ev["brand_id"] != brand {
					t.Fatal("wrong dimensions or sensitive fields", action)
				}
				counts[task+"/"+action]++
			}
			for _, k := range []string{"auto-task/automation.execution.submit", "manual-task/automation.execution.submit", "auto-task/automation.execution.claim", "auto-task/automation.review_start.approve", "auto-task/automation.review_start.poll", "auto-task/automation.review_session.redeem", "manual-task/automation.review_session.approve", "manual-task/automation.review_session.redeem"} {
				if counts[k] != 1 {
					t.Fatal(k, counts)
				}
			}
			var usage float64
			for _, item := range c.send(t, "GET", "/statistics/usage", admin, "", nil, 200)["items"].([]any) {
				row := item.(map[string]any)
				if row["brand_id"] == brand && row["actor_id"] == "user" && row["category"] == "MANAGEMENT" && row["status"] == "success" {
					if _, bad := ids[mapString(row, "application_id")]; bad {
						t.Fatal("usage split by task")
					}
					if row["application_id"] == anfHcoToolkitApp {
						usage += row["count"].(float64)
					}
				}
			}
			if usage < float64(len(counts)) {
				t.Fatal("events missing in application usage", usage)
			}
			for task := range ids {
				if len(c.send(t, "GET", path+task, admin, "", nil, 200)["items"].([]any)) != 0 {
					t.Fatal("task used as application")
				}
			}
		})
	}
}

func TestAutomationAuditScheduleLifecycle(t *testing.T) {
	for _, tc := range []struct{ change, action, actor, state, reason string }{
		{"due", "dispatch", "ops-core", "DISPATCHED", ""},
		{"cancel", "cancel", "user", "CANCELLED", ""},
		{"expired", "block", "ops-core", "BLOCKED", "EXECUTION_EXPIRED"},
		{"revoked", "block", "ops-core", "BLOCKED", "AUTHORIZATION_DENIED"},
		{"binding", "block", "ops-core", "BLOCKED", "BINDING_UNAVAILABLE"},
		{"conflict", "block", "ops-core", "BLOCKED", "EXECUTION_STATE_CONFLICT"},
	} {
		t.Run(tc.change, func(t *testing.T) {
			f := newReleasedReviewFixture(t, anfToolkitBrand)
			task := "plan-" + tc.change
			plan := f.prepareSchedule(t, task, now().Add(time.Minute))
			db := f.a.DB
			past := now().Add(-time.Minute)
			if err := db.Model(&reviewSchedule{}).Where("id = ?", plan["schedule_id"]).Update("due_at", past).Error; err != nil {
				t.Fatal(err)
			}
			var err error
			switch tc.change {
			case "cancel":
				for range 2 {
					f.send(t, "POST", "/automation/my-review-schedules/"+mapString(plan, "schedule_id")+"/cancellations", f.login, "", nil, 200)
				}
			case "expired":
				err = db.Model(&Execution{}).Where("id = ?", plan["execution_id"]).Update("expires_at", past).Error
			case "conflict":
				err = db.Model(&Execution{}).Where("id = ?", plan["execution_id"]).Update("state", "CANCELLED").Error
			case "revoked":
				err = db.Model(&Grant{}).Where("employee_id = ? AND brand_id = ?", "user", f.brand).Update("status", "REVOKED").Error
			case "binding":
				err = db.Model(&serviceTaskBinding{}).Where("execution_id = ?", plan["execution_id"]).Update("expires_at", past).Error
			}
			if err != nil {
				t.Fatal(err)
			}
			for range 2 {
				if err := f.a.DispatchReviewSchedules(t.Context()); err != nil {
					t.Fatal(err)
				}
			}
			var events []AuditEvent
			if err := db.Where("action IN ?", []string{"automation.execution.submit", "automation.schedule." + tc.action}).Find(&events).Error; err != nil {
				t.Fatal(err)
			}
			if len(events) != 2 {
				t.Fatal("expected one submission and one transition", len(events))
			}
			for _, event := range events {
				d := event.Details
				if event.Category != "MANAGEMENT" || event.BrandID != f.brand || event.ApplicationID != anfHcoToolkitApp || d["employee_id"] != "user" || d["module_id"] != "P4" || d["execution_id"] != plan["execution_id"] || d["task_id"] != task || d["schedule_id"] != plan["schedule_id"] || d["scheduled_for"] == nil {
					t.Fatal("bad schedule link", event.Action)
				}
				if event.Action == "automation.execution.submit" {
					if d["schedule_state"] != "SCHEDULED" || event.ActorID != "user" {
						t.Fatal("submission")
					}
				} else if d["schedule_state"] != tc.state || mapString(d, "reason_code") != tc.reason || event.ActorID != tc.actor || (event.Status == "failed") != (tc.action == "block") {
					t.Fatal(event.Action, event.ActorID, d)
				}
			}
			var row serviceTaskWorkspace
			if err := db.Take(&row, "task_id = ?", task).Error; err != nil {
				t.Fatal(err)
			}
			scope := workspaceScope{service: f.a.Config.SharedWorkload.ServiceID, module: "P4", app: anfHcoToolkitApp, brand: f.brand}
			trace := afReviewCollectionTrace(db, scope, row)
			items := trace["audit_events"].(map[string]any)["items"].([]map[string]any)
			found := 0
			for _, item := range items {
				if item["action"] == "automation.schedule."+tc.action {
					found++
				}
			}
			if found != 1 {
				t.Fatal("transition absent or duplicated in trace", trace["audit_events"])
			}
		})
	}
}

func TestAutomationAuditWorkspaceLifecycle(t *testing.T) {
	for _, kind := range []string{"failed", "expired", "lost"} {
		t.Run(kind, func(t *testing.T) {
			task := "service-" + kind
			f := servicePrepared(t, task)
			path := serviceExecutionPath(f, task)
			due := now().Add(time.Minute)
			created := workspaceExecutionHTTP(t, f, "POST", path, "create", map[string]any{"expected_revision": 2, "due_at": due}, 202, false)
			eid := created["execution_id"]
			db := f.a.DB
			past := now().Add(-time.Minute)
			if err := db.Model(&reviewSchedule{}).Where("execution_id = ?", eid).Update("due_at", past).Error; err != nil {
				t.Fatal(err)
			}
			tick := func() {
				t.Helper()
				if err := f.a.DispatchReviewSchedules(t.Context()); err != nil {
					t.Fatal(err)
				}
			}
			tick()
			expected := map[string]int{"automation.execution.submit": 1, "automation.schedule.dispatch": 1}
			if kind == "expired" {
				if err := db.Model(&Execution{}).Where("id = ?", eid).Update("expires_at", past).Error; err != nil {
					t.Fatal(err)
				}
			} else {
				expected["automation.execution.claim"] = 1
				claim := workspaceExecutionHTTP(t, f, "POST", serviceClaimPath(f), "claim", map[string]any{}, 200, false)["execution"].(map[string]any)
				if kind == "lost" {
					if err := db.Model(&Execution{}).Where("id = ?", eid).Update("lease_expires_at", past).Error; err != nil {
						t.Fatal(err)
					}
				} else {
					report := map[string]any{"execution_id": eid, "expected_revision": claim["revision"], "lease_id": claim["lease_id"], "fencing_token": claim["fencing_token"], "status": "FAILED", "error_code": "SYNTHETIC_FAILURE"}
					for range 2 {
						workspaceExecutionHTTP(t, f, "POST", path+"/reports", "report", report, 200, false)
					}
					expected["automation.execution.event"] = 1
				}
			}
			if kind != "failed" {
				expected["automation.expiry"] = 1
			}
			tick()
			tick()
			var events []AuditEvent
			if err := db.Where("action LIKE ?", "automation.%").Find(&events).Error; err != nil {
				t.Fatal(err)
			}
			for _, e := range events {
				d := e.Details
				if d["execution_id"] != eid {
					continue
				}
				if e.Category != "MANAGEMENT" || e.ApplicationID != f.app || e.BrandID != f.brand || d["employee_id"] != "user" || d["task_id"] != task || d["module_id"] != "P4" || d["lease_id"] != nil || d["result_ref"] != nil {
					t.Fatal("bad service attribution", e.Action)
				}
				if e.Action == "automation.execution.submit" && d["schedule_id"] != created["schedule_id"] {
					t.Fatal("missing plan link")
				}
				if e.Action == "automation.execution.event" && d["state"] != "FAILED" {
					t.Fatal("execution status lost")
				}
				if e.Action == "automation.expiry" && (e.Status != "partial" || e.ActorID != "ops-core" || d["reason_code"] == nil) {
					t.Fatal("expiry cause lost")
				}
				expected[e.Action]--
			}
			for action, n := range expected {
				if n != 0 {
					t.Fatal(action, n)
				}
			}
		})
	}
}

// Read-only impact estimate. Bind the historical UTC interval [start, end).
// Missing grants cannot establish task ownership; never backfill from these counts.
const historicalAutomationAuditImpact = `WITH candidates AS (
 SELECT e.action, e.brand_id,
 CASE WHEN COALESCE(e.application_id,'')='' THEN 'missing_application'
 WHEN EXISTS (SELECT 1 FROM p4_review_session_grants g
 WHERE g.brand_id=e.brand_id AND g.employee_id=e.actor_id
 AND g.task_id=e.application_id AND g.application_id<>e.application_id)
 THEN 'task_in_application' ELSE 'unresolved' END AS finding
 FROM audit_events e
 WHERE e.category='MANAGEMENT' AND e.occurred_at>=? AND e.occurred_at<?
 AND ((e.action IN ('automation.review_start.approve','automation.review_start.poll',
 'automation.review_session.approve','automation.review_session.redeem')
 AND NOT EXISTS (SELECT 1 FROM applications a WHERE a.id=e.application_id))
 OR (COALESCE(e.application_id,'')='' AND e.action IN
 ('automation.execution.submit','automation.execution.cancel','automation.expiry',
 'automation.execution.reconciled','automation.lease.renew',
 'automation.execution.event','automation.execution.closure'))))
SELECT action, brand_id, finding, COUNT(*) AS event_count
FROM candidates GROUP BY action, brand_id, finding ORDER BY action, brand_id, finding`

func TestAutomationAuditHistoricalImpact(t *testing.T) {
	c := startFixture(t, anfToolkitBrand)
	c.poll(t, portableTestProof(t), false)
	task := "old-task"
	eid := c.queue(t, task)
	c.send(t, "POST", startPath, c.login, "", c.input(eid, task), 200)
	p := Principal{Kind: "employee", EmployeeID: "user"}
	for _, row := range []struct{ action, app string }{
		{"automation.review_start.approve", task},
		{"automation.review_session.approve", "orphan-task"},
		{"automation.execution.event", ""},
		{"automation.resource.revoke", ""},
	} {
		if err := audit(c.a.DB, p, row.action, c.brand, row.app, "success", nil); err != nil {
			t.Fatal(err)
		}
	}
	var found []struct {
		Finding    string
		EventCount int64
	}
	if err := c.a.DB.Raw(historicalAutomationAuditImpact, now().Add(-time.Hour), now().Add(time.Hour)).Scan(&found).Error; err != nil {
		t.Fatal(err)
	}
	want := map[string]bool{"task_in_application": true, "unresolved": true, "missing_application": true}
	for _, item := range found {
		if !want[item.Finding] || item.EventCount != 1 {
			t.Fatal(found)
		}
		delete(want, item.Finding)
	}
	if len(want) > 0 {
		t.Fatal(want)
	}
}
