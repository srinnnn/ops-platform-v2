//go:build baseplatform

package core

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"strings"
	"testing"
	"time"
)

type couponClient struct {
	p4RegisteredFixture
	binding     employeeDeviceBinding
	path, token string
}

// Enrollment and token exchange have their own tests. These fixtures start with
// a redeemed binding, then exercise the real HTTP and database paths.
func newCouponClient(t *testing.T, durable bool) couponClient {
	t.Helper()
	f := newP4RegisteredFixture(t, "rapido")
	id, path, token := f.bindComputer(t)
	db := f.a.DB
	var b employeeDeviceBinding
	if err := db.Take(&b, "id = ?", id).Error; err != nil {
		t.Fatal(err)
	}
	if durable {
		f.a.Config.HA = &HAConfig{SigningSecretRef: "test-sign", EncryptionSecretRef: "test-enc"}
		vault := f.a.Vault.(*MemoryVault)
		for ref, c := range map[string]string{"test-sign": "a", "test-enc": "b"} {
			vault.Values[ref] = base64.StdEncoding.EncodeToString([]byte(strings.Repeat(c, 32)))
		}
		b.ExpiresAt = b.ApprovedAt.Add(scheduledDeviceTTL)
		pin := textHash(deviceRefreshPrefix + id + "." + portableTestProof(t))
		b.CredentialHash = &pin
		if err := db.Save(&b).Error; err != nil {
			t.Fatal(err)
		}
		var err error
		token, err = f.a.deviceAccess(b, now().Add(deviceAccessTTL).Unix())
		if err != nil {
			t.Fatal(err)
		}
	}
	consent := scheduledConsent(b)
	if !durable {
		consent.Owner = chromeDeviceOwner
	}
	if err := db.Create(&consent).Error; err != nil {
		t.Fatal(err)
	}
	return couponClient{f, b, path, token}
}

func (c couponClient) create(t *testing.T, operation string, due time.Time) reviewStart {
	t.Helper()
	tid := newID()
	source := c.source(tid)
	var payload, summary map[string]any
	if json.Unmarshal(source.Payload, &payload) != nil || json.Unmarshal(source.Summary, &summary) != nil {
		t.Fatal("invalid fixture")
	}
	env := c.envelope(tid)
	raw := payload["task"].(map[string]any)
	raw["operation"] = operation
	raw["brand"] = "RAPIDO"
	raw["summary_version"] = reviewCollectionVersion
	raw["dispatch_issued_at"] = env["issued_at"]
	submission := map[string]any{"attempted": true, "key": tid, "due_at": nil}
	if !due.IsZero() {
		submission["due_at"] = due.Format(time.RFC3339Nano)
	}
	raw["_execution_submission"] = submission
	summary["operation"] = operation
	summary["identity"].(map[string]any)["operation"] = operation
	source.Payload, source.Summary = mustJSON(payload), mustJSON(summary)
	c.send(t, "POST", c.workspacePath(), "", c.workspace, source, 201)
	c.prepareOriginalSource(t, tid, source)
	in := reviewStart{BindingID: c.binding.ID, Generation: c.binding.Generation, BrandID: c.brand, ApplicationID: c.app, TaskID: tid, ChromeRapidoCoupon: true}
	if due.IsZero() {
		in.ExecutionID = mapString(c.send(t, "POST", "/automation/my-review-executions", c.login, "", env, 202), "execution_id")
	} else {
		env["expires_at"] = due.Add(2 * time.Hour).Format(time.RFC3339Nano)
		in.DueAt = due.Format(time.RFC3339Nano)
		in.ScheduledReviews = true
		in.ExecutionID = mapString(c.send(t, "POST", "/automation/my-review-schedules", c.login, "", map[string]any{"due_at": in.DueAt, "envelope": env}, 201), "execution_id")
	}
	return in
}

func (c couponClient) poll(t *testing.T, proof, want string) {
	t.Helper()
	got := c.send(t, "POST", c.path, "", c.token, map[string]any{chromeRapidoScope: true, "code_challenge": reviewProofDigest(proof)}, 200)
	if got["available"] != (want != "") || mapString(got, "execution_id") != want {
		t.Fatal("unexpected offer", got)
	}
}

