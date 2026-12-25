//go:build baseplatform

package core

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

func exportStatusRequest(in reviewStart, proof string) map[string]any {
	return map[string]any{"chrome_export_status": true, "code_challenge": reviewProofDigest(proof), "task_id": in.TaskID, "execution_id": in.ExecutionID}
}

func (c chromeExportClient) assertExportClosed(t *testing.T, in reviewStart, proof, state string) {
	t.Helper()
	var code any
	if state == "FAILED" {
		code = "EXPORT_UNAVAILABLE"
	}
	c.assertExportTerminal(t, in, proof, state, code)
}

func (c chromeExportClient) assertExportTerminal(t *testing.T, in reviewStart, proof, state string, code any) {
	t.Helper()
	c.assertChromeTerminal(t, in, exportStatusRequest(in, proof), "chrome_export_status", chromeExportScope, state, code)
}

func (c chromeExportClient) assertChromeTerminal(t *testing.T, in reviewStart, body map[string]any, flag, capability, state string, code any) {
	t.Helper()
	c.send(t, "POST", c.path, "", c.token, body, 409) // even a released lease needs its old deadline to pass
	db := c.a.DB
	mrUpdate(t, c.a, &Execution{}, "id = ?", in.ExecutionID, map[string]any{"lease_expires_at": now().Add(-time.Minute)})
	mrUpdate(t, c.a, &reviewSessionGrant{}, "execution_id = ?", in.ExecutionID, map[string]any{"expires_at": now().Add(-time.Minute)})
	c.send(t, "POST", c.path, "", c.token, map[string]any{"enabled": false}, 200)
	counts := func() string {
		var counts []int64
		for _, table := range []any{&IdempotencyRecord{}, &ResourceEvent{}, &Execution{}, &reviewSessionGrant{}, &AccountLock{}, &Resource{}, &AuditEvent{}} {
			var n int64
			if err := db.Model(table).Count(&n).Error; err != nil {
				t.Fatal(err)
			}
			counts = append(counts, n)
		}
		return digest(counts)
	}
	before := counts()
	want := map[string]any{capability: true, "brand_id": in.BrandID, "application_id": in.ApplicationID, "task_id": in.TaskID, "execution_id": in.ExecutionID,
		"binding_id": in.BindingID, "resource_generation": in.Generation, "closure_state": "RECEIVED", "lease_current": false, "status": state, "error_code": code}
	for range 2 {
		got := c.send(t, "POST", c.path, "", c.token, body, 200)
		if digest(got) != digest(want) {
			t.Fatal("wrong status receipt", got)
		}
	}
	if counts() != before || checkChromePresence(db, c.binding.ResourceID, capability) == nil {
		t.Fatal("status read changed records or pickup availability")
	}
	for name, value := range map[string]any{flag: false, "enabled": false, "pickup_only": capability, capability: true, "extra": true, "code_challenge": "bad"} {
		bad := copyMap(body)
		bad[name] = value
		c.send(t, "POST", c.path, "", c.token, bad, 422)
	}
	for name, value := range map[string]any{"task_id": newID(), "execution_id": newID(), "code_challenge": reviewProofDigest(portableTestProof(t))} {
		bad := copyMap(body)
		bad[name] = value
		c.send(t, "POST", c.path, "", c.token, bad, 403)
	}
	c.send(t, "POST", c.path+"?unexpected=1", "", c.token, body, 422)
	c.checkAccount(t, "")
}

