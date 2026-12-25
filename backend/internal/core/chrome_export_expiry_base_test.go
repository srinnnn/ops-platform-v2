//go:build baseplatform

package core

import (
	"testing"
	"time"
)

func checkExportExpiredManagement(t *testing.T, c chromeExportClient, in reviewStart) {
	t.Helper()
	db := c.a.DB
	admin := portableTestProof(t)
	if err := db.Create(&LoginSession{SessionHash: textHash(admin), EmployeeID: "admin", Active: true, ExpiresAt: now().Add(time.Hour)}).Error; err != nil {
		t.Fatal(err)
	}
	query := func(suffix string) map[string]any {
		return c.send(t, "GET", reviewPath(workspaceScope{app: c.app, brand: c.brand}, suffix), admin, "", nil, 200)
	}
	items := mrItems(t, query(""))
	if len(items) != 1 {
		t.Fatalf("expected one EXPORT task, got %d", len(items))
	}
	if items[0]["state"] != "EXPIRED" || query("/" + in.TaskID)["state"] != "EXPIRED" {
		t.Error("expiry missing in management list or detail")
	}
	if stats := query("/summary"); stats["exception_count"] != float64(1) || stats["states"].(map[string]any)["EXPIRED"] != float64(1) {
		t.Error("expiry missing in management totals")
	}
	if r, ok := items[0]["recovery"].(map[string]any); !ok || r["state"] != "EXPIRED" {
		t.Error("inconsistent management recovery state", items[0]["recovery"])
	}
	control := "/automation/review-recovery/" + in.ExecutionID
	view := c.send(t, "GET", control+"?brand_id="+in.BrandID, c.login, "", nil, 200)
	if view["state"] != "EXPIRED" || view["can_cancel"] != false || view["can_unlock"] != false {
		t.Error("expired offer still actionable", view)
	}
	request := map[string]any{"brand_id": in.BrandID, "task_id": in.TaskID, "action": "CANCEL", "expected_revision": view["revision"], "idempotency_key": newID()}
	c.send(t, "POST", control, c.login, "", request, 409)
}

func TestChromeExportImmediateExpiryAcrossViews(t *testing.T) {
	c := newChromeClient(t, newP4RegisteredFixture(t, "export"), true)
	db := c.a.DB
	c.poll(t, portableTestProof(t), "")
	in := c.create(t, "price_review", time.Time{})
	c.send(t, "POST", startPath, c.login, "", in, 200)
	path := "/automation/my-review-executions/" + in.TaskID + "?brand_id=" + c.brand + "&application_id=" + c.app
	if c.send(t, "GET", path, c.login, "", nil, 200)["dispatch_state"] != "QUEUED" {
		t.Fatal("immediate task must be waiting before expiry")
	}
	mrUpdate(t, c.a, &Execution{}, "id = ?", in.ExecutionID, map[string]any{"expires_at": now().Add(-time.Second)})
	checkExportExpiredManagement(t, c, in)
	if c.send(t, "GET", path, c.login, "", nil, 200)["dispatch_state"] != "EXPIRED" ||
		c.send(t, "GET", "/me/platform-tasks/"+in.ExecutionID, c.login, "", nil, 200)["state"] != "EXPIRED" {
		t.Error("employee and original receipt must show expiry")
	}
	var stored Execution
	if err := db.Take(&stored, "id = ?", in.ExecutionID).Error; err != nil || stored.State != "QUEUED" {
		t.Fatal("read changed original execution", err)
	}
}

