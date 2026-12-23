//go:build baseplatform

package core

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"gorm.io/gorm"
)

type archiveFixture struct {
	chromeBapeClient
	in                  reviewStart
	ex                  Execution
	old, verifier, path string
}

func (f archiveFixture) edit(t *testing.T, status int, apply func(task, archive, summary map[string]any)) {
	t.Helper()
	var row serviceTaskWorkspace
	recoveryOK(t, f.a.DB.Take(&row, "task_id = ?", f.in.TaskID).Error)
	var payload, summary map[string]any
	recoveryOK(t, json.Unmarshal([]byte(row.Payload), &payload))
	recoveryOK(t, json.Unmarshal([]byte(row.Summary), &summary))
	apply(payload["task"].(map[string]any), payload["archive"].(map[string]any), summary)
	f.send(t, "PUT", f.workspacePath()+"/"+f.in.TaskID, "", f.workspace, replaceWorkspaceRequest{ExpectedRevision: row.Revision, Payload: mustJSON(payload), Summary: mustJSON(summary)}, status)
}

func archiveOrder(t *testing.T) archiveFixture {
	t.Helper()
	return archiveWithHistory(t, false)
}
func archiveWithHistory(t *testing.T, resumed bool) archiveFixture {
	t.Helper()
	c, in, old := expiredChromeBapeEvents(t, false, resumed)
	var ex Execution
	recoveryOK(t, c.a.DB.Take(&ex, "id = ?", in.ExecutionID).Error)
	// The assignment itself can already have expired. Never extend it.
	mrUpdate(t, c.a, &Execution{}, "id = ?", in.ExecutionID, map[string]any{"expires_at": *ex.LeaseExpiresAt})
	mrUpdate(t, c.a, &employeeDeviceBinding{}, "id = ?", in.BindingID, map[string]any{"runtime_version": "0.2.10"})
	mrUpdate(t, c.a, &Resource{}, "id = ?", c.binding.ResourceID, map[string]any{"runtime_version": "0.2.10"})
	f := archiveFixture{c, in, ex, old, portableTestProof(t), "/automation/review-recovery/" + ex.ID}
	f.edit(t, 200, func(raw, archive, summary map[string]any) {
		raw["state"], summary["state"] = "RUNNING", "RUNNING"
		raw["progress_revision"], summary["progress_revision"], raw["progress_status"] = 1, 1, "RUNNING"
		raw["_chrome_bape_binding"] = chromeBinding{in.TaskID, c.binding.EmployeeID, in.ExecutionID, in.BrandID, in.ApplicationID, in.BindingID, in.Generation, ex.ResourceID, 1, ex.LeaseID, ex.Fence}
		raw["bape_inventory_sha256"] = textHash("inventory")
		raw["bape_snapshot_sha256"] = textHash("snapshot")
		raw["bape_export_started"], raw["bape_intent_sha256"] = true, textHash("intent")
		raw["bape_submitted_after"], raw["bape_intent_registered_at"] = now().Add(-9*time.Minute).UTC(), now().Add(-8*time.Minute).UTC()
		ids := []string{"10", "11"}
		raw["_chrome_bape_baseline"] = map[string]any{"ids": ids, "sha256": digest([]any{raw["bape_intent_sha256"], ids})}
	})
	return f
}

func (f archiveFixture) status(t *testing.T) map[string]any {
	t.Helper()
	return f.send(t, "GET", f.path+"?brand_id="+f.brand, f.login, "", nil, 200)
}