func (c couponClient) claim(t *testing.T, in reviewStart, proof string) (string, string, map[string]any) {
	t.Helper()
	for range 2 {
		c.poll(t, proof, in.ExecutionID)
	}
	grant := c.send(t, "POST", "/automation/review-session-grants/redeem", "", "", map[string]any{"code_verifier": proof}, 200)
	token, rid := mapString(grant, "device_bearer"), mapString(grant, "resource_id")
	if rid == c.binding.ResourceID || mapString(grant, "task_id") != in.TaskID {
		t.Fatal("incorrect grant")
	}
	path := "/automation/resources/" + rid
	hb := c.send(t, "POST", path+"/heartbeats", "", token, map[string]any{"resource_generation": 1, "expected_revision": 1, "event_id": newID(), "runtime_version": "1.0.0", "observed_at": now().Format(time.RFC3339Nano)}, 200)
	claim := c.send(t, "POST", path+"/claims", "", token, map[string]any{"resource_generation": 1, "expected_revision": hb["revision"], "idempotency_key": newID()}, 200)
	assignment := claim["assignment"].(map[string]any)
	if assignment["task_id"] != in.TaskID || assignment["execution_id"] != in.ExecutionID {
		t.Fatal("wrong assignment")
	}
	lease := map[string]any{"resource_id": rid, "resource_generation": 1, "lease_id": assignment["lease_id"], "fencing_token": assignment["fencing_token"]}
	base := "/automation/executions/" + in.ExecutionID
	check := copyMap(lease)
	check["brand_id"], check["application_id"], check["task_id"] = in.BrandID, in.ApplicationID, in.TaskID
	got := c.send(t, "POST", base+"/lease-checks", "", token, check, 200)
	if got[chromeRapidoScope] != true || got["binding_id"] != in.BindingID || got["binding_generation"] != float64(1) {
		t.Fatal("missing original enrollment")
	}
	lease["expected_revision"] = claim["execution_revision"]
	lease["idempotency_key"] = newID()
	renewal := c.send(t, "POST", base+"/lease-renewals", "", token, lease, 200)
	if renewal["lease_id"] != assignment["lease_id"] || renewal["fencing_token"] != assignment["fencing_token"] || renewal["revision"] != claim["execution_revision"].(float64)+1 {
		t.Fatal("renewal scope changed")
	}
	return token, rid, assignment
}

func (c couponClient) checkAccount(t *testing.T, expected string) {
	t.Helper()
	var held AccountLock
	if err := c.a.DB.Take(&held, "account_ref = ?", digest([]string{c.brand, c.shop})).Error; err != nil || held.ExecutionID != expected {
		t.Fatalf("store held by %s, want %s: %v", held.ExecutionID, expected, err)
	}
}