func TestChromeExportNotSentRequiresFrozenProof(t *testing.T) {
	c := newChromeClient(t, newP4RegisteredFixture(t, "export"), false)
	proof := portableTestProof(t)
	c.poll(t, proof, "")
	in := c.createAt(t, "price_review", time.Time{}, now().Add(-5*time.Minute))
	c.send(t, "POST", startPath, c.login, "", in, 200)
	c.poll(t, proof, in.ExecutionID)
	status := exportStatusRequest(in, proof)
	c.send(t, "POST", c.path, "", c.token, status, 409)
	token, rid, assignment := c.claim(t, in, proof)
	path := "/automation/executions/" + in.ExecutionID + "/events"
	c.send(t, "POST", path, "", token, chromeExportEvent(assignment, "RUNNING", 1), 200)
	c.send(t, "POST", c.path, "", c.token, status, 409)
	service := c.exportService(t, in.TaskID)
	closure := "/service-review-closures/" + in.TaskID
	intent, inventory, stop := textHash("frozen intent"), textHash("initial inventory"), textHash("P4 signed not sent")
	receipt := map[string]any{"brand_id": c.brand, "application_id": c.app, "execution_id": in.ExecutionID, "resource_id": rid, "resource_generation": 1, "lease_id": assignment["lease_id"], "fencing_token": assignment["fencing_token"], "failure": "EXPORT_UNAVAILABLE", "proof_sha256": stop}
	write := func(state string, edit func(map[string]any), want int) {
		t.Helper()
		var row serviceTaskWorkspace
		if err := c.a.DB.Take(&row, "task_id = ?", in.TaskID).Error; err != nil {
			t.Fatal(err)
		}
		var payload, summary map[string]any
		if json.Unmarshal([]byte(row.Payload), &payload) != nil || json.Unmarshal([]byte(row.Summary), &summary) != nil {
			t.Fatal("invalid workspace")
		}
		raw := payload["task"].(map[string]any)
		raw["state"], summary["state"] = state, state
		raw["execution_id"], summary["execution_id"] = in.ExecutionID, in.ExecutionID
		edit(raw)
		c.send(t, "PUT", c.workspacePath()+"/"+in.TaskID, "", c.workspace, replaceWorkspaceRequest{ExpectedRevision: row.Revision, Payload: mustJSON(payload), Summary: mustJSON(summary)}, want)
	}
	freeze := func(raw map[string]any) {
		raw["_chrome_export_binding"] = chromeBinding{in.TaskID, c.binding.EmployeeID, in.ExecutionID, in.BrandID, in.ApplicationID, in.BindingID, in.Generation, rid, 1, mapString(assignment, "lease_id"), mapInt(assignment, "fencing_token")}
		raw["export_export_started"], raw["export_intent_sha256"], raw["export_inventory_sha256"] = true, intent, inventory
		raw["export_submitted_after"] = now().Add(-165 * time.Second).Format(time.RFC3339Nano)
		raw["export_intent_registered_at"] = now().Add(-160 * time.Second).Format(time.RFC3339Nano)
	}
	confirm := func(raw map[string]any) {
		raw["failure_reason"], raw["no_export_proof"], raw["_chrome_export_stop"] = "EXPORT_UNAVAILABLE", stop, stop
		raw["export_not_sent_intent_sha256"], raw["export_not_sent_proof"] = intent, stop
	}
	write("FAILED", func(raw map[string]any) { freeze(raw); confirm(raw) }, 409)
	write("RUNNING", freeze, 200)
	c.send(t, "POST", closure, "", service, receipt, 409)
	for _, key := range []string{"export_inventory_sha256", "export_intent_sha256", "export_not_sent_intent_sha256", "export_not_sent_proof", "no_export_proof", "_chrome_export_stop", "export_submitted_after", "export_intent_registered_at"} {
		t.Run("mismatch_"+key, func(t *testing.T) {
			c.mutateDispatch(t, in, func(raw map[string]any) { confirm(raw); raw["state"] = "FAILED"; raw[key] = textHash("mismatch") }, 409)
		})
	}
	for _, key := range []string{"_chrome_export_processing", "_chrome_export_upload_started", "result", "review_result", "capture_sha256", "collection", "export_capture_binding", "result_receipt", "review_started", "timing", "executionFinishedAt", "deliveryFinishedAt", "review_outcome"} {
		t.Run("activity_"+key, func(t *testing.T) {
			c.mutateDispatch(t, in, func(raw map[string]any) { confirm(raw); raw["state"] = "FAILED"; raw[key] = "existing" }, 409)
		})
	}
	c.checkAccount(t, in.ExecutionID)
	write("FAILED", confirm, 200)
	write("FAILED", confirm, 200) // same P4 stop can be recovered after a lost ACK
	archiveTestRequest(t, c.a, "PUT", "/service-file-uploads/"+newID(), service, strings.NewReader("late"), map[string]string{
		"Content-Type": "application/octet-stream", "Content-Disposition": "attachment; filename=" + exportResultFilename, "X-File-Role": "result", "X-File-SHA256": textHash("late"), "X-File-Size": "4",
	}, 409)
	c.send(t, "POST", closure, "", service, receipt, 200)
	c.send(t, "POST", c.path, "", c.token, status, 409)
	c.checkAccount(t, in.ExecutionID)
	event := chromeExportEvent(assignment, "FAILED", 2)
	event["error_code"] = "EXPORT_UNAVAILABLE"
	out := c.send(t, "POST", path, "", token, event, 200)
	if out["closure_state"] != "RECEIVED" || out["lease_current"] != false {
		t.Fatal("unconfirmed release")
	}
	c.checkAccount(t, "")
	c.assertExportClosed(t, in, proof, "FAILED")
	c.checkExportStatusConflicts(t, in, proof)
}

