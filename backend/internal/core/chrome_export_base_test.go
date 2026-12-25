//go:build baseplatform

package core

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"
	"time"

	"gorm.io/gorm"
)

func (c chromeExportClient) saveExportResult(t *testing.T, in reviewStart, proof map[string]any) {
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
	raw["_chrome_export_binding"] = chromeBinding{in.TaskID, c.binding.EmployeeID, in.ExecutionID, in.BrandID, in.ApplicationID, in.BindingID, in.Generation, mapString(proof, "resource_id"), 1, mapString(proof, "lease_id"), mapInt(proof, "fencing_token")}
	raw["_chrome_export_stop"] = proof["proof_sha256"]
	raw["execution_id"], summary["execution_id"] = in.ExecutionID, in.ExecutionID
	if proof["failure"] == "EXPORT_UNAVAILABLE" {
		raw["state"], raw["failure_reason"], raw["no_export_proof"] = "FAILED", "EXPORT_UNAVAILABLE", proof["proof_sha256"]
		summary["state"] = "FAILED"
	} else {
		raw["export_export_started"], raw["export_intent_sha256"] = true, textHash("confirmed export intent")
		raw["capture_sha256"], raw["export_capture_binding"] = textHash("zip"), textHash("original scoped capture")
		summary["capture_sha256"] = raw["capture_sha256"]
		summary["state"] = "COMPLETED"
		summary["collection"] = map[string]any{"state": "COMPLETE", "complete": true}
		result := summary["review_result"].(map[string]any)
		result["complete"], result["outcome"], result["result_sha256"], result["capture_sha256"] = true, "FAIL", proof["result_sha256"], raw["capture_sha256"]
		raw["review_result"] = result
		raw["result_receipt"] = map[string]any{"result_id": in.TaskID, "task_id": in.TaskID, "execution_id": in.ExecutionID, "result_sha256": proof["result_sha256"]}
		archive := summary["file_archive"].(map[string]any)
		archive["state"] = "VERIFIED"
		archive["output"] = map[string]any{"state": "VERIFIED", "files": []any{map[string]any{"file_id": proof["output_file_id"], "sha256": proof["output_sha256"]}}}
		payload["archive"].(map[string]any)["output"] = archive["output"]
	}
	c.send(t, "PUT", c.workspacePath()+"/"+in.TaskID, "", c.workspace, replaceWorkspaceRequest{ExpectedRevision: row.Revision, Payload: mustJSON(payload), Summary: mustJSON(summary)}, 200)
}