func TestChromeRapidoCouponLifecycle(t *testing.T) {
	c := newCouponClient(t, false)
	list := devicesPath + "?brand_id=" + c.brand + "&application_id=" + c.app
	items := func() []any { return c.send(t, "GET", list, c.login, "", nil, 200)["items"].([]any) }
	if len(items()) != 0 {
		t.Fatal("heartbeat alone marked ready")
	}
	proof := portableTestProof(t)
	c.send(t, "POST", c.path, "", c.token, map[string]any{"pilot_auto": true, chromeRapidoScope: true, "code_challenge": reviewProofDigest(proof)}, 409)
	c.poll(t, proof, "")
	if err := c.a.DB.Model(&IdempotencyRecord{}).Where("key_hash = ?", presenceKey(c.binding.ResourceID)).Update("created_at", now().Add(-33*time.Second)).Error; err != nil {
		t.Fatal(err)
	}
	devices := items()
	if len(devices) != 1 || devices[0].(map[string]any)["client"] != "chrome" || devices[0].(map[string]any)["ready_brand_ids"].([]any)[0] != c.brand {
		t.Fatal("missing ready Chrome")
	}
	if len(c.send(t, "GET", devicesPath, c.login, "", nil, 200)["items"].([]any)) != 0 {
		t.Fatal("Chrome listed for legacy work")
	}
	price := c.create(t, "price", time.Time{})
	c.send(t, "POST", startPath, c.login, "", price, 403)
	in := c.create(t, "coupon", time.Time{})
	c.poll(t, proof, "")
	path := startPath + "/" + in.ExecutionID
	read := path + "?binding_id=" + in.BindingID + "&resource_generation=1"
	c.send(t, "GET", read, c.login, "", nil, 404)
	if c.send(t, "GET", path, c.login, "", nil, 200)["start_status"] != "MANUAL" {
		t.Fatal("unapproved execution marked approved")
	}
	invalid := in
	invalid.ChromeRapidoCoupon = false
	c.send(t, "POST", startPath, c.login, "", invalid, 403)
	c.send(t, "POST", c.path, "", c.token, map[string]bool{"enabled": false}, 200)
	if len(items()) != 0 {
		t.Fatal("disabled still ready")
	}
	c.send(t, "POST", startPath, c.login, "", in, 409)
	c.poll(t, proof, "")
	for range 2 {
		c.send(t, "POST", startPath, c.login, "", in, 200)
	}
	if got := c.send(t, "GET", read, c.login, "", nil, 200); got[chromeRapidoScope] != true || got["execution_id"] != in.ExecutionID || got["binding_id"] != in.BindingID {
		t.Fatal("wrong approval readback")
	}
	c.send(t, "GET", path+"?binding_id="+newID()+"&resource_generation=1", c.login, "", nil, 409)
	if c.send(t, "GET", path, c.login, "", nil, 200)["start_status"] != "AUTO" {
		t.Fatal("missing approval")
	}
	c.mutateDispatch(t, in, func(raw map[string]any) { raw["review_started"] = true }, 409)
	token, rid, assignment := c.claim(t, in, proof)
	c.mutateDispatch(t, in, func(raw map[string]any) { raw["review_started"] = true }, 409)
	c.checkAccount(t, in.ExecutionID)
	next := c.create(t, "coupon", time.Time{})
	c.send(t, "POST", startPath, c.login, "", next, 200)
	c.poll(t, portableTestProof(t), "")
	c.finishWithServiceReceipt(t, in.TaskID, in.ExecutionID, rid, token, assignment, func(proof map[string]any, service string) {
		path := "/service-review-closures/" + in.TaskID
		c.send(t, "POST", path, "", service, proof, 409)
		event := couponEvent(assignment, "EXECUTION_COMPLETED", 4)
		event["result_ref"] = in.TaskID
		c.send(t, "POST", "/automation/executions/"+in.ExecutionID+"/events", "", token, event, 409)
		c.checkAccount(t, in.ExecutionID)
		for _, bad := range []string{"pending", "stale", "unsigned"} {
			c.pinReview(t, in, proof, bad)
			c.send(t, "POST", path, "", service, proof, 409)
		}
		c.pinReview(t, in, proof, "")
		for _, key := range []string{"result_id", "result_sha256", "proof_sha256", "output_sha256"} {
			wrong := copyMap(proof)
			wrong[key] = textHash("wrong")
			c.send(t, "POST", path, "", service, wrong, 409)
		}
		c.checkAccount(t, in.ExecutionID)
	})
	c.checkAccount(t, "")
	c.poll(t, portableTestProof(t), next.ExecutionID)
}