func TestChromeExportPickupDeadlineProjection(t *testing.T) {
	c := newChromeClient(t, newP4RegisteredFixture(t, "export"), true)
	db := c.a.DB
	c.poll(t, portableTestProof(t), "")
	due := now().Add(10 * time.Minute)
	in := c.create(t, "price_review", due)
	c.send(t, "POST", startPath, c.login, "", in, 200)
	var e Execution
	if err := db.Take(&e, "id = ?", in.ExecutionID).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&reviewSchedule{}).Where("execution_id = ?", in.ExecutionID).Update("status", "DISPATCHED").Error; err != nil {
		t.Fatal(err)
	}
	e.State = "QUEUED"
	check := func(at time.Time, want bool) {
		t.Helper()
		expired, err := expiredExportPickups(db, []Execution{e}, at)
		if err != nil || expired[e.ID] != want {
			t.Fatalf("unexpected pickup projection %v: %v", expired, err)
		}
	}
	end := due.Add(scheduledPickupWindow)
	check(end.Add(-time.Microsecond), false)
	check(end, true)
	setAssignment := func(a reviewStart) {
		t.Helper()
		if err := db.Model(&IdempotencyRecord{}).Where("key_hash = ?", reviewSourceKeyFor(reviewStartScope, in.ExecutionID)).Updates(map[string]any{"response": string(mustJSON(a)), "request_hash": digest(a)}).Error; err != nil {
			t.Fatal(err)
		}
	}
	for _, mutate := range []func(*reviewStart){
		func(a *reviewStart) { a.BindingID = "" },
		func(a *reviewStart) { a.Generation = 0 },
		func(a *reviewStart) { a.TaskID = newID() },
		func(a *reviewStart) { a.ScheduledReviews = false },
		func(a *reviewStart) { a.ChromeExportPrice = false },
	} {
		bad := in
		mutate(&bad)
		setAssignment(bad)
		check(end, false)
		if !bad.ChromeExportPrice {
			check(e.ExpiresAt.Add(time.Minute), false)
		}
	}
	setAssignment(in)
	e.ResourceID = "claimed"
	check(end, false)
	e.ResourceID = ""
	e.EmployeeID = "other"
	check(end, false)
	e.EmployeeID = c.binding.EmployeeID
	if err := db.Model(&reviewSchedule{}).Where("execution_id = ?", in.ExecutionID).Update("due_at", due.Add(-time.Second)).Error; err != nil {
		t.Fatal(err)
	}
	check(end, false)
	// The scheduled device can still hold an offer after the ordinary login
	// expires, but a missed pickup must not block a later order in that shop.
	mrUpdate(t, c.a, &Execution{}, "id = ?", in.ExecutionID, map[string]any{"state": "QUEUED"})
	mrUpdate(t, c.a, &reviewSessionGrant{}, "execution_id = ?", in.ExecutionID, map[string]any{"redeem_by": now().Add(time.Minute), "login_hash": textHash("expired approval session")})
	next := e
	next.ID = newID()
	checkShop := func(since time.Duration, free bool) {
		t.Helper()
		due := now().Add(-since)
		in.DueAt = due.Format(time.RFC3339Nano)
		mrUpdate(t, c.a, &reviewSchedule{}, "execution_id = ?", in.ExecutionID, map[string]any{"due_at": due})
		setAssignment(in)
		if ok, err := reviewQueueAccountFree(db, next); err != nil || ok != free {
			t.Fatalf("same-shop availability after %v = %v, %v", since, ok, err)
		}
	}
	checkShop(time.Minute, false)
	checkShop(scheduledPickupWindow+time.Second, true)
	path := "/automation/my-review-executions/" + in.TaskID + "?brand_id=" + c.brand + "&application_id=" + c.app
	if c.send(t, "GET", path, c.login, "", nil, 200)["dispatch_state"] != "EXPIRED" {
		t.Fatal("receipt still waiting")
	}
	if c.send(t, "GET", "/me/platform-tasks/"+in.ExecutionID, c.login, "", nil, 200)["state"] != "EXPIRED" {
		t.Fatal("detail still waiting")
	}
	rows := c.send(t, "GET", "/me/platform-tasks?status=expired", c.login, "", nil, 200)["items"].([]any)
	if len(rows) != 1 || rows[0].(map[string]any)["state"] != "EXPIRED" {
		t.Fatal("expired list mismatch")
	}
	checkExportExpiredManagement(t, c, in)
	var stored Execution
	if err := db.Take(&stored, "id = ?", in.ExecutionID).Error; err != nil || stored.State != "QUEUED" {
		t.Fatal("read changed execution", err)
	}
}