func (f archiveFixture) approve(t *testing.T) map[string]any {
	t.Helper()
	view := f.status(t)
	ch, ok := view["device_confirmation"].(map[string]any)
	if !ok || ch["phase"] != "ARCHIVE_REQUIRED" || view["can_unlock"] != false || view["store_held"] != true {
		t.Fatal("no archive confirmation", view)
	}
	mac := hmac.New(sha256.New, []byte(textHash(f.token)))
	mac.Write([]byte("ops-core/bape-archive/v1\n" + mapString(ch, "challenge") + "\n" + reviewProofDigest(f.old) + "\n" + reviewProofDigest(f.verifier)))
	return map[string]any{"action": "ARCHIVE", "task_id": f.in.TaskID, "brand_id": f.brand, "expected_revision": view["revision"], "idempotency_key": newID(),
		"device_confirmation": map[string]any{"challenge": ch["challenge"], "code_challenge": reviewProofDigest(f.verifier), "proof": hex.EncodeToString(mac.Sum(nil))}}
}

func (f archiveFixture) lease() map[string]any {
	return map[string]any{"resource_id": f.ex.ResourceID, "resource_generation": 1, "lease_id": f.ex.LeaseID, "fencing_token": f.ex.Fence, "task_id": f.in.TaskID, "brand_id": f.brand, "application_id": f.app}
}

func (f archiveFixture) exchange(t *testing.T) string {
	t.Helper()
	body := map[string]any{"code_verifier": f.verifier, "archive_only": true}
	var bearer string
	for range 2 {
		response := f.send(t, "POST", "/automation/review-session-grants/redeem", "", "", body, 200)
		if response["archive_only"] != true || response["execution_id"] != f.ex.ID || response["resource_id"] != f.ex.ResourceID ||
			response["task_id"] != f.in.TaskID || response["device_bearer"] != "p4s."+reviewProofDigest("ops-core/bape-archive/v1\x00"+f.verifier) {
			t.Fatal("wrong archive scope")
		}
		bearer = mapString(response, "device_bearer")
	}
	return bearer
}