func TestReviewStartScheduledAssignmentKeepsOnlyOriginalExecution(t *testing.T) {
	c := newCouponClient(t, true)
	db := c.a.DB
	proof := portableTestProof(t)
	c.poll(t, proof, "")
	due := now().Add(2 * time.Second)
	in := c.create(t, "coupon", due)
	wrong := in
	wrong.DueAt = due.Add(time.Second).Format(time.RFC3339Nano)
	c.send(t, "POST", startPath, c.login, "", wrong, 409)
	wrong = in
	wrong.ScheduledReviews = false
	wrong.DueAt = ""
	c.send(t, "POST", startPath, c.login, "", wrong, 409)
	c.send(t, "POST", startPath, c.login, "", in, 200)
	if err := db.Where("session_hash = ?", c.binding.LoginHash).Delete(&LoginSession{}).Error; err != nil {
		t.Fatal(err)
	}
	var g reviewSessionGrant
	if err := db.Take(&g, "execution_id = ?", in.ExecutionID).Error; err != nil {
		t.Fatal(err)
	}
	if err := checkReviewSessionLogin(db, g); err != nil {
		t.Fatal(err)
	}
	c.poll(t, proof, "")
	time.Sleep(time.Until(due) + time.Millisecond)
	for range 2 {
		if err := c.a.DispatchReviewSchedules(context.Background()); err != nil {
			t.Fatal(err)
		}
		c.poll(t, proof, in.ExecutionID)
	}
	other := g
	other.TaskID = "other-task"
	if err := checkReviewSessionLogin(db, other); err == nil {
		t.Fatal("grant accepted for another task")
	}
	other = g
	other.ExecutionID = newID()
	if err := checkReviewSessionLogin(db, other); err == nil {
		t.Fatal("grant accepted for another execution")
	}
	if err := db.Model(&reviewSchedule{}).Where("execution_id = ?", in.ExecutionID).Update("due_at", due.Add(-time.Second)).Error; err != nil {
		t.Fatal(err)
	}
	c.poll(t, proof, "")
	if err := db.Model(&reviewSchedule{}).Where("execution_id = ?", in.ExecutionID).Update("due_at", due).Error; err != nil {
		t.Fatal(err)
	}
	token, rid, assignment := c.claim(t, in, proof)
	if err := revokeScheduledDevices(db, c.binding.EmployeeID); err != nil {
		t.Fatal(err)
	}
	if err := checkReviewSessionLogin(db, g); err == nil {
		t.Fatal("revoked device retained scheduled grant")
	}
	c.send(t, "GET", "/automation/resources/"+rid, "", token, nil, 401)
	c.send(t, "POST", "/automation/executions/"+in.ExecutionID+"/lease-renewals", "", token, map[string]any{"resource_id": rid, "resource_generation": 1, "lease_id": assignment["lease_id"], "fencing_token": assignment["fencing_token"], "idempotency_key": newID(), "expected_revision": 1}, 401)
	c.checkAccount(t, in.ExecutionID)
	var count int64
	if err := db.Model(&Execution{}).Count(&count).Error; err != nil || count != 1 {
		t.Fatal("schedule did not retain exactly one execution", count, err)
	}
}

func (c couponClient) pinReview(t *testing.T, in reviewStart, proof map[string]any, invalid string) {
	t.Helper()
	var row serviceTaskWorkspace
	if err := c.a.DB.Take(&row, "task_id = ?", in.TaskID).Error; err != nil {
		t.Fatal(err)
	}
	var payload, summary map[string]any
	if json.Unmarshal([]byte(row.Payload), &payload) != nil || json.Unmarshal([]byte(row.Summary), &summary) != nil {
		t.Fatal("missing workspace")
	}
	raw := payload["task"].(map[string]any)
	raw["review_started"] = true
	raw["_chrome_coupon_binding"] = couponBinding{in.TaskID, c.binding.EmployeeID, in.ExecutionID, in.BrandID, in.ApplicationID, in.BindingID, in.Generation, mapString(proof, "resource_id"), 1, mapString(proof, "lease_id"), mapInt(proof, "fencing_token")}
	raw["_chrome_coupon_stop"] = proof["proof_sha256"]
	raw["execution_id"], summary["execution_id"] = in.ExecutionID, in.ExecutionID
	raw["coupon_review_revision"], summary["coupon_review_revision"] = 1, 1
	result := summary["review_result"].(map[string]any)
	result["complete"], result["outcome"], result["result_sha256"] = true, "FAIL", proof["result_sha256"]
	archive := summary["file_archive"].(map[string]any)
	archive["state"] = "VERIFIED"
	archive["output"] = map[string]any{"state": "VERIFIED", "revision": 1, "files": []any{map[string]any{"file_id": proof["output_file_id"], "sha256": proof["output_sha256"]}}}
	raw["review_result"] = result
	raw["coupon_review_result"] = map[string]any{"complete": true, "outcome": "FAIL"}
	delete(raw, "coupon_review_pending")
	raw["coupon_review_archives"] = []any{archive["output"]}
	switch invalid {
	case "pending":
		raw["coupon_review_pending"] = map[string]any{}
	case "stale":
		raw["coupon_review_archives"] = []any{map[string]any{"state": "VERIFIED", "revision": 1, "files": []any{map[string]any{"file_id": newID(), "sha256": textHash("latest")}}}}
	case "unsigned":
		delete(raw, "_chrome_coupon_stop")
	}
	c.send(t, "PUT", c.workspacePath()+"/"+in.TaskID, "", c.workspace, replaceWorkspaceRequest{ExpectedRevision: row.Revision, Payload: mustJSON(payload), Summary: mustJSON(summary)}, 200)
}