func TestChromeExportPriceLifecycle(t *testing.T) {
	c := newChromeClient(t, newP4RegisteredFixture(t, "export"), false)
	proof := portableTestProof(t)
	path := devicesPath + "?client=chrome&brand_id=" + c.brand + "&application_id=" + c.app
	devices := func() []any { return c.send(t, "GET", path, c.login, "", nil, 200)["items"].([]any) }
	if len(devices()) != 0 {
		t.Fatal("heartbeat alone exposed EXPORT readiness")
	}
	poll := map[string]any{"code_challenge": reviewProofDigest(proof), chromeExportScope: true}
	c.send(t, "POST", c.path, "", c.token, poll, 200)
	if list := devices(); len(list) != 1 || list[0].(map[string]any)["ready_brand_ids"].([]any)[0] != c.brand {
		t.Fatal("missing EXPORT grant")
	}
	poll["pickup_only"] = "chrome_coupon"
	c.send(t, "POST", c.path, "", c.token, poll, 409)
	if len(c.send(t, "GET", devicesPath, c.login, "", nil, 200)["items"].([]any)) != 0 {
		t.Fatal("Chrome leaked into Windows list")
	}
	in := c.create(t, "price_review", time.Time{})
	start := startPath + "/" + in.ExecutionID
	if c.send(t, "GET", start, c.login, "", nil, 200)[chromeExportScope] != true {
		t.Fatal("missing Chrome availability")
	}
	bad := in
	bad.ChromeExportPrice = false
	c.send(t, "POST", startPath, c.login, "", bad, 403)
	c.send(t, "POST", "/automation/my-review-session-grants", c.login, "", map[string]any{"brand_id": c.brand, "application_id": c.app, "task_id": in.TaskID, "code_challenge": reviewProofDigest(proof)}, 403)
	c.mutateDispatch(t, in, func(raw map[string]any) { delete(raw, "export_confirmed") }, 503)
	for range 2 {
		c.send(t, "POST", startPath, c.login, "", in, 200)
	}
	c.send(t, "GET", start+"?binding_id="+newID()+"&resource_generation=1", c.login, "", nil, 409)
	approval := c.send(t, "GET", start+"?binding_id="+in.BindingID+"&resource_generation=1", c.login, "", nil, 200)
	if approval[chromeExportScope] != true || approval["chrome_coupon"] != nil {
		t.Fatal("approval scope changed")
	}
	c.mutateDispatch(t, in, func(raw map[string]any) { raw["capture_sha256"] = textHash("unbound capture") }, 409)
	token, rid, assignment := c.claim(t, in, proof)
	c.checkAccount(t, in.ExecutionID)
	readPath := "/automation/my-review-executions/" + in.TaskID + "?brand_id=" + in.BrandID + "&application_id=" + in.ApplicationID
	read := func() map[string]any { return c.send(t, "GET", readPath, c.login, "", nil, 200) }
	adminRead := func() reviewCollectionItem {
		items, _, err := c.a.reviewCollectionRows(c.a.DB, Principal{Kind: "employee", EmployeeID: "admin", Subject: "admin"}, reviewCollectionQuery{brand: c.brand, app: c.app})
		if err != nil || len(items) != 1 {
			t.Fatal("failed management projection", err)
		}
		return items[0]
	}
	result := c.finishWithServiceReceipt(t, in.TaskID, in.ExecutionID, rid, token, assignment, func(receipt map[string]any, service string) {
		closure := "/service-review-closures/" + in.TaskID
		c.send(t, "POST", closure, "", service, receipt, 409)
		event := chromeExportEvent(assignment, "EXECUTION_COMPLETED", 4)
		event["result_ref"] = in.TaskID
		c.send(t, "POST", "/automation/executions/"+in.ExecutionID+"/events", "", token, event, 409)
		c.checkAccount(t, in.ExecutionID)
		c.saveExportResult(t, in, receipt)
		if item := adminRead(); item.ReviewResult != nil || item.Outcome != "UNKNOWN" {
			t.Fatal("early admin result")
		}
		if value := read(); value["result_ref"] != nil || value["closure_state"] != nil {
			t.Fatal("showing unclosed result")
		}
		for _, field := range []string{"result_sha256", "proof_sha256", "result_id"} {
			invalid := copyMap(receipt)
			invalid[field] = textHash("unrelated")
			c.send(t, "POST", closure, "", service, invalid, 409)
		}
		c.mutateDispatch(t, in, func(raw map[string]any) { delete(raw, "_chrome_export_binding") }, 409)
	})
	c.checkAccount(t, "")
	if item := adminRead(); item.ReviewResult == nil || item.Outcome != "FAIL" || item.State != "COMPLETED" {
		t.Fatal("admin result was lost")
	}
	value := read()
	if value["closure_state"] != "RECEIVED" || value["result_ref"] != in.TaskID || value["output_file_id"] != result["file_id"] || value["output_sha256"] != result["sha256"] || value["result_sha256"] != textHash("synthetic-business-result") {
		t.Fatal("missing employee receipt", value)
	}
	c.assertExportClosed(t, in, proof, "EXECUTION_COMPLETED")
}