func TestChromeBapeArchiveOriginalOnly(t *testing.T) {
	for _, resumed := range []bool{false, true} {
		t.Run(fmt.Sprintf("resumed=%v", resumed), func(t *testing.T) { checkOriginalArchive(t, resumed) })
	}
}
func checkOriginalArchive(t *testing.T, resumed bool) {
	f := archiveWithHistory(t, resumed)
	end := f.ex.EventRevision + 1
	if resumed && end != 4 || !resumed && end != 2 {
		t.Fatal("wrong event cursor")
	}
	db := f.a.DB
	recoveryOK(t, db.Callback().Query().Before("gorm:query").Register("test:archive-lock", func(q *gorm.DB) {
		if _, ok := q.Statement.Clauses["FOR"]; ok && strings.Contains(strings.ToLower(fmt.Sprint(q.Statement.Clauses["SELECT"].Expression)), "count(") {
			t.Fatal("aggregate probe inherited FOR UPDATE")
		}
	}))
	var before reviewSessionGrant
	recoveryOK(t, db.Take(&before, "execution_id = ?", f.ex.ID).Error)
	request := f.approve(t)
	c := request["device_confirmation"].(map[string]any)
	for _, k := range []string{"proof", "challenge", "code_challenge"} {
		old := c[k]
		c[k] = textHash(newID())
		if k == "code_challenge" {
			c[k] = reviewProofDigest(f.old)
		}
		f.send(t, "POST", f.path, f.login, "", request, 409)
		c[k] = old
	}
	f.send(t, "POST", f.path, companyMonitorAdmin(t, f.a, "synthetic-csrf"), "", request, 409)
	request["action"] = "UNLOCK"
	f.send(t, "POST", f.path, f.login, "", request, 409)
	request["action"] = "ARCHIVE"
	for range 2 {
		r := f.send(t, "POST", f.path, f.login, "", request, 200)
		if r["state"] != "OUTCOME_UNKNOWN" || r["phase"] != "ARCHIVING" || r["revision"] != request["expected_revision"] {
			t.Fatal("approval changed execution", r)
		}
	}
	request["idempotency_key"] = newID()
	f.send(t, "POST", f.path, f.login, "", request, 409)
	during := f.status(t)
	if during["store_held"] != true || during["closure_received"] != false || during["device_confirmation"].(map[string]any)["phase"] != "ARCHIVING" {
		t.Fatal("unsafe status", during)
	}
	f.send(t, "POST", "/automation/review-session-grants/redeem", "", "", map[string]any{"code_verifier": f.verifier}, 404)
	f.send(t, "POST", "/automation/review-session-grants/redeem", "", "", map[string]any{"code_verifier": f.old, "archive_only": true}, 404)
	if checkReviewChallenge(db, reviewProofDigest(f.verifier)) == nil {
		t.Fatal("archive verifier available to normal grants")
	}
	token := f.exchange(t)
	path := "/automation/executions/" + f.ex.ID
	check := func(s string, want int) map[string]any {
		return f.send(t, "POST", path+"/lease-checks", "", s, f.lease(), want)
	}
	check("p4s."+reviewProofDigest("ops-core/p4-review/session\x00"+f.old), 401)
	check("p4s."+reviewProofDigest("ops-core/p4-review/session\x00"+f.verifier), 401)
	valid := check(token, 200)
	if valid["archive_only"] != true || valid["binding_id"] != f.in.BindingID || valid[chromeBapeScope] != true ||
		!ritualsTaskID.MatchString(mapString(valid, "archive_ref")) || valid["lease_expires_at"] != f.ex.LeaseExpiresAt.Format(time.RFC3339Nano) {
		t.Fatal("lease scope mismatch", valid)
	}
	wrong := f.lease()
	wrong["fencing_token"] = f.ex.Fence + 1
	f.send(t, "POST", path+"/lease-checks", "", token, wrong, 409)
	for _, p := range []string{path + "/lease-renewals", path + "/closure-evidence", "/automation/resources/" + f.ex.ResourceID + "/claims", "/automation/resources/" + f.ex.ResourceID + "/heartbeats"} {
		f.send(t, "POST", p, "", token, f.lease(), 401)
	}
	mrUpdate(t, f.a, &LoginSession{}, "session_hash = ?", textHash(f.login), map[string]any{"revoked": true})
	check(token, 401)
	mrUpdate(t, f.a, &LoginSession{}, "session_hash = ?", textHash(f.login), map[string]any{"revoked": false})
	mrUpdate(t, f.a, &Employee{}, "id = ?", f.ex.EmployeeID, map[string]any{"superadmin": false})
	check(token, 401)
	mrUpdate(t, f.a, &Employee{}, "id = ?", f.ex.EmployeeID, map[string]any{"superadmin": true})
	f.checkAccount(t, f.ex.ID)
	assignment := copyMap(f.ex.Envelope)
	assignment["execution_id"], assignment["lease_id"], assignment["fencing_token"] = f.ex.ID, f.ex.LeaseID, f.ex.Fence
	replay := chromeBapeEvent(assignment, "RUNNING", 1)
	replay["event_id"], replay["progress"] = f.in.TaskID+"-1", 1
	f.send(t, "POST", path+"/events", "", token, replay, 409)
	event := chromeBapeEvent(assignment, "EXECUTION_COMPLETED", int(end))
	event["event_id"], event["result_ref"] = bapeEventID(f.in.TaskID, end), f.in.TaskID
	f.send(t, "POST", path+"/events", "", token, event, 409)
	event["status"] = "UPLOAD_PENDING"
	f.send(t, "POST", path+"/events", "", token, event, 409)
	event["status"] = "EXECUTION_COMPLETED"
	f.archiveResult(t, mapString(valid, "archive_ref"))
	f.checkAccount(t, f.ex.ID)
	if resumed {
		for _, wrong := range []int64{2, 3, 5} {
			stale := copyMap(event)
			stale["event_id"], stale["event_revision"] = bapeEventID(f.in.TaskID, wrong), wrong
			f.send(t, "POST", path+"/events", "", token, stale, 409)
		}
		f.checkAccount(t, f.ex.ID)
	}
	receipt := f.send(t, "POST", path+"/events", "", token, event, 200)
	if receipt["lease_current"] != false || receipt["closure_state"] != "RECEIVED" || receipt["business_validation_required"] != false {
		t.Fatal("wrong terminal receipt", receipt)
	}
	f.checkAccount(t, "")
	after := f.status(t)
	if after["state"] != "EXECUTION_COMPLETED" || after["device_confirmation"].(map[string]any)["phase"] != "ARCHIVED" ||
		after["closure_received"] != true || after["store_held"] != false || mapInt(after, "revision") != f.ex.Revision+1 {
		t.Fatal("bad readback", after)
	}
	f.send(t, "POST", path+"/events", "", token, event, 401)
	f.edit(t, 403, func(task, archive, summary map[string]any) { task["updated_at"] = now().UTC() })
	check(token, 401)
	f.send(t, "POST", f.path, f.login, "", request, 409)
	var grant reviewSessionGrant
	var ex Execution
	recoveryOK(t, db.Take(&grant, "execution_id = ?", f.ex.ID).Error)
	recoveryOK(t, db.Take(&ex, "id = ?", f.ex.ID).Error)
	if digest(grant) != digest(before) || !ex.LeaseExpiresAt.Equal(*f.ex.LeaseExpiresAt) || !ex.ExpiresAt.Equal(*f.ex.LeaseExpiresAt) {
		t.Fatal("reactivated earlier grant or lease")
	}
	for _, test := range []struct {
		model any
		want  int64
	}{{&Execution{}, 1}, {&TaskNotification{}, 0}, {&ResourceEvent{}, end}, {&reviewSessionGrant{}, 1}, {&FileRecord{}, 2}} {
		var n int64
		recoveryOK(t, db.Model(test.model).Count(&n).Error)
		if n != test.want {
			t.Fatalf("unexpected %T count %d", test.model, n)
		}
	}
}