func couponEvent(assignment map[string]any, status string, revision int) map[string]any {
	event := copyMap(assignment)
	event["message_type"] = "EXECUTION_REPORT"
	event["progress"] = 100
	event["error_code"] = nil
	event["result_ref"] = nil
	event["status"], event["event_revision"], event["event_id"] = status, revision, newID()
	return event
}

func TestChromeRapidoUnverifiedStopRetainsAccount(t *testing.T) {
	for _, reason := range []string{"failed", "expired"} {
		t.Run(reason, func(t *testing.T) {
			c := newCouponClient(t, false)
			proof := portableTestProof(t)
			c.poll(t, proof, "")
			in := c.create(t, "coupon", time.Time{})
			c.send(t, "POST", startPath, c.login, "", in, 200)
			token, _, assignment := c.claim(t, in, proof)
			path := "/automation/executions/" + in.ExecutionID + "/events"
			c.send(t, "POST", path, "", token, couponEvent(assignment, "RUNNING", 1), 200)
			wrong := couponEvent(assignment, "FAILED", 2)
			wrong["error_code"] = "BAPE_NO_EXPORT"
			c.send(t, "POST", path, "", token, wrong, 409)
			event := couponEvent(assignment, "FAILED", 2)
			event["error_code"] = "COLLECTION_FAILED"
			expected := "FAILED"
			if reason == "expired" {
				if err := c.a.DB.Model(&Execution{}).Where("id = ?", in.ExecutionID).Update("lease_expires_at", now().Add(-time.Second)).Error; err != nil {
					t.Fatal(err)
				}
				event = couponEvent(assignment, "EXECUTION_COMPLETED", 4)
				event["result_ref"] = in.TaskID
				expected = "OUTCOME_UNKNOWN"
			}
			receipt := c.send(t, "POST", path, "", token, event, 200)
			if receipt["dispatch_state"] != expected || receipt["closure_state"] == "RECEIVED" {
				t.Fatal("unexpected closure", receipt)
			}
			c.checkAccount(t, in.ExecutionID)
		})
	}
}

func (c couponClient) mutateDispatch(t *testing.T, in reviewStart, edit func(map[string]any), status int) {
	t.Helper()
	var row serviceTaskWorkspace
	if err := c.a.DB.Take(&row, "task_id = ?", in.TaskID).Error; err != nil {
		t.Fatal(err)
	}
	var payload map[string]any
	if json.Unmarshal([]byte(row.Payload), &payload) != nil {
		t.Fatal("missing workspace")
	}
	edit(payload["task"].(map[string]any))
	c.send(t, "PUT", c.workspacePath()+"/"+in.TaskID, "", c.workspace, replaceWorkspaceRequest{ExpectedRevision: row.Revision, Payload: mustJSON(payload), Summary: json.RawMessage(row.Summary)}, status)
}
func TestChromeRapidoRequiresOriginalDispatch(t *testing.T) {
	c := newCouponClient(t, false)
	proof := portableTestProof(t)
	c.poll(t, proof, "")
	for _, key := range []string{"_execution_submission", "dispatch_issued_at", "summary_version", "execution_id", "review_started"} {
		in := c.create(t, "coupon", time.Time{})
		expected := 403
		c.mutateDispatch(t, in, func(raw map[string]any) {
			switch key {
			case "execution_id":
				raw[key] = newID()
			case "review_started":
				raw[key] = true
				expected = 409
			default:
				delete(raw, key)
			}
		}, 200)
		c.send(t, "POST", startPath, c.login, "", in, expected)
		c.poll(t, proof, "")
	}
}