func TestChromeExportNotSentWindow(t *testing.T) {
	at := now()
	stamp := func(delta time.Duration) string { return at.Add(delta).Format(time.RFC3339Nano) }
	hash := textHash("imaginary intent")
	base := exportChromeTask{registeredPilotTask: registeredPilotTask{ExportConfirmed: true, State: "FAILED"}, Started: true, Failure: "EXPORT_UNAVAILABLE", Binding: &chromeBinding{}, Inventory: textHash("inventory"), Intent: hash, NotSentIntent: hash, NotSentProof: hash, Stop: hash, NoExport: hash, IssuedAt: stamp(-5 * time.Minute), SubmittedAfter: stamp(-125 * time.Second), RegisteredAt: stamp(-121 * time.Second)}
	payload := workspaceJSON(`{"task":{"review_outcome":null},"archive":{"inputs":{}}}`)
	if !base.validNotSent(payload, at) {
		t.Fatal("elapsed intent rejected")
	}
	for name, mutate := range map[string]func(*exportChromeTask){
		"still_open":                   func(v *exportChromeTask) { v.RegisteredAt = stamp(-time.Second) },
		"registered_exactly_120s":      func(v *exportChromeTask) { v.RegisteredAt = stamp(-120 * time.Second) },
		"submitted_exactly_120s":       func(v *exportChromeTask) { v.SubmittedAfter = stamp(-120 * time.Second) },
		"legacy_missing_registered":    func(v *exportChromeTask) { v.RegisteredAt = "" },
		"legacy_missing_submitted":     func(v *exportChromeTask) { v.SubmittedAfter = "" },
		"registration_before_dispatch": func(v *exportChromeTask) { v.RegisteredAt = stamp(-6 * time.Minute) },
		"submitted_before_dispatch":    func(v *exportChromeTask) { v.SubmittedAfter = stamp(-6 * time.Minute) },
		"wrong_offset":                 func(v *exportChromeTask) { v.RegisteredAt = strings.TrimSuffix(v.RegisteredAt, "Z") + "+02:00" },
		"unbound":                      func(v *exportChromeTask) { v.Binding = nil },
		"proof_missing":                func(v *exportChromeTask) { v.NotSentProof = "" },
	} {
		t.Run(name, func(t *testing.T) {
			current := base
			mutate(&current)
			if current.validNotSent(payload, at) {
				t.Fatal("accepted unresolved frozen intent")
			}
		})
	}
	if base.validNotSent(workspaceJSON(`{"task":{},"archive":{"output":{}}}`), at) {
		t.Fatal("output already registered")
	}
}

// Change one recorded fact on the local fixture at a time. Every rejection
// must leave the original account and facts intact for a later verified read.
func (c chromeExportClient) checkExportStatusConflicts(t *testing.T, in reviewStart, proof string) {
	t.Helper()
	c.checkChromeStatusConflicts(t, in, exportStatusRequest(in, proof))
}