func (f archiveFixture) archiveResult(t *testing.T, ref string) {
	t.Helper()
	f.edit(t, 409, func(task, archive, summary map[string]any) { task["_chrome_bape_upload_started"] = true })
	f.edit(t, 200, func(task, archive, summary map[string]any) {
		task["_chrome_bape_upload_started"], task["_chrome_bape_archive_ref"] = true, ref
	})
	f.edit(t, 409, func(task, archive, summary map[string]any) { task["parameters"] = map[string]any{"column": "changed"} })
	f.edit(t, 409, func(task, archive, summary map[string]any) { task["_chrome_bape_archive_ref"] = newID() })
	intent := textHash("binding")
	f.edit(t, 200, func(task, archive, summary map[string]any) {
		task["_chrome_bape_processing"] = map[string]any{"binding": intent, "at": now().UTC()}
	})
	op := newID()
	tid := f.in.TaskID
	f.edit(t, 200, func(task, archive, summary map[string]any) {
		task["bape_capture_binding"], task["capture_sha256"], task["state"] = intent, textHash("zip"), "ARCHIVE_PENDING"
		summary["state"], summary["capture_sha256"] = "ARCHIVE_PENDING", task["capture_sha256"]
		summary["collection"] = map[string]any{"state": "COMPLETE", "complete": true, "recordCount": 5, "fileCount": 1}
		result := summary["review_result"].(map[string]any)
		result["complete"], result["outcome"], result["result_sha256"], result["capture_sha256"] = true, "FAIL", textHash("result"), task["capture_sha256"]
		task["review_result"] = result
		task["result"] = map[string]any{"output_sha256": textHash("out"), "output_size": 3}
		task["result_receipt"] = map[string]any{"result_id": tid, "task_id": tid, "execution_id": f.ex.ID, "result_sha256": textHash("result")}
		archive["output"] = map[string]any{"state": "PENDING", "files": []any{map[string]any{"role": "audit_package", "operation_id": op, "name": bapeResultFilename, "size": 3, "sha256": textHash("out")}}}
		summary["file_archive"].(map[string]any)["output"] = archive["output"]
	})
	service := f.bapeService(t, tid)
	upload := func(key string, status int) map[string]any {
		return archiveTestRequest(t, f.a, "PUT", "/service-file-uploads/"+key, service, strings.NewReader("out"), map[string]string{
			"Content-Type": "application/octet-stream", "Content-Disposition": "attachment; filename=" + bapeResultFilename, "X-File-Role": "result", "X-File-SHA256": textHash("out"), "X-File-Size": "3"}, status)
	}
	upload(newID(), 409)
	file := upload(op, 201)
	f.edit(t, 200, func(task, archive, summary map[string]any) {
		delete(task, "_chrome_bape_processing")
		output := archive["output"].(map[string]any)
		output["state"] = "VERIFIED"
		output["files"].([]any)[0].(map[string]any)["file_id"] = file["file_id"]
		summary["state"] = "COMPLETED"
		files := summary["file_archive"].(map[string]any)
		files["state"], files["output"] = "VERIFIED", output
	})
	f.edit(t, 200, func(task, archive, summary map[string]any) { task["_chrome_bape_stop"] = textHash("proof") })
	proof := f.lease()
	delete(proof, "task_id")
	proof["execution_id"], proof["result_id"], proof["result_sha256"] = f.ex.ID, tid, textHash("result")
	proof["output_file_id"], proof["output_sha256"], proof["proof_sha256"] = file["file_id"], textHash("out"), textHash("proof")
	for range 2 {
		f.send(t, "POST", "/service-review-closures/"+tid, "", service, proof, 200)
	}
}