func TestChromeRapidoOnlyFreshUnclaimedResourceResumes(t *testing.T) {
	c := newCouponClient(t, false)
	proof := portableTestProof(t)
	c.poll(t, proof, "")
	in := c.create(t, "coupon", time.Time{})
	c.send(t, "POST", startPath, c.login, "", in, 200)
	c.poll(t, proof, in.ExecutionID)
	grant := c.send(t, "POST", "/automation/review-session-grants/redeem", "", "", map[string]any{"code_verifier": proof}, 200)
	token, rid := mapString(grant, "device_bearer"), mapString(grant, "resource_id")
	path := "/automation/resources/" + rid
	heartbeat := func(want int) map[string]any {
		row := c.send(t, "GET", path, "", token, nil, 200)
		return c.send(t, "POST", path+"/heartbeats", "", token, map[string]any{"resource_generation": 1, "expected_revision": row["revision"], "event_id": newID(), "runtime_version": "1.0.0", "observed_at": now().Format(time.RFC3339Nano)}, want)
	}
	offline := func() {
		if err := c.a.DB.Model(&Resource{}).Where("id = ?", rid).Updates(map[string]any{"state": "OFFLINE", "last_heartbeat": now().Add(-2 * time.Minute)}).Error; err != nil {
			t.Fatal(err)
		}
	}
	heartbeat(200)
	offline()
	c.send(t, "POST", c.path, "", c.token, map[string]bool{"enabled": false}, 200)
	heartbeat(409)
	c.poll(t, proof, "")
	hb := heartbeat(200)
	if hb["state"] != "READY" {
		t.Fatal("same original resource not resumed")
	}
	c.send(t, "POST", path+"/claims", "", token, map[string]any{"resource_generation": 1, "expected_revision": hb["revision"], "idempotency_key": newID()}, 200)
	c.checkAccount(t, in.ExecutionID)
	offline()
	if heartbeat(200)["state"] != "OFFLINE" {
		t.Fatal("claimed session revived")
	}
	c.checkAccount(t, in.ExecutionID)
}

func TestChromeRapidoManualStatusIndependentOfChrome(t *testing.T) {
	c := newCouponClient(t, false)
	in := c.create(t, "coupon", time.Time{})
	path := startPath + "/" + in.ExecutionID
	state := func() map[string]any { return c.send(t, "GET", path, c.login, "", nil, 200) }
	c.a.Config.EmployeeDeviceBindings = false
	if got := state(); got["start_status"] != "MANUAL" || got[chromeRapidoScope] != false {
		t.Fatal("disabled extension hid manual start", got)
	}
	c.send(t, "GET", path+"?binding_id="+in.BindingID+"&resource_generation=1", c.login, "", nil, 403)
	price := c.create(t, "price", time.Time{})
	c.send(t, "GET", startPath+"/"+price.ExecutionID, c.login, "", nil, 403)
	c.a.Config.EmployeeDeviceBindings = true
	if state()[chromeRapidoScope] != true {
		t.Fatal("eligible coupon unavailable")
	}
	old := c.create(t, "coupon", time.Time{})
	c.mutateDispatch(t, old, func(raw map[string]any) { delete(raw, "_execution_submission") }, 200)
	if got := c.send(t, "GET", startPath+"/"+old.ExecutionID, c.login, "", nil, 200); got["start_status"] != "MANUAL" || got[chromeRapidoScope] != false {
		t.Fatal("legacy task cannot use manual workflow", got)
	}
	c.poll(t, portableTestProof(t), "")
	c.send(t, "POST", startPath, c.login, "", in, 200)
	c.a.Config.EmployeeDeviceBindings = false
	if got := state(); got["start_status"] == "MANUAL" {
		t.Fatal("already approved Chrome job became available for manual start", got)
	}
}

func TestChromeRapidoPickupDeadlineProjection(t *testing.T) {
	c := newCouponClient(t, true)
	db := c.a.DB
	c.poll(t, portableTestProof(t), "")
	due := now().Add(10 * time.Minute)
	in := c.create(t, "coupon", due)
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
		expired, err := expiredCouponPickups(db, []Execution{e}, at)
		if err != nil || expired[e.ID] != want {
			t.Fatalf("unexpected pickup projection %v: %v", expired, err)
		}
	}
	end := due.Add(scheduledPickupWindow)
	check(end.Add(-time.Microsecond), false)
	check(end, true)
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
	// Advance the synthetic assignment and schedule together past the pickup window.
	past := now().Add(-scheduledPickupWindow - time.Second)
	in.DueAt = past.Format(time.RFC3339Nano)
	if err := db.Model(&reviewSchedule{}).Where("execution_id = ?", in.ExecutionID).Update("due_at", past).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&Execution{}).Where("id = ?", in.ExecutionID).Update("state", "QUEUED").Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&IdempotencyRecord{}).Where("key_hash = ?", reviewSourceKeyFor(reviewStartScope, in.ExecutionID)).Updates(map[string]any{"response": string(mustJSON(in)), "request_hash": digest(in)}).Error; err != nil {
		t.Fatal(err)
	}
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
	var stored Execution
	if err := db.Take(&stored, "id = ?", in.ExecutionID).Error; err != nil || stored.State != "QUEUED" {
		t.Fatal("read changed execution", err)
	}
}