func (c chromeExportClient) checkChromeStatusConflicts(t *testing.T, in reviewStart, body map[string]any) {
	t.Helper()
	otherBrand, otherApp := "44444444444444444444444444444444", "p4-coupon-review"
	if in.ChromeCoupon {
		otherBrand, otherApp = "33333333333333333333333333333333", "p4-export-price-verification"
	}
	db := c.a.DB
	var ex Execution
	var res Resource
	if err := db.Take(&ex, "id = ?", in.ExecutionID).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Take(&res, "id = ?", ex.ResourceID).Error; err != nil {
		t.Fatal(err)
	}
	var closure IdempotencyRecord
	if err := db.Take(&closure, "key_hash = ?", c.a.registeredClosureKey(ex, res)).Error; err != nil {
		t.Fatal(err)
	}
	var events []ResourceEvent
	if err := db.Where("execution_id = ?", ex.ID).Find(&events).Error; err != nil {
		t.Fatal(err)
	}
	var last ResourceEvent
	for _, event := range events {
		if mapInt(event.Report, "event_revision") == ex.EventRevision {
			last = event
		}
	}
	if last.ID == "" {
		t.Fatal("terminal event missing")
	}
	for _, tc := range []struct {
		name     string
		model    any
		where    string
		id       string
		column   string
		bad, old any
		code     int
	}{
		{"account_occupied", &AccountLock{}, "account_ref = ?", ex.AccountRef, "execution_id", ex.ID, "", 409},
		{"account_occupied_by_other", &AccountLock{}, "account_ref = ?", ex.AccountRef, "execution_id", newID(), "", 409},
		{"fence_changed", &AccountLock{}, "account_ref = ?", ex.AccountRef, "fence", ex.Fence + 1, ex.Fence, 409},
		{"resource_busy", &Resource{}, "id = ?", res.ID, "state", "BUSY", res.State, 409},
		{"resource_generation", &Resource{}, "id = ?", res.ID, "generation", res.Generation + 1, res.Generation, 409},
		{"employee_changed", &reviewSessionGrant{}, "execution_id = ?", ex.ID, "employee_id", "admin", ex.EmployeeID, 403},
		{"brand_changed", &reviewSessionGrant{}, "execution_id = ?", ex.ID, "brand_id", otherBrand, ex.BrandID, 403},
		{"application_changed", &reviewSessionGrant{}, "execution_id = ?", ex.ID, "application_id", otherApp, in.ApplicationID, 403},
		{"wrong_store", &Execution{}, "id = ?", ex.ID, "account_ref", digest([]string{ex.BrandID, "23"}), ex.AccountRef, 409},
		{"result_unknown", &Execution{}, "id = ?", ex.ID, "state", "OUTCOME_UNKNOWN", ex.State, 409},
		{"closure_missing", &Execution{}, "id = ?", ex.ID, "closure_state", "", ex.ClosureState, 409},
		{"error_changed", &Execution{}, "id = ?", ex.ID, "error_code", "LEASE_EXPIRED", ex.ErrorCode, 409},
		{"unverified_stop", &IdempotencyRecord{}, "key_hash = ?", closure.KeyHash, "request_hash", textHash("tampered"), closure.RequestHash, 409},
		{"receipt_corrupted", &ResourceEvent{}, "id = ?", last.ID, "content_hash", textHash("wrong event"), last.ContentHash, 409},
		{"binding_revoked", &serviceTaskBinding{}, "execution_id = ?", ex.ID, "revoked", true, false, 409},
	} {
		t.Run(tc.name, func(t *testing.T) {
			mrUpdate(t, c.a, tc.model, tc.where, tc.id, map[string]any{tc.column: tc.bad})
			defer mrUpdate(t, c.a, tc.model, tc.where, tc.id, map[string]any{tc.column: tc.old})
			c.send(t, "POST", c.path, "", c.token, body, tc.code)
		})
	}
	t.Run("same_employee_other_device", func(t *testing.T) {
		other := c.binding
		other.ID, other.ResourceID, other.Challenge = newID(), newID(), reviewProofDigest(portableTestProof(t))
		other.ExpiresAt = other.ApprovedAt.Add(30 * time.Minute)
		token := employeeDeviceBearerPrefix + other.ID + "." + portableTestProof(t)
		pin := textHash(token)
		other.CredentialHash = &pin
		consent := scheduledConsent(other)
		consent.Owner = chromeDeviceOwner
		var resource Resource
		if err := db.Take(&resource, "id = ?", c.binding.ResourceID).Error; err != nil {
			t.Fatal(err)
		}
		resource.ID = other.ResourceID
		for _, record := range []any{&other, &resource, &consent} {
			if err := db.Create(record).Error; err != nil {
				t.Fatal(err)
			}
		}
		path := "/automation/resources/" + other.ResourceID + "/review-starts"
		c.send(t, "POST", path, "", token, map[string]any{chromeCapability(c.brand, c.app): true, "code_challenge": reviewProofDigest(portableTestProof(t))}, 200)
		c.send(t, "POST", path, "", token, body, 403)
		second := chromeExportClient{c.p4RegisteredFixture, other, path, token}
		t.Run("same_store_next_claim", func(t *testing.T) { c.assertLaterChromeRelease(t, second, body) })
	})
	c.send(t, "POST", c.path, "", c.token, body, 200)
}

