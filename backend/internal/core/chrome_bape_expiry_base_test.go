//go:build baseplatform

package core

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

func checkBapeExpiredManagement(t *testing.T, c chromeBapeClient, in reviewStart) {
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
		t.Fatalf("expected one BAPE task, got %d", len(items))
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

func TestChromeBapeImmediateExpiryAcrossViews(t *testing.T) {
	c := newChromeClient(t, newP4RegisteredFixture(t, "bape"), true)
	db := c.a.DB
	c.poll(t, portableTestProof(t), "")
	in := c.create(t, "price_review", time.Time{})
	c.send(t, "POST", startPath, c.login, "", in, 200)
	path := "/automation/my-review-executions/" + in.TaskID + "?brand_id=" + c.brand + "&application_id=" + c.app
	if c.send(t, "GET", path, c.login, "", nil, 200)["dispatch_state"] != "QUEUED" {
		t.Fatal("immediate task must be waiting before expiry")
	}
	mrUpdate(t, c.a, &Execution{}, "id = ?", in.ExecutionID, map[string]any{"expires_at": now().Add(-time.Second)})
	checkBapeExpiredManagement(t, c, in)
	if c.send(t, "GET", path, c.login, "", nil, 200)["dispatch_state"] != "EXPIRED" ||
		c.send(t, "GET", "/me/platform-tasks/"+in.ExecutionID, c.login, "", nil, 200)["state"] != "EXPIRED" {
		t.Error("employee and original receipt must show expiry")
	}
	var stored Execution
	if err := db.Take(&stored, "id = ?", in.ExecutionID).Error; err != nil || stored.State != "QUEUED" {
		t.Fatal("read changed original execution", err)
	}
}

func TestChromeBapePickupDeadlineProjection(t *testing.T) {
	c := newChromeClient(t, newP4RegisteredFixture(t, "bape"), true)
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
		expired, err := expiredBapePickups(db, []Execution{e}, at)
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
		func(a *reviewStart) { a.ChromeBapePrice = false },
	} {
		bad := in
		mutate(&bad)
		setAssignment(bad)
		check(end, false)
		if !bad.ChromeBapePrice {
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
	checkBapeExpiredManagement(t, c, in)
	var stored Execution
	if err := db.Take(&stored, "id = ?", in.ExecutionID).Error; err != nil || stored.State != "QUEUED" {
		t.Fatal("read changed execution", err)
	}
}

// The P4 dispatch acknowledgement precedes device progress. /input only adds
// the device binding in memory. The first persisted binding belongs to /progress.
func expiredChromeBape(t *testing.T) (chromeBapeClient, reviewStart, string) {
	t.Helper()
	return expiredChromeBapeRegistration(t, true)
}

func expiredChromeBapeRegistration(t *testing.T, durable bool) (chromeBapeClient, reviewStart, string) {
	return expiredChromeBapeEvents(t, durable, false)
}
func expiredChromeBapeEvents(t *testing.T, durable, resumed bool) (chromeBapeClient, reviewStart, string) {
	t.Helper()
	c := newChromeClient(t, newP4RegisteredFixture(t, "bape"), durable)
	recoveryOK(t, MigrateTaskNotifications(c.a.DB))
	proof := portableTestProof(t)
	c.poll(t, proof, "")
	in := c.createAt(t, "price_review", time.Time{}, now().Add(-10*time.Minute))
	var row serviceTaskWorkspace
	if err := c.a.DB.Take(&row, "task_id = ?", in.TaskID).Error; err != nil {
		t.Fatal(err)
	}
	var payload, summary map[string]any
	if json.Unmarshal([]byte(row.Payload), &payload) != nil || json.Unmarshal([]byte(row.Summary), &summary) != nil {
		t.Fatal("invalid BAPE workspace")
	}
	raw := payload["task"].(map[string]any)
	raw["execution_id"], summary["execution_id"] = in.ExecutionID, in.ExecutionID
	raw["state"], summary["state"] = "QUEUED", "QUEUED"
	raw["review_outcome"], summary["progress_revision"] = nil, 0
	summary["dispatch_issued_at"], summary["brand"] = raw["dispatch_issued_at"], raw["brand"]
	summary["collection"] = map[string]any{"state": "NOT_COLLECTED", "complete": nil, "recordCount": nil, "fileCount": nil}
	c.send(t, "PUT", c.workspacePath()+"/"+in.TaskID, "", c.workspace, replaceWorkspaceRequest{
		ExpectedRevision: row.Revision, Payload: mustJSON(payload), Summary: mustJSON(summary),
	}, 200)
	c.send(t, "POST", startPath, c.login, "", in, 200)
	token, rid, assignment := c.claim(t, in, proof)
	event := chromeBapeEvent(assignment, "RUNNING", 1)
	event["progress"], event["event_id"] = 1, in.TaskID+"-1"
	c.send(t, "POST", "/automation/executions/"+in.ExecutionID+"/events", "", token, event, 200)
	if resumed {
		for i, status := range []string{"WAITING_FOR_USER", "RUNNING"} {
			event := chromeBapeEvent(assignment, status, i+2)
			event["progress"], event["event_id"] = 1, bapeEventID(in.TaskID, int64(i+2))
			c.send(t, "POST", "/automation/executions/"+in.ExecutionID+"/events", "", token, event, 200)
		}
	}
	// The owner signs back in. The durable enrollment survives natural expiry,
	// but cannot renew the old one-off session.
	past := now().Add(-5 * time.Minute)
	if !durable {
		b := &c.binding
		b.RuntimeVersion = "0.2.8"
		mrUpdate(t, c.a, &Resource{}, "id = ?", b.ResourceID, map[string]any{"runtime_version": b.RuntimeVersion})
		b.ApprovedAt = past.Add(-12 * time.Minute)
		redeemed := b.ApprovedAt.Add(time.Second)
		b.RedeemedAt = &redeemed
		b.ExpiresAt = past
		recoveryOK(t, c.a.DB.Save(b).Error)
		consent := scheduledConsent(*b)
		consent.Owner = chromeDeviceOwner
		recoveryOK(t, c.a.DB.Save(&consent).Error)
	}
	mrUpdate(t, c.a, &LoginSession{}, "session_hash = ?", textHash(c.login), map[string]any{"expires_at": past})
	mrUpdate(t, c.a, &reviewSessionGrant{}, "execution_id = ?", in.ExecutionID, map[string]any{"expires_at": past, "redeem_by": past})
	mrUpdate(t, c.a, &Resource{}, "id = ?", rid, map[string]any{"last_heartbeat": past})
	mrUpdate(t, c.a, &Execution{}, "id = ?", in.ExecutionID, map[string]any{"lease_expires_at": past.Add(time.Minute)})
	if err := c.a.ReconcileReviewLeases(t.Context()); err != nil {
		t.Fatal(err)
	}
	c.login = portableTestProof(t)
	if err := c.a.DB.Create(&LoginSession{SessionHash: textHash(c.login), CSRFHash: textHash("synthetic-csrf"), EmployeeID: c.binding.EmployeeID, Active: true, ExpiresAt: now().Add(time.Hour)}).Error; err != nil {
		t.Fatal(err)
	}
	mrUpdate(t, c.a, &Employee{}, "id = ?", c.binding.EmployeeID, map[string]any{"superadmin": true})
	c.checkAccount(t, in.ExecutionID)
	return c, in, proof
}

func TestSITHistoryExpiredReviewKeepsShop(t *testing.T) {
	c, in, _ := expiredChromeBape(t)
	db, at := c.a.DB, now()
	var before Execution
	recoveryOK(t, db.Take(&before, "id = ?", in.ExecutionID).Error)
	if before.State != "OUTCOME_UNKNOWN" || before.ClosureState != "" || before.ErrorCode != "LEASE_EXPIRED" || !before.ExpiresAt.After(at) {
		t.Fatal("expected an isolated execution with a retained task")
	}
	var row serviceTaskWorkspace
	recoveryOK(t, db.Take(&row, "task_id = ?", in.TaskID).Error)
	pending := func(section, field string, value any) string {
		var doc map[string]any
		recoveryOK(t, json.Unmarshal([]byte(row.Payload), &doc))
		doc[section].(map[string]any)[field] = value
		return string(mustJSON(doc))
	}
	for _, test := range []struct {
		name  string
		row   any
		where string
		id    string
		field string
		value any
		want  error
	}{
		{"lease", &Execution{}, "id", before.ID, "lease_expires_at", at, errSITHistoryUnknown},
		{"grant", &reviewSessionGrant{}, "execution_id", before.ID, "expires_at", at, errSITHistoryGrant},
		{"owner", &AccountLock{}, "account_ref", before.AccountRef, "execution_id", "other", errSITHistoryUnknown},
		{"fence", &AccountLock{}, "account_ref", before.AccountRef, "fence", before.Fence + 1, errSITHistoryUnknown},
		{"session", &Resource{}, "id", before.ResourceID, "state", "READY", errSITHistoryResource},
		{"heartbeat", &Resource{}, "id", before.ResourceID, "last_heartbeat", at, errSITHistoryResource},
		{"binding", &serviceTaskBinding{}, "execution_id", before.ID, "report", "pending", errSITHistoryBinding},
		{"upload", &serviceTaskWorkspace{}, "task_id", in.TaskID, "payload", pending("task", "_chrome_bape_upload_started", true), errSITHistoryOperation},
		{"processing", &serviceTaskWorkspace{}, "task_id", in.TaskID, "payload", pending("task", "_chrome_bape_processing", map[string]any{}), errSITHistoryOperation},
		{"archive", &serviceTaskWorkspace{}, "task_id", in.TaskID, "payload", pending("archive", "output", map[string]any{"state": "PENDING"}), errSITHistoryOperation},
		{"workspace-owner", &serviceTaskWorkspace{}, "task_id", in.TaskID, "employee_id", "different", errSITHistoryOperation},
		{"different-cause", &Execution{}, "id", before.ID, "error_code", "HEARTBEAT_EXPIRED", errSITHistoryUnknown},
	} {
		t.Run(test.name, func(t *testing.T) {
			tx := db.Begin()
			defer tx.Rollback()
			if q := tx.Model(test.row).Where(test.where+" = ?", test.id).Update(test.field, test.value); q.Error != nil || q.RowsAffected != 1 {
				t.Fatal("fixture", q.Error)
			}
			if err := sitHistoryIdle(tx, at); err != test.want {
				t.Fatalf("got %v, want %v", err, test.want)
			}
		})
	}
	recoveryOK(t, db.Exec("PRAGMA query_only = ON").Error)
	defer db.Exec("PRAGMA query_only = OFF")
	recoveryOK(t, sitHistoryIdle(db, at))
	var after Execution
	recoveryOK(t, db.Take(&after, "id = ?", in.ExecutionID).Error)
	if digest(before) != digest(after) {
		t.Fatal("release changed execution")
	}
	c.checkAccount(t, before.ID)
}

func TestChromeBapeExpiredBeforeExport(t *testing.T) {
	c, in, proof := expiredChromeBape(t)
	control := "/automation/review-recovery/" + in.ExecutionID
	view := func(login string) map[string]any {
		t.Helper()
		return c.send(t, "GET", control+"?brand_id="+in.BrandID, login, "", nil, 200)
	}
	before := view(c.login)
	if before["can_unlock"] != true || before["can_cancel"] != false || before["store_held"] != true ||
		before["closure_received"] != false || before["state"] != "OUTCOME_UNKNOWN" {
		t.Fatal("expired assignment without export should be recoverable", before)
	}
	status := bapeStatusRequest(in, proof)
	c.send(t, "POST", c.path, "", c.token, status, 409)
	req := map[string]any{"brand_id": in.BrandID, "task_id": in.TaskID, "action": "UNLOCK", "expected_revision": before["revision"], "idempotency_key": newID()}
	other := companyMonitorAdmin(t, c.a, "synthetic-csrf")
	if view(other)["can_unlock"] != false {
		t.Fatal("another administrator can end the owner's task")
	}
	c.send(t, "POST", control, other, "", req, 409)
	mrUpdate(t, c.a, &Employee{}, "id = ?", c.binding.EmployeeID, map[string]any{"superadmin": false})
	if view(c.login)["can_unlock"] != false {
		t.Fatal("owner without admin rights can release the store")
	}
	c.send(t, "POST", control, c.login, "", req, 403)
	mrUpdate(t, c.a, &Employee{}, "id = ?", c.binding.EmployeeID, map[string]any{"superadmin": true})
	stale := copyMap(req)
	stale["expected_revision"], stale["idempotency_key"] = 1, newID()
	c.send(t, "POST", control, c.login, "", stale, 409)
	wrong := copyMap(req)
	wrong["task_id"], wrong["idempotency_key"] = newID(), newID()
	c.send(t, "POST", control, c.login, "", wrong, 404)
	c.checkAccount(t, in.ExecutionID)
	for range 2 {
		c.send(t, "POST", control, c.login, "", req, 200)
	}
	after := view(c.login)
	if after["can_unlock"] != false || after["store_held"] != false || after["closure_received"] != true ||
		after["state"] != "FAILED" || after["recovery_mode"] != "MANUAL" || mapInt(after, "revision") != mapInt(before, "revision")+1 {
		t.Fatal("unconfirmed manual closure", after)
	}
	c.checkAccount(t, "")
	req["idempotency_key"] = newID()
	c.send(t, "POST", control, c.login, "", req, 409)
	want := map[string]any{chromeBapeScope: true, "brand_id": in.BrandID, "application_id": in.ApplicationID, "task_id": in.TaskID, "execution_id": in.ExecutionID,
		"binding_id": in.BindingID, "resource_generation": in.Generation, "closure_state": "RECEIVED", "lease_current": false, "status": "FAILED", "error_code": "BAPE_NO_EXPORT"}
	c.send(t, "POST", c.path, "", c.token, bapeStatusRequest(in, portableTestProof(t)), 403)
	for range 2 {
		got := c.send(t, "POST", c.path, "", c.token, status, 200)
		if digest(got) != digest(want) {
			t.Fatal("original device cannot confirm failure", got)
		}
	}
	c.mutateDispatch(t, in, func(raw map[string]any) { raw["progress_revision"] = 1 }, 409)
	var binding serviceTaskBinding
	if err := c.a.DB.Take(&binding, "execution_id = ?", in.ExecutionID).Error; err != nil || binding.Revoked || binding.TaskID != in.TaskID {
		t.Fatal("lost original task binding", err)
	}
	row, ok := c.a.registeredPilotWorkspace(c.a.DB, c.brand, c.app, in.TaskID, c.binding.EmployeeID)
	var doc bapeChromeDocument
	if !ok || json.Unmarshal([]byte(row.Payload), &doc) != nil || len(doc.Archive.Inputs.Files) != 1 || len(doc.Archive.Output.Files) != 0 {
		t.Fatal("lost original or fabricated an output archive")
	}
	c.checkBapeFileAccess(t, doc.Archive.Inputs.Files[0].FileID, []byte(in.TaskID), true)
}

func TestChromeBapeExpiryRejectsUnsafeRelease(t *testing.T) {
	c, in, _ := expiredChromeBape(t)
	control := "/automation/review-recovery/" + in.ExecutionID
	view := func(t *testing.T) map[string]any {
		t.Helper()
		return c.send(t, "GET", control+"?brand_id="+c.brand, c.login, "", nil, 200)
	}
	var row serviceTaskWorkspace
	var ex Execution
	if err := c.a.DB.Take(&row, "task_id = ?", in.TaskID).Error; err != nil {
		t.Fatal(err)
	}
	if err := c.a.DB.Take(&ex, "id = ?", in.ExecutionID).Error; err != nil || ex.State != "OUTCOME_UNKNOWN" || ex.ErrorCode != "LEASE_EXPIRED" {
		t.Fatal("expected an expired original lease", err)
	}
	var event ResourceEvent
	if err := c.a.DB.Take(&event, "execution_id = ?", ex.ID).Error; err != nil || event.Report["status"] != "RUNNING" {
		t.Fatal("missing original running event", err)
	}
	var grant reviewSessionGrant
	if err := c.a.DB.Take(&grant, "execution_id = ?", ex.ID).Error; err != nil {
		t.Fatal(err)
	}
	// A successful GET must not authorize a POST after the evidence changes.
	request := map[string]any{"brand_id": in.BrandID, "task_id": in.TaskID, "action": "UNLOCK", "expected_revision": ex.Revision}
	reject := func(t *testing.T) {
		t.Helper()
		if view(t)["can_unlock"] != false {
			t.Fatal("unexpected release available")
		}
		request["idempotency_key"] = newID()
		c.send(t, "POST", control, c.login, "", request, 409)
		c.checkAccount(t, in.ExecutionID)
	}
	if view(t)["can_unlock"] != true {
		t.Fatal("expected a recoverable task before changing evidence")
	}
	t.Run("outside_sit", func(t *testing.T) {
		mode := c.a.Config.Mode
		defer func() { c.a.Config.Mode = mode }()
		c.a.Config.Mode = "production"
		reject(t)
	})
	t.Run("scheduled_assignment", func(t *testing.T) {
		set := func(value reviewStart) {
			mrUpdate(t, c.a, &IdempotencyRecord{}, "key_hash = ?", reviewSourceKeyFor(reviewStartScope, in.ExecutionID),
				map[string]any{"response": string(mustJSON(value)), "request_hash": digest(value)})
		}
		scheduled := in
		scheduled.ScheduledReviews, scheduled.DueAt = true, now().Add(-time.Hour).Format(time.RFC3339Nano)
		set(scheduled)
		defer set(in)
		reject(t)
	})
	for key, value := range map[string]any{
		"shop_id": "23", "export_confirmed": false, "execution_id": newID(),
		"progress_revision": 1, "progress_status": "RUNNING", "progress_fingerprint": textHash("progress"),
		"bape_export_started": true, "bape_intent_sha256": textHash("intent"), "_chrome_bape_upload_started": true,
		"_chrome_bape_processing": map[string]any{}, "capture_sha256": textHash("capture"), "result_receipt": map[string]any{},
	} {
		t.Run(key, func(t *testing.T) {
			var payload map[string]any
			if err := json.Unmarshal([]byte(row.Payload), &payload); err != nil {
				t.Fatal(err)
			}
			payload["task"].(map[string]any)[key] = value
			mrUpdate(t, c.a, &serviceTaskWorkspace{}, "task_id = ?", in.TaskID, map[string]any{"payload": string(mustJSON(payload))})
			defer mrUpdate(t, c.a, &serviceTaskWorkspace{}, "task_id = ?", in.TaskID, map[string]any{"payload": string(row.Payload)})
			reject(t)
		})
	}
	for _, tc := range []struct {
		name              string
		model             any
		where, id, column string
		bad, old          any
	}{
		{"grant_active", &reviewSessionGrant{}, "execution_id = ?", ex.ID, "expires_at", now().Add(time.Hour), grant.ExpiresAt},
		{"lease_active", &Execution{}, "id = ?", ex.ID, "lease_expires_at", now().Add(time.Minute), ex.LeaseExpiresAt},
		{"no_running_event", &Execution{}, "id = ?", ex.ID, "event_revision", 0, ex.EventRevision},
		{"unverified_event", &ResourceEvent{}, "id = ?", event.ID, "content_hash", textHash("changed"), event.ContentHash},
		{"result", &Execution{}, "id = ?", ex.ID, "result_ref", in.TaskID, ""},
		{"not_quarantined", &Resource{}, "id = ?", ex.ResourceID, "state", "BUSY", "QUARANTINED"},
		{"different_fence", &AccountLock{}, "account_ref = ?", ex.AccountRef, "fence", ex.Fence + 1, ex.Fence},
	} {
		t.Run(tc.name, func(t *testing.T) {
			mrUpdate(t, c.a, tc.model, tc.where, tc.id, map[string]any{tc.column: tc.bad})
			defer mrUpdate(t, c.a, tc.model, tc.where, tc.id, map[string]any{tc.column: tc.old})
			reject(t)
		})
	}
	if view(t)["can_unlock"] != true {
		t.Fatal("a refused recovery changed the original order")
	}
	// A file may commit before P4 projects its receipt into the workspace.
	t.Run("unprojected_output", func(t *testing.T) {
		service := c.bapeService(t, in.TaskID)
		archiveTestRequest(t, c.a, "PUT", "/service-file-uploads/"+newID(), service, strings.NewReader("zip"), map[string]string{
			"Content-Type": "application/octet-stream", "Content-Disposition": "attachment; filename=" + bapeResultFilename,
			"X-File-Role": "result", "X-File-Size": "3", "X-File-SHA256": textHash("zip"),
		}, 201)
		reject(t)
	})
}