func TestChromeBapeArchiveGuards(t *testing.T) {
	f := archiveOrder(t)
	request := f.approve(t)
	var row serviceTaskWorkspace
	recoveryOK(t, f.a.DB.Take(&row, "task_id = ?", f.in.TaskID).Error)
	scope := workspaceScope{service: f.a.Config.SharedWorkload.ServiceID, module: "P4", app: f.app, brand: f.brand}
	if !sitBapeArchiveIdle(f.a.DB, scope, row, f.ex) {
		t.Fatal("fully stopped pre-upload incident was not idle")
	}
	// Production pins a single pair and rejects any other assignment, even
	// when every worker, service and file check would otherwise pass.
	if err := sitHistoryIdle(f.a.DB, now()); err != errSITHistoryOperation {
		t.Fatalf("unapproved pair: %v", err)
	}
	original := f.a.Config
	f.a.Config.Mode = "production"
	f.a.Config.HA = &HAConfig{DeploymentEnvironment: "sit", ClusterID: sitWorkspaceCluster}
	f.a.Config.PublicOrigin = "https://" + shanghaiPortalHost
	if f.a.bapeArchiveIncident(f.in.TaskID, f.ex.ID) || f.a.validArchiveCapture(textHash("other")) {
		t.Fatal("wrong production pair or merchant ZIP")
	}
	f.a.Config = original
	for _, tc := range []struct {
		model          any
		field, id, col string
		bad, good      any
	}{
		{&LoginSession{}, "session_hash", f.binding.LoginHash, "revoked", true, false},
		{&employeeDeviceBinding{}, "id", f.binding.ID, "revoked", true, false},
		{&reviewSessionGrant{}, "execution_id", f.ex.ID, "login_hash", textHash(f.login), f.binding.LoginHash},
		{&reviewSessionGrant{}, "execution_id", f.ex.ID, "expires_at", now().Add(time.Hour), f.binding.ExpiresAt},
		{&Resource{}, "id", f.ex.ResourceID, "state", "BUSY", "QUARANTINED"},
		{&Resource{}, "id", f.ex.ResourceID, "last_heartbeat", now(), f.binding.ExpiresAt},
		{&Execution{}, "id", f.ex.ID, "lease_expires_at", now().Add(time.Hour), f.ex.LeaseExpiresAt},
		{&Execution{}, "id", f.ex.ID, "event_revision", 2, 1},
		{&AccountLock{}, "account_ref", f.ex.AccountRef, "fence", f.ex.Fence + 1, f.ex.Fence},
	} {
		mrUpdate(t, f.a, tc.model, tc.field+" = ?", tc.id, map[string]any{tc.col: tc.bad})
		if f.status(t)["device_confirmation"] != nil {
			t.Fatal("misidentified stopped assignment", tc.col)
		}
		f.send(t, "POST", f.path, f.login, "", request, 409)
		mrUpdate(t, f.a, tc.model, tc.field+" = ?", tc.id, map[string]any{tc.col: tc.good})
	}
	for _, field := range []string{"_chrome_bape_processing", "_chrome_bape_upload_started", "_chrome_bape_baseline", "bape_intent_sha256", "result_receipt", "review_started", "_chrome_bape_archive_ref"} {
		var doc map[string]any
		recoveryOK(t, json.Unmarshal([]byte(row.Payload), &doc))
		doc["task"].(map[string]any)[field] = nil
		changed := row
		changed.Payload = workspaceJSON(mustJSON(doc))
		if sitBapeArchiveIdle(f.a.DB, scope, changed, f.ex) {
			t.Fatal("unsafe transition", field)
		}
		mrUpdate(t, f.a, &serviceTaskWorkspace{}, "task_id = ?", f.in.TaskID, map[string]any{"payload": changed.Payload})
		if f.status(t)["device_confirmation"] != nil {
			t.Fatal("unsafe workspace", field)
		}
		mrUpdate(t, f.a, &serviceTaskWorkspace{}, "task_id = ?", f.in.TaskID, map[string]any{"payload": row.Payload})
	}
	upload := FileUploadIntent{Slot: 1, StorageKey: "inflight"}
	recoveryOK(t, f.a.DB.Create(&upload).Error)
	if f.status(t)["device_confirmation"] != nil {
		t.Fatal("in-flight upload")
	}
	recoveryOK(t, f.a.DB.Delete(&upload).Error)
	f.send(t, "POST", f.path, f.login, "", f.approve(t), 200)
	if sitBapeArchiveIdle(f.a.DB, scope, row, f.ex) {
		t.Fatal("approved but unreconciled archive cannot cross a source transition")
	}
	token := f.exchange(t)
	g, err := readBapeArchive(f.a.DB, f.ex.ID)
	recoveryOK(t, err)
	g.ExpiresAt = now().Add(-time.Second)
	g.RedeemBy = g.ExpiresAt
	mrUpdate(t, f.a, &IdempotencyRecord{}, "key_hash = ?", archiveKey(f.ex.ID), map[string]any{"request_hash": digest(g), "response": string(mustJSON(g))})
	f.send(t, "POST", "/automation/executions/"+f.ex.ID+"/lease-checks", "", token, f.lease(), 401)
	f.edit(t, 403, func(task, archive, summary map[string]any) {
		task["_chrome_bape_upload_started"], task["_chrome_bape_archive_ref"] = true, g.Ref
	})
	if f.status(t)["device_confirmation"] != nil {
		t.Fatal("expired approval reopened")
	}
	f.checkAccount(t, f.ex.ID)
}