func (c chromeExportClient) assertLaterChromeRelease(t *testing.T, second chromeExportClient, original map[string]any) {
	t.Helper()
	read := func(want int) map[string]any {
		t.Helper()
		return c.send(t, "POST", c.path, "", c.token, original, want)
	}
	first := read(200)
	var in reviewStart
	var token, rid string
	var assignment map[string]any
	if second.app == "p4-coupon-review" {
		in, _, token, rid, assignment = second.claimCoupon(t)
	} else {
		in = second.create(t, "price_review", time.Time{})
		second.send(t, "POST", startPath, second.login, "", in, 200)
		token, rid, assignment = second.claim(t, in, portableTestProof(t))
	}
	read(409)
	second.checkAccount(t, in.ExecutionID)
	second.finishWithServiceReceipt(t, in.TaskID, in.ExecutionID, rid, token, assignment, func(receipt map[string]any, service string) {
		if in.ChromeCoupon {
			second.saveCouponResult(t, in, receipt, service)
		} else {
			second.saveExportResult(t, in, receipt)
		}
		read(409)
		second.checkAccount(t, in.ExecutionID)
	})
	second.checkAccount(t, "")
	if digest(first) != digest(read(200)) {
		t.Fatal("later receipt replaced original")
	}
	var ex Execution
	if err := c.a.DB.Take(&ex, "id = ?", in.ExecutionID).Error; err != nil {
		t.Fatal(err)
	}
	var saved IdempotencyRecord
	if err := c.a.DB.Take(&saved, "key_hash = ?", c.a.registeredClosureKey(ex, Resource{ID: rid, Generation: 1})).Error; err != nil {
		t.Fatal(err)
	}
	mrUpdate(t, c.a, &IdempotencyRecord{}, "key_hash = ?", saved.KeyHash, map[string]any{"request_hash": textHash("changed")})
	read(409)
	mrUpdate(t, c.a, &IdempotencyRecord{}, "key_hash = ?", saved.KeyHash, map[string]any{"request_hash": saved.RequestHash})
	var events []ResourceEvent
	if err := c.a.DB.Where("execution_id = ?", in.ExecutionID).Find(&events).Error; err != nil {
		t.Fatal(err)
	}
	for _, event := range events {
		if event.Receipt["closure_state"] != "RECEIVED" {
			continue
		}
		changed := copyMap(event.Receipt)
		changed["lease_current"] = true
		mrUpdate(t, c.a, &ResourceEvent{}, "id = ?", event.ID, map[string]any{"receipt": string(mustJSON(changed))})
		read(409)
		mrUpdate(t, c.a, &ResourceEvent{}, "id = ?", event.ID, map[string]any{"receipt": string(mustJSON(event.Receipt))})
	}
	mrUpdate(t, c.a, &AccountLock{}, "account_ref = ?", ex.AccountRef, map[string]any{"fence": ex.Fence + 1})
	read(409)
	mrUpdate(t, c.a, &AccountLock{}, "account_ref = ?", ex.AccountRef, map[string]any{"fence": ex.Fence})
	if digest(first) != digest(read(200)) {
		t.Fatal("read altered original")
	}
	second.checkAccount(t, "")
}