func TestChromeExportOnlyNoExportProofCanReleaseFailure(t *testing.T) {
	c := newChromeClient(t, newP4RegisteredFixture(t, "export"), false)
	proof := portableTestProof(t)
	c.poll(t, proof, "")
	in := c.create(t, "price_review", time.Time{})
	c.send(t, "POST", startPath, c.login, "", in, 200)
	token, rid, assignment := c.claim(t, in, proof)
	path := "/automation/executions/" + in.ExecutionID + "/events"
	c.send(t, "POST", path, "", token, chromeExportEvent(assignment, "RUNNING", 1), 200)
	event := chromeExportEvent(assignment, "FAILED", 2)
	event["error_code"] = "EXPORT_UNAVAILABLE"
	c.send(t, "POST", path, "", token, event, 409)
	service := c.exportService(t, in.TaskID)
	closure := "/service-review-closures/" + in.TaskID
	receipt := map[string]any{"brand_id": c.brand, "application_id": c.app, "execution_id": in.ExecutionID, "resource_id": rid, "resource_generation": 1, "lease_id": assignment["lease_id"], "fencing_token": assignment["fencing_token"], "failure": "EXPORT_UNAVAILABLE", "proof_sha256": textHash("signed early stop")}
	c.send(t, "POST", closure, "", service, receipt, 409)
	c.checkAccount(t, in.ExecutionID)
	c.saveExportResult(t, in, receipt)
	c.mutateDispatch(t, in, func(raw map[string]any) {
		raw["export_export_started"], raw["export_intent_sha256"] = true, textHash("unresolved")
	}, 409)
	c.send(t, "POST", closure, "", service, receipt, 200)
	result := c.send(t, "POST", path, "", token, event, 200)
	if result["closure_state"] != "RECEIVED" || result["lease_current"] != false {
		t.Fatal("no-export did not close")
	}
	c.checkAccount(t, "")
	c.assertExportClosed(t, in, proof, "FAILED")
}

func (c chromeExportClient) exportService(t *testing.T, task string) string {
	scope := SharedTaskScope{ModuleID: "P4", BrandID: c.brand, ApplicationID: c.app, TaskID: task}
	return mapString(c.send(t, "POST", "/service-credentials", "", c.workload, scope, 200), "access_token")
}