func TestChromeBapeArchiveConcurrentConfirm(t *testing.T) {
	f := archiveOrder(t)
	// Shared SQLite uses the same serialized transaction discipline as the
	// production execution and account locks. Race different requests.
	pool, err := f.a.DB.DB()
	recoveryOK(t, err)
	pool.SetMaxOpenConns(1)
	in := f.approve(t)
	start := make(chan struct{})
	results := make(chan int, 2)
	for range 2 {
		in["idempotency_key"] = newID()
		req := httptest.NewRequest("POST", "/api/core/v1"+f.path, bytes.NewReader(mustJSON(in)))
		req.AddCookie(&http.Cookie{Name: sessionCookie, Value: f.login})
		req.AddCookie(&http.Cookie{Name: csrfCookie, Value: "synthetic-csrf"})
		req.Header.Set("Origin", f.a.Config.PublicOrigin)
		req.Header.Set("X-CSRF-Token", "synthetic-csrf")
		go func() { <-start; out := httptest.NewRecorder(); f.a.ServeHTTP(out, req); results <- out.Code }()
	}
	close(start)
	r1, r2 := <-results, <-results
	if !(r1 == 200 && r2 == 409 || r1 == 409 && r2 == 200) {
		t.Fatalf("expected only one approval, got %d and %d", r1, r2)
	}
	var n int64
	recoveryOK(t, f.a.DB.Model(&AuditEvent{}).Where("action = ?", "automation.review_recovery.archive").Count(&n).Error)
	if n != 1 {
		t.Fatal("duplicate approval audit", n)
	}
	f.checkAccount(t, f.ex.ID)
}

