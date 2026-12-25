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
	app := "p4-legacy-review"
	brand := "77777777777777777777777777777777"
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

func TestReviewScheduleTrustedReadback(t *testing.T) {
	const endpoint = "/automation/my-review-schedules"
	if !basePlatformDelivery {
		f := newP4RegisteredFixtureAt(t, "coupon", "ordinary")
		input := map[string]any{"due_at": now().Add(time.Minute), "envelope": f.envelope("no-schedule")}
		f.send(t, "POST", endpoint, f.login, "", input, 403)
		if got := f.send(t, "GET", endpoint, f.login, "", nil, 200)["items"].([]any); len(got) != 0 {
			t.Fatal("ordinary profile opened a pilot schedule")
		}
		return
	}
	create := func(t *testing.T, f p4RegisteredFixture) (map[string]any, map[string]any) {
		t.Helper()
		task := newID()
		f.send(t, "POST", f.workspacePath(), "", f.workspace, f.source(task), 201)
		f.prepareOriginal(t, task)
		input := map[string]any{"due_at": now().Add(time.Minute), "envelope": f.envelope(task)}
		return input, f.send(t, "POST", endpoint, f.login, "", input, 201)
	}
	for _, change := range []string{"current", "shop", "missing", "revoked", "expired", "revision", "execution", "ambiguous", "workspace", "grant", "hidden-conflict"} {
		t.Run(change, func(t *testing.T) {
			f := newP4RegisteredFixtureAt(t, "coupon", "prior-shop")
			input, receipt := create(t, f)
			id, task, eid := mapString(receipt, "schedule_id"), mapString(receipt, "task_id"), mapString(receipt, "execution_id")
			cancel := endpoint + "/" + id + "/cancellations"
			wanted := ""
			switch change {
			case "current":
				wanted = id
			case "shop", "missing", "hidden-conflict":
				cfg := f.a.Config.withReviewSnapshot()
				if change == "missing" {
					cfg.SharedWorkload.ReviewRegistrations = nil
				} else {
					f.shop = "next-shop"
					cfg.SharedWorkload.ReviewRegistrations[0].ShopID = f.shop
				}
				app, err := NewApp(cfg, f.a.DB, f.a.Vault, f.a.Identity)
				if err != nil {
					t.Fatal(err)
				}
				f.a = app
				if change == "shop" {
					_, other := create(t, f)
					wanted = mapString(other, "schedule_id")
				}
				if change == "hidden-conflict" {
					mrUpdate(t, f.a, &reviewSchedule{}, "id = ?", id, map[string]any{"status": "DISPATCHED"})
				}
			case "revoked":
				mrUpdate(t, f.a, &serviceTaskBinding{}, "execution_id = ?", eid, map[string]any{"revoked": true})
			case "expired":
				mrUpdate(t, f.a, &serviceTaskBinding{}, "execution_id = ?", eid, map[string]any{"expires_at": now().Add(-time.Minute)})
			case "revision":
				mrUpdate(t, f.a, &serviceTaskBinding{}, "execution_id = ?", eid, map[string]any{"revision": 999})
			case "execution":
				mrUpdate(t, f.a, &Execution{}, "id = ?", eid, map[string]any{"account_ref": textHash("other")})
			case "ambiguous":
				var stored Execution
				if err := f.a.DB.Take(&stored, "id = ?", eid).Error; err != nil {
					t.Fatal(err)
				}
				body := string(mustJSON(stored.Envelope))
				mrUpdate(t, f.a, &Execution{}, "id = ?", eid, map[string]any{"envelope": `{"target_account_ref":"other",` + body[1:]})
			case "workspace":
				mrUpdate(t, f.a, &serviceTaskWorkspace{}, "task_id = ?", task, map[string]any{"owner_key": textHash("other")})
			case "grant":
				mrUpdate(t, f.a, &Grant{}, "brand_id = ?", f.brand, map[string]any{"status": "REVOKED"})
			}
			items := f.send(t, "GET", endpoint, f.login, "", nil, 200)["items"].([]any)
			if wanted == "" && len(items) != 0 || wanted != "" && (len(items) != 1 || mapString(items[0].(map[string]any), "schedule_id") != wanted) {
				t.Errorf("schedule list disclosed a previous assignment or hid the current one: %d", len(items))
			}
			if change == "current" || change == "execution" || change == "revision" || change == "ambiguous" {
				replay, conflict := 403, 403
				if change == "current" {
					replay, conflict = 201, 409
				}
				old := f.send(t, "POST", endpoint, f.login, "", input, replay)
				if change == "current" && mapString(old, "execution_id") != eid {
					t.Error("replay changed original execution")
				}
				input["due_at"] = now().Add(2 * time.Minute)
				f.send(t, "POST", endpoint, f.login, "", input, conflict)
			}
			if change == "hidden-conflict" {
				f.send(t, "POST", cancel, f.login, "", nil, 404)
				return
			}
			for i := 0; i < 2; i++ {
				result := f.send(t, "POST", cancel, f.login, "", nil, 200)
				if mapString(result, "status") != "CANCELLED" {
					t.Error("owner could not cancel previous schedule")
				}
				if change == "current" && (mapString(result, "execution_id") != eid || mapString(result, "task_id") != task || mapString(result, "schedule_id") != id) {
					t.Error("current schedule receipt lost identity")
				}
				if change != "current" && len(result) != 1 {
					t.Error("cancellation disclosed former schedule details")
				}
			}
			var ex Execution
			if err := f.a.DB.Take(&ex, "id = ?", eid).Error; err != nil || ex.State != "CANCELLED" {
				t.Fatal("original execution was not cancelled", err)
			}
		})
	}
}