func TestChromeExportLargeArchiveOnlyFromTaskWriter(t *testing.T) {
	c := newChromeClient(t, newP4RegisteredFixture(t, "export"), false)
	in := c.create(t, "price_review", time.Time{})
	service := c.exportService(t, in.TaskID)
	data := bytes.Repeat([]byte{'x'}, int(c.a.Config.MaxFileBytes)+1)
	hash := sha256.Sum256(data)
	headers := map[string]string{"Content-Type": "application/octet-stream", "Content-Disposition": "attachment; filename=" + exportResultFilename, "X-File-Role": "result", "X-File-Size": strconv.Itoa(len(data)), "X-File-SHA256": hex.EncodeToString(hash[:])}
	path := "/service-file-uploads/" + newID()
	for _, bad := range []map[string]string{{"X-File-Role": "original"}, {"Content-Disposition": "attachment; filename=other.zip"}} {
		h := map[string]string{}
		for k, v := range headers {
			h[k] = v
		}
		for k, v := range bad {
			h[k] = v
		}
		archiveTestRequest(t, c.a, "PUT", path, service, bytes.NewReader(data), h, 413)
	}
	r := httptest.NewRequest("PUT", "/api/core/v1"+path, nil)
	r.ContentLength = -1
	for key, value := range headers {
		r.Header.Set(key, value)
	}
	r.Header.Set("X-File-Size", strconv.Itoa(exportResultLimit+1))
	r.Header.Set("Authorization", "Bearer "+service)
	w := httptest.NewRecorder()
	c.a.ServeHTTP(w, r)
	if w.Code != 413 {
		t.Fatal(w.Code)
	}
	receipt := archiveTestRequest(t, c.a, "PUT", path, service, bytes.NewReader(data), headers, 201)
	ack := archiveTestRequest(t, c.a, "GET", path, service, nil, nil, 200)
	if receipt["file_id"] != ack["file_id"] || ack["sha256"] != headers["X-File-SHA256"] {
		t.Fatal("wrong service archive receipt")
	}
	c.checkExportFileAccess(t, mapString(ack, "file_id"), data, true)
	if err := c.a.DB.Transaction(func(tx *gorm.DB) error {
		var row FileRecord
		if err := tx.Take(&row, "id = ?", ack["file_id"]).Error; err != nil {
			return err
		}
		row.LineageID = newID()
		if _, err := c.a.readStored(tx, row); err == nil {
			t.Fatal("ordinary file received larger allowance")
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}

func TestChromeExportSmallArchivesAndWindowsHistory(t *testing.T) {
	for _, chrome := range []bool{true, false} {
		name := "Windows"
		if chrome {
			name = "Chrome"
		}
		t.Run(name, func(t *testing.T) {
			c := newChromeClient(t, newP4RegisteredFixture(t, "export"), false)
			task := newID()
			if chrome {
				task = c.create(t, "price_review", time.Time{}).TaskID
			} else {
				c.send(t, "POST", c.workspacePath(), "", c.workspace, c.source(task), 201)
				c.prepareOriginal(t, task)
			}
			service := c.exportService(t, task)
			original := archiveTestRequest(t, c.a, "GET", "/service-file-uploads/original-"+task, service, nil, nil, 200)
			t.Run("original", func(t *testing.T) {
				c.checkExportFileAccess(t, mapString(original, "file_id"), []byte(task), chrome)
			})
			for _, filename := range []string{exportResultFilename, "other.zip"} {
				t.Run(filename, func(t *testing.T) {
					data := []byte("synthetic small result")
					headers := map[string]string{"Content-Type": "application/octet-stream", "Content-Disposition": "attachment; filename=" + filename, "X-File-Role": "result", "X-File-Size": strconv.Itoa(len(data)), "X-File-SHA256": textHash(string(data))}
					result := archiveTestRequest(t, c.a, "PUT", "/service-file-uploads/"+newID(), service, bytes.NewReader(data), headers, 201)
					c.checkExportFileAccess(t, mapString(result, "file_id"), data, chrome)
				})
			}
		})
	}
}

func (c chromeExportClient) checkExportFileAccess(t *testing.T, fid string, data []byte, private bool) {
	t.Helper()
	admin := portableTestProof(t)
	if err := c.a.DB.Create(&LoginSession{SessionHash: textHash(admin), CSRFHash: textHash("synthetic-csrf"), EmployeeID: "admin", Active: true, ExpiresAt: now().Add(time.Hour)}).Error; err != nil {
		t.Fatal(err)
	}
	do := func(method, path, login, contentType string, body []byte, want int) *httptest.ResponseRecorder {
		t.Helper()
		r := httptest.NewRequest(method, "/api/core/v1"+path, bytes.NewReader(body))
		r.AddCookie(&http.Cookie{Name: sessionCookie, Value: login})
		r.AddCookie(&http.Cookie{Name: csrfCookie, Value: "synthetic-csrf"})
		r.Header.Set("Origin", c.a.Config.PublicOrigin)
		r.Header.Set("Content-Type", contentType)
		r.Header.Set("X-CSRF-Token", "synthetic-csrf")
		r.Header.Set("Idempotency-Key", newID())
		response := httptest.NewRecorder()
		c.a.ServeHTTP(response, r)
		if response.Code != want {
			t.Errorf("%s %s got %d want %d", method, path, response.Code, want)
		}
		return response
	}
	request := mustJSON(map[string]any{"brand_id": c.brand, "operation": "DOWNLOAD", "reason": "synthetic owner review"})
	url := "/files/" + fid + "/access-authorizations"
	otherStatus, revisionStatus := 201, 201
	if private {
		otherStatus, revisionStatus = 404, 404
	}
	do("POST", url, admin, "application/json", request, otherStatus)
	authorized := do("POST", url, c.login, "application/json", request, 201)
	var grant map[string]any
	if json.Unmarshal(authorized.Body.Bytes(), &grant) != nil {
		t.Fatal("owner authorization")
	}
	contentPath := "/files/" + fid + "/content?brand_id=" + c.brand + "&authorization_id=" + mapString(grant, "authorization_id")
	if content := do("GET", contentPath, c.login, "", nil, 200); !bytes.Equal(content.Body.Bytes(), data) {
		t.Fatal("file bytes changed", content.Code)
	}
	// Exercise the ordinary multipart endpoint against the same database.
	// The service fixture has a private NAS and disables ordinary uploads.
	cfg := c.a.Config
	defer func() { c.a.Config = cfg }()
	c.a.Config.SharedNASRoot, c.a.Config.EnableLocal = "", true
	var b bytes.Buffer
	form := multipart.NewWriter(&b)
	for k, v := range map[string]string{"brand_id": c.brand, "module_id": "P4", "application_id": c.app, "previous_file_id": fid} {
		if err := form.WriteField(k, v); err != nil {
			t.Fatal(err)
		}
	}
	part, err := form.CreateFormFile("file", "ordinary.xlsx")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = part.Write([]byte("ordinary upload")); err != nil {
		t.Fatal(err)
	}
	if err = form.Close(); err != nil {
		t.Fatal(err)
	}
	do("POST", "/files", admin, form.FormDataContentType(), b.Bytes(), revisionStatus)
	if private {
		do("POST", "/files", c.login, form.FormDataContentType(), b.Bytes(), 404)
		var count int64
		if err := c.a.DB.Model(&FileRecord{}).Where("previous_file_id = ?", fid).Count(&count).Error; err != nil || count != 0 {
			t.Errorf("private file inherited by %d ordinary uploads: %v", count, err)
		}
	}
}

func TestChromeExportPickupIsExclusive(t *testing.T) {
	c := newChromeClient(t, newP4RegisteredFixture(t, "export"), true)
	proof := reviewProofDigest(portableTestProof(t))
	poll := map[string]any{"code_challenge": proof, chromeExportScope: true}
	for _, bad := range []any{"chrome_coupon", "", "pilot_auto", true, nil} {
		poll["pickup_only"] = bad
		c.send(t, "POST", c.path, "", c.token, poll, 409)
	}
	poll["pickup_only"] = chromeExportScope
	for _, bad := range []any{false, "true", nil} {
		poll["chrome_coupon"] = bad
		c.send(t, "POST", c.path, "", c.token, poll, 409)
	}
	poll["chrome_coupon"] = true
	poll["pickup_only"] = "chrome_coupon"
	checkIdle := func() {
		t.Helper()
		if got := c.send(t, "POST", c.path, "", c.token, poll, 200); len(got) != 1 || got["available"] != false {
			t.Fatal("companion poll returned a task or capability", got)
		}
	}
	checkIdle()
	if checkChromePresence(c.a.DB, c.binding.ResourceID, chromeExportScope) == nil {
		t.Fatal("companion poll created EXPORT presence")
	}
	for _, field := range []string{"code_challenge", chromeExportScope, "chrome_coupon"} {
		bad := copyMap(poll)
		delete(bad, field)
		c.send(t, "POST", c.path, "", c.token, bad, 409)
	}
	bad := copyMap(poll)
	bad["enabled"] = false
	c.send(t, "POST", c.path, "", c.token, bad, 409)
	poll["pickup_only"] = chromeExportScope
	c.send(t, "POST", c.path, "", c.token, map[string]any{"code_challenge": proof, "chrome_coupon": true}, 409)
	c.send(t, "POST", c.path, "", c.token, poll, 200)
	delete(poll, "pickup_only")
	c.send(t, "POST", c.path, "", c.token, poll, 200)
	in := c.create(t, "price_review", time.Time{})
	c.send(t, "POST", startPath, c.login, "", in, 200)
	if got := c.send(t, "POST", c.path, "", c.token, poll, 200); got["execution_id"] != in.ExecutionID || got[chromeExportScope] != true {
		t.Fatal("EXPORT offer lost", got)
	}
	presence := func() IdempotencyRecord {
		t.Helper()
		var r IdempotencyRecord
		if err := c.a.DB.Take(&r, "key_hash = ?", presenceKey(c.binding.ResourceID)).Error; err != nil {
			t.Fatal(err)
		}
		return r
	}
	poll["pickup_only"] = "chrome_coupon"
	before := presence()
	checkIdle()
	if digest(before) != digest(presence()) {
		t.Fatal("companion poll changed presence")
	}
	poll["pickup_only"] = chromeExportScope
	if got := c.send(t, "POST", c.path, "", c.token, poll, 200); got["execution_id"] != in.ExecutionID || got["chrome_coupon"] != nil {
		t.Fatal("lost original assignment", got)
	}
	mrUpdate(t, c.a, &Execution{}, "id = ?", in.ExecutionID, map[string]any{"state": "CANCELLED"})
	if got := c.send(t, "POST", c.path, "", c.token, poll, 410); got["unclaimed"] != true || got["execution_id"] != in.ExecutionID {
		t.Fatal("missing terminal receipt", got)
	}
	c.send(t, "POST", c.path, "", c.token, map[string]any{"enabled": false}, 200)
	if checkChromePresence(c.a.DB, c.binding.ResourceID, chromeExportScope) == nil {
		t.Fatal("still ready after stop")
	}
}

func TestChromeExportScheduleRequiresConsentAndCurrentDevice(t *testing.T) {
	for _, mode := range []string{"without-consent", "logout", "revoke"} {
		t.Run(mode, func(t *testing.T) {
			c := newChromeClient(t, newP4RegisteredFixture(t, "export"), mode != "without-consent")
			proof := portableTestProof(t)
			c.poll(t, proof, "")
			in := c.create(t, "price_review", now().Add(5*time.Minute).Truncate(time.Second))
			if mode == "without-consent" {
				c.send(t, "POST", startPath, c.login, "", in, 409)
				var n int64
				if err := c.a.DB.Model(&reviewSessionGrant{}).Where("execution_id = ?", in.ExecutionID).Count(&n).Error; err != nil || n != 0 {
					t.Fatal("unapproved scheduled grant", n, err)
				}
				return
			}
			c.send(t, "POST", startPath, c.login, "", in, 200)
			var g reviewSessionGrant
			if err := c.a.DB.Take(&g, "execution_id = ?", in.ExecutionID).Error; err != nil {
				t.Fatal(err)
			}
			if err := checkReviewSessionLogin(c.a.DB, g); err != nil {
				t.Fatal(err)
			}
			if mode == "logout" {
				c.send(t, "POST", "/auth/logout", c.login, "", map[string]any{}, 200)
			} else {
				c.send(t, "POST", "/automation/resources/"+c.binding.ResourceID+"/device-revocation", "", c.token, map[string]any{"resource_generation": c.binding.Generation}, 200)
			}
			c.send(t, "POST", c.path, "", c.token, map[string]any{"code_challenge": reviewProofDigest(proof), chromeExportScope: true}, 401)
			if err := checkReviewSessionLogin(c.a.DB, g); err == nil {
				t.Fatal("scheduled grant survived", mode)
			}
		})
	}
}

func TestChromeExportRecoveryRequiresOriginalAssignment(t *testing.T) {
	c := newChromeClient(t, newP4RegisteredFixture(t, "export"), false)
	c.poll(t, portableTestProof(t), "")
	in := c.create(t, "price_review", time.Time{})
	c.send(t, "POST", startPath, c.login, "", in, 200)
	path := "/automation/review-recovery/" + in.ExecutionID + "?brand_id=" + in.BrandID
	before := c.send(t, "GET", path, c.login, "", nil, 200)
	if before["device_status"] != "READY" || before["can_cancel"] != true {
		t.Fatal("assigned browser not ready for the original task")
	}
	record := c.a.DB.Model(&IdempotencyRecord{}).Where("key_hash = ?", reviewSourceKeyFor(reviewStartScope, in.ExecutionID)).Update("request_hash", textHash("different assignment"))
	if record.Error != nil || record.RowsAffected != 1 {
		t.Fatal("missing assignment", record.Error)
	}
	c.send(t, "GET", path, c.login, "", nil, 403)
}