func TestChromeBapeArchiveResumedHistory(t *testing.T) {
	f := archiveWithHistory(t, true)
	db := f.a.DB
	var row serviceTaskWorkspace
	recoveryOK(t, db.Take(&row, "task_id = ?", f.in.TaskID).Error)
	scope := workspaceScope{service: f.a.Config.SharedWorkload.ServiceID, module: "P4", app: f.app, brand: f.brand}
	if !sitBapeArchiveIdle(db, scope, row, f.ex) || bapeStoppedEvents(db, f.ex, false, false) != "" {
		t.Fatal("wrong pre-upload classification")
	}
	var events []ResourceEvent
	recoveryOK(t, db.Where("execution_id = ?", f.ex.ID).Order("event_id").Find(&events).Error)
	if len(events) != 3 {
		t.Fatal("expected three event records")
	}
	sender := events[0].Sender
	ex := f.ex
	ex.Revision = 152
	for i, rev := range []int64{4, 115, 117} {
		events[i].Receipt["execution_revision"] = float64(rev)
	}
	valid := func(e []ResourceEvent) bool { return validBapeHistory(e, ex, sender, true, true) }
	if !valid(events) || valid(events[:1]) || valid(events[:2]) || valid(append(events, events[2])) || valid([]ResourceEvent{events[1], events[0], events[2]}) {
		t.Fatal("history shape")
	}
	for _, change := range []func(*ResourceEvent){
		func(e *ResourceEvent) { e.Receipt["execution_revision"] = float64(116) },
		func(e *ResourceEvent) { e.Receipt["business_validation_required"] = true },
		func(e *ResourceEvent) { e.Receipt["lease_current"] = false },
		func(e *ResourceEvent) { e.Receipt["receipt_id"] = events[0].Receipt["receipt_id"] },
		func(e *ResourceEvent) { e.Report["status"] = "UPLOAD_PENDING" },
		func(e *ResourceEvent) { e.Report["result_ref"] = f.in.TaskID },
		func(e *ResourceEvent) { e.Report["lease_id"] = newID() },
		func(e *ResourceEvent) { e.Report["fencing_token"] = ex.Fence + 1 },
		func(e *ResourceEvent) { e.ExecutionID = newID() },
		func(e *ResourceEvent) { e.Sender = newID() },
	} {
		bad := append([]ResourceEvent(nil), events...)
		bad[1].Report = copyMap(bad[1].Report)
		bad[1].Receipt = copyMap(bad[1].Receipt)
		change(&bad[1])
		bad[1].ContentHash = digest(bad[1].Report)
		if valid(bad) {
			t.Fatal("unsafe history")
		}
	}
	req := f.approve(t)
	f.send(t, "POST", f.path, f.login, "", req, 200)
	mrUpdate(t, f.a, &ResourceEvent{}, "id = ?", events[1].ID, map[string]any{"content_hash": textHash("changed")})
	if f.status(t)["device_confirmation"] != nil {
		t.Fatal("changed event after approval")
	}
	f.checkAccount(t, f.ex.ID)
}
