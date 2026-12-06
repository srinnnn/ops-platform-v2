package core

import (
	"context"
	"testing"
	"time"
)

func TestReviewScheduleLifecycle(t *testing.T) {
	a := testApp(t)
	db := a.DB
	if err := MigrateTaskBindings(db); err != nil {
		t.Fatal(err)
	}
	app := "p4-biore-review"
	brand := bioreToolkitBrand
	a.Config.SharedWorkload = &SharedWorkloadConfig{ServiceID: "schedule-test", VerifierRef: "fixture"}
	a.registerSharedWorkload()
	for _, m := range []any{&Brand{ID: brand, Status: "ACTIVE", Epoch: 1}, &Application{ID: app, ModuleID: "P4", Active: true, Actions: []string{"execute", "view"}}, &BrandApplication{BrandID: brand, ApplicationID: app, Active: true}, &BrandMembership{Confirmed: true, EmployeeID: "user", BrandID: brand, Epoch: 1, Active: true}, &ModuleMembership{Confirmed: true, EmployeeID: "user", BrandID: brand, ModuleID: "P4", Epoch: 1, Active: true}, &Grant{StartsAt: syntheticGrantStart(), ID: "execute-grant", EmployeeID: "user", BrandID: brand, Epoch: 1, ModuleID: "P4", ApplicationID: app, Actions: []string{"execute", "view"}, Status: "ACTIVE"}} {
		if err := db.Create(m).Error; err != nil {
			t.Fatal(err)
		}
	}
	const endpoint = "/automation/my-review-schedules"
	create := func(task string) map[string]any {
		expires := now().Add(time.Hour)
		scope := SharedTaskScope{ModuleID: "P4", BrandID: brand, ApplicationID: app, TaskID: task}
		binding := serviceTaskBinding{ID: bindingID("schedule-test", task), SharedTaskScope: scope, EmployeeID: "user", Revision: 1, ExpiresAt: &expires}
		if err := db.Create(&binding).Error; err != nil {
			t.Fatal(err)
		}
		env := armBody(brand, task)
		for k, v := range map[string]any{"source_application": "ops-p4-review", "task_id": task, "task_type": "review", "application_id": app, "payload_ref": task, "execution_target": "EMPLOYEE_AGENT", "required_agent_version": "1.0.0", "required_runtime_capabilities": []string{"review"}} {
			env[k] = v
		}
		delete(env, "required_worker_version")
		input := map[string]any{"due_at": now().Add(time.Minute), "envelope": env}
		mgRequest(t, a, "POST", endpoint, "admin", "", input, 403)
		rec := mgRequest(t, a, "POST", endpoint, "user", "", input, 201)
		if rec["status"] != "SCHEDULED" || mgRequest(t, a, "POST", endpoint, "user", "", input, 201)["execution_id"] != rec["execution_id"] {
			t.Fatal("unstable receipt")
		}
		mgRequest(t, a, "POST", "/automation/my-review-executions", "user", "", env, 409)
		return rec
	}
	queued := create("queued")
	blocked := create("blocked")
	cancelled := create("cancelled")
	if got := mgRequest(t, a, "POST", endpoint+"/"+cancelled["schedule_id"].(string)+"/cancellations", "user", "", nil, 200); got["status"] != "CANCELLED" {
		t.Fatal(got)
	}
	if len(mgRequest(t, a, "GET", endpoint, "admin", "", nil, 200)["items"].([]any)) != 0 {
		t.Fatal("foreign rows")
	}
	plansPath := "/me/platform-tasks?status=scheduled&brand_id=" + brand + "&application_id=" + app
	plans := mgRequest(t, a, "GET", plansPath, "user", "", nil, 200)["items"].([]any)
	if len(plans) != 2 {
		t.Fatalf("expected two visible plans, got %v", plans)
	}
	for _, item := range plans {
		row := item.(map[string]any)
		want := blocked
		if row["execution_id"] == queued["execution_id"] {
			want = queued
		}
		if row["execution_id"] != want["execution_id"] || row["scheduled_for"] != want["due_at"] || row["state"] != "SCHEDULED" {
			t.Fatalf("scheduled summary disagrees with original plan: %v", row)
		}
	}
	tick := func() {
		if err := a.DispatchReviewSchedules(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	due := func(id any) {
		if err := db.Model(&reviewSchedule{}).Where("id = ?", id).Update("due_at", now().Add(-time.Second)).Error; err != nil {
			t.Fatal(err)
		}
	}
	state := func(id any, want string) {
		var ex Execution
		if err := db.Take(&ex, "id = ?", id).Error; err != nil || ex.State != want {
			t.Fatal(err, ex.State, want)
		}
	}
	tick()
	state(queued["execution_id"], "SCHEDULED")
	due(queued["schedule_id"])
	tick()
	tick()
	state(queued["execution_id"], "QUEUED")
	remaining := mgRequest(t, a, "GET", plansPath, "user", "", nil, 200)["items"].([]any)
	if len(remaining) != 1 || remaining[0].(map[string]any)["execution_id"] != blocked["execution_id"] {
		t.Fatalf("already dispatched task still appears on schedule: %v", remaining)
	}
	if len(mgRequest(t, a, "GET", endpoint, "user", "", nil, 200)["items"].([]any)) != 3 {
		t.Fatal("owner list")
	}
	rows := mgRequest(t, a, "GET", "/me/platform-tasks", "user", "", nil, 200)["items"].([]any)
	if len(rows) != 3 {
		t.Fatalf("expected three owned executions, got %v", rows)
	}
	if err := db.Model(&serviceTaskBinding{}).Where("execution_id = ?", blocked["execution_id"]).Update("revoked", true).Error; err != nil {
		t.Fatal(err)
	}
	rows = mgRequest(t, a, "GET", "/me/platform-tasks", "user", "", nil, 200)["items"].([]any)
	if len(rows) != 2 {
		t.Fatal("revoked binding still visible", rows)
	}
	if err := db.Model(&serviceTaskBinding{}).Where("execution_id = ?", blocked["execution_id"]).Update("revoked", false).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&Grant{}).Where("id = ?", "execute-grant").Update("status", "REVOKED").Error; err != nil {
		t.Fatal(err)
	}
	if len(mgRequest(t, a, "GET", endpoint, "user", "", nil, 200)["items"].([]any)) != 0 {
		t.Fatal("revoked owner saw plan")
	}
	due(blocked["schedule_id"])
	tick()
	state(blocked["execution_id"], "CANCELLED")
	state(cancelled["execution_id"], "CANCELLED")
}
