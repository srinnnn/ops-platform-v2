//go:build baseplatform

package core

import (
	"testing"
	"time"
)

func TestAuthorizedNoExportNeedsServiceProofAndReleasesOnlyOriginalLease(t *testing.T) {
	for _, manual := range []bool{false, true} {
		t.Run(map[bool]string{true: "admin", false: "automatic"}[manual], func(t *testing.T) { exerciseNoExport(t, manual) })
	}
}
func exerciseNoExport(t *testing.T, manual bool) {
	f := newP4RegisteredFixture(t, "export")
	if err := MigrateEmployeeDeviceBindings(f.a.DB); err != nil {
		t.Fatal(err)
	}
	f.a.Config.EmployeeDeviceBindings = true
	if err := f.a.DB.Create(&IdentityMapping{ID: newID(), SubjectKey: newID(), EmployeeID: "user", Revision: 1}).Error; err != nil {
		t.Fatal(err)
	}
	fixture := releasedReviewFixture{a: f.a, login: f.login, brand: f.brand}
	c, other := fixture.bindClient(t), fixture.bindClient(t)
	poll := func(device startClient, proof string, ready bool) map[string]any {
		return f.send(t, "POST", device.path, "", device.token, map[string]any{"code_challenge": reviewProofDigest(proof), "pilot_auto": true, "export_ready": ready}, 200)
	}
	auto := func(task, id string) (string, string, map[string]any) {
		in := reviewStart{BindingID: c.device.ID, Generation: 1, BrandID: f.brand, ApplicationID: f.app, TaskID: task, ExecutionID: id}
		read := func() any { return f.send(t, "GET", startPath+"/"+id, f.login, "", nil, 200)["start_status"] }
		if read() != "MANUAL" {
			t.Fatal("unexpected prior approval")
		}
		poll(c, portableTestProof(t), false)
		f.send(t, "POST", startPath, f.login, "", in, 409)
		poll(c, portableTestProof(t), true)
		available := f.send(t, "GET", devicesPath, f.login, "", nil, 200)["items"].([]any)
		if len(available) == 0 || available[0].(map[string]any)["export_ready"] != true {
			t.Fatal(available)
		}
		f.send(t, "POST", startPath, f.login, "", in, 200)
		if read() != "AUTO" {
			t.Fatal("expected original computer")
		}
		if poll(other, portableTestProof(t), true)["available"] != false || poll(c, portableTestProof(t), false)["available"] != false {
			t.Fatal("unexpected handoff")
		}
		code := portableTestProof(t)
		if poll(c, code, true)["execution_id"] != id {
			t.Fatal("no handoff")
		}
		grant := f.send(t, "POST", "/automation/review-session-grants/redeem", "", "", map[string]any{"code_verifier": code}, 200)
		token, resource := grant["device_bearer"].(string), grant["resource_id"].(string)
		path := "/automation/resources/" + resource
		hb := f.send(t, "POST", path+"/heartbeats", "", token, map[string]any{"resource_generation": 1, "expected_revision": 1, "event_id": newID(), "runtime_version": "1.0.0", "observed_at": now().Format("2006-01-02T15:04:05Z07:00")}, 200)
		assignment := f.send(t, "POST", path+"/claims", "", token, map[string]any{"resource_generation": 1, "expected_revision": hb["revision"], "idempotency_key": newID()}, 200)["assignment"].(map[string]any)
		if assignment["execution_id"] != id {
			t.Fatal("wrong assignment")
		}
		return token, resource, assignment
	}
	task := "synthetic-no-export"
	f.send(t, "POST", f.workspacePath(), "", f.workspace, f.source(task), 201)
	f.prepareOriginal(t, task)
	eid := f.send(t, "POST", "/automation/my-review-executions", f.login, "", f.envelope(task), 202)["execution_id"].(string)
	token, resource, assignment := auto(task, eid)
	event := copyMap(assignment)
	event["message_type"], event["status"], event["event_revision"], event["event_id"] = "EXECUTION_REPORT", "RUNNING", 1, newID()
	event["progress"], event["result_ref"], event["error_code"] = 1, nil, nil
	path := "/automation/executions/" + eid + "/events"
	f.send(t, "POST", path, "", token, event, 200)
	event["status"], event["event_revision"], event["event_id"], event["error_code"] = "FAILED", 2, newID(), "EXPORT_UNAVAILABLE"
	f.send(t, "POST", path, "", token, event, 409)
	scope := SharedTaskScope{ModuleID: "P4", BrandID: f.brand, ApplicationID: f.app, TaskID: task}
	service := f.send(t, "POST", "/service-credentials", "", f.workload, scope, 200)["access_token"].(string)
	proof := map[string]any{"brand_id": f.brand, "application_id": f.app, "execution_id": eid, "resource_id": resource, "resource_generation": 1, "lease_id": assignment["lease_id"], "fencing_token": assignment["fencing_token"], "failure": "EXPORT_UNAVAILABLE", "proof_sha256": textHash("signed-proof")}
	register := "/service-review-closures/" + task
	f.send(t, "POST", register, "", token, proof, 401)
	wrong := copyMap(proof)
	wrong["result_id"] = task
	f.send(t, "POST", register, "", service, wrong, 422)
	wrong = copyMap(proof)
	wrong["lease_id"] = "wrong"
	f.send(t, "POST", register, "", service, wrong, 403)
	for i := 0; i < 2; i++ {
		f.send(t, "POST", register, "", service, proof, 200)
	}
	control := "/automation/review-recovery/" + eid
	get := func(login string) map[string]any {
		return f.send(t, "GET", control+"?brand_id="+f.brand, login, "", nil, 200)
	}
	if manual {
		admin := portableTestProof(t)
		if err := f.a.DB.Create(&LoginSession{SessionHash: textHash(admin), CSRFHash: textHash("synthetic-csrf"), EmployeeID: "admin", Active: true, ExpiresAt: now().Add(time.Hour)}).Error; err != nil {
			t.Fatal(err)
		}
		row := get(admin)
		request := map[string]any{"brand_id": f.brand, "task_id": task, "action": "UNLOCK", "expected_revision": row["revision"], "idempotency_key": newID()}
		if row["can_unlock"] != false || row["store_held"] != true || row["shop_id"] != f.shop {
			t.Fatal(row)
		}
		f.send(t, "POST", control, admin, "", request, 409)
		if err := f.a.DB.Model(&Execution{}).Where("id = ?", eid).Update("lease_expires_at", now().Add(-time.Second)).Error; err != nil {
			t.Fatal(err)
		}
		f.send(t, "POST", control, f.login, "", request, 403)
		if get(f.login)["can_unlock"] != false || get(admin)["can_unlock"] != true {
			t.Fatal(get(admin))
		}
		stale := copyMap(request)
		stale["expected_revision"] = 1
		f.send(t, "POST", control, admin, "", stale, 409)
		for i := 0; i < 2; i++ {
			f.send(t, "POST", control, admin, "", request, 200)
		}
		if r := get(admin); r["closure_received"] != true || r["store_held"] != false || r["state"] != "FAILED" || r["recovery_mode"] != "MANUAL" {
			t.Fatal(r)
		}
	} else {
		closed := f.send(t, "POST", path, "", token, event, 200)
		if closed["closure_state"] != "RECEIVED" || closed["dispatch_state"] != "FAILED" || closed["lease_current"] != false {
			t.Fatal(closed)
		}
	}
	page, err := f.a.reviewRecoveryPage(f.a.DB, f.brand, f.app, map[string]string{eid: task})
	if err != nil || page[eid].Mode != map[bool]string{false: "AUTO", true: "MANUAL"}[manual] || page[eid].Held || page[eid].Seconds == nil || page[eid].DeviceSuffix != reviewSuffix(c.device.ID) {
		t.Fatal(page, err)
	}
	var res Resource
	if err := f.a.DB.Take(&res, "id = ?", resource).Error; err != nil || res.State != "READY" {
		t.Fatal(err, res.State)
	}
	next := "synthetic-after-failure"
	f.send(t, "POST", f.workspacePath(), "", f.workspace, f.source(next), 201)
	f.prepareOriginal(t, next)
	nextID := f.send(t, "POST", "/automation/my-review-executions", f.login, "", f.envelope(next), 202)["execution_id"].(string)
	nextToken, _, nextAssignment := auto(next, nextID)
	if nextAssignment["fencing_token"] == assignment["fencing_token"] {
		t.Fatal("old fence reused")
	}
	run := copyMap(nextAssignment)
	run["message_type"], run["status"], run["event_revision"], run["event_id"] = "EXECUTION_REPORT", "RUNNING", 1, newID()
	run["progress"], run["result_ref"], run["error_code"] = 1, nil, nil
	if f.send(t, "POST", "/automation/executions/"+nextID+"/events", "", nextToken, run, 200)["dispatch_state"] != "RUNNING" {
		t.Fatal("next did not start")
	}
	if row := get(f.login); row["device_status"] != "BUSY" || row["store_held"] != false {
		t.Fatal(row)
	}
	if manual {
		f.send(t, "POST", path, "", token, event, 409)
	} else {
		replay := f.send(t, "POST", path, "", token, event, 200)
		if replay["duplicate"] != true || replay["closure_state"] != "RECEIVED" {
			t.Fatal(replay)
		}
	}
	var lock AccountLock
	if err := f.a.DB.Take(&lock, "execution_id = ?", nextID).Error; err != nil {
		t.Fatal(err)
	}
}

func TestReviewRecoveryCancel(t *testing.T) {
	c := startFixture(t, "11111111111111111111111111111111")
	id := c.queue(t, "pending")
	path := "/automation/review-recovery/" + id
	read := func() map[string]any { return c.send(t, "GET", path+"?brand_id="+c.brand, c.login, "", nil, 200) }
	row := read()
	if row["can_cancel"] != true || row["shop_id"] != "PRIMARY0S01" {
		t.Fatal(row)
	}
	request := map[string]any{"brand_id": c.brand, "task_id": "pending", "action": "CANCEL", "expected_revision": row["revision"], "idempotency_key": newID()}
	for i := 0; i < 2; i++ {
		c.send(t, "POST", path, c.login, "", request, 200)
	}
	if row = read(); row["state"] != "CANCELLED" || row["can_cancel"] != false || row["store_held"] != false {
		t.Fatal(row)
	}
}

func TestReviewStartIndependentDeviceLogout(t *testing.T) {
	c, _, _, _ := recoveredFixture(t, "11111111111111111111111111111111")
	next := c.queue(t, "next")
	var ex Execution
	if err := c.a.DB.Take(&ex, "id = ?", next).Error; err != nil {
		t.Fatal(err)
	}
	check := func(want bool) {
		t.Helper()
		ok, err := reviewQueueAccountFree(c.a.DB, ex)
		if err != nil || ok != want {
			t.Fatal(ok, err)
		}
	}
	check(false)
	login := LoginSession{SessionHash: textHash(portableTestProof(t)), EmployeeID: "user", Active: true, ExpiresAt: now().Add(time.Hour)}
	if err := c.a.DB.Create(&login).Error; err != nil {
		t.Fatal(err)
	}
	if err := c.a.DB.Model(&employeeDeviceBinding{}).Where("id = ?", c.device.ID).Update("login_hash", login.SessionHash).Error; err != nil {
		t.Fatal(err)
	}
	check(false)
	if err := c.a.DB.Model(&login).Update("revoked", true).Error; err != nil {
		t.Fatal(err)
	}
	check(true)
}
