//go:build baseplatform

package core

import (
	"errors"
	"net/http/httptest"
	"strings"
	"testing"

	"gorm.io/gorm"
)

func TestReviewFreezeWrites(t *testing.T) {
	f := newReleasedReviewFixture(t, anfToolkitBrand)
	db := f.a.DB
	const task = "freeze-test"
	id := f.queue(t, task)
	var b serviceTaskBinding
	recoveryOK(t, db.Take(&b, "execution_id = ?", id).Error)
	fields := map[string]string{"module_id": "P4", "brand_id": f.brand, "application_id": anfHcoToolkitApp, "task_id": task}
	check := func(tx *gorm.DB) error { return f.a.checkReviewUpload(tx, fields) }
	recoveryOK(t, coreTransaction(db, check))
	marker := IdempotencyRecord{KeyHash: reviewSourceKeyFor("core.review-freeze.v1", id), Owner: newID(), Response: "null", CreatedAt: now()}
	recoveryOK(t, db.Create(&marker).Error)
	assertFrozen := func(binding serviceTaskBinding, want bool) {
		t.Helper()
		got, err := reviewWriteFrozen(db, binding)
		if err != nil || got != want {
			t.Fatalf("freeze = %t, want %t, err = %v", got, want, err)
		}
	}
	assertFrozen(b, false)
	recoveryOK(t, db.Model(&marker).Update("owner", id).Error)
	assertFrozen(b, true)
	other := b
	other.BrandID = hcoToolkitBrand
	assertFrozen(other, false)
	other = b
	other.ExecutionID = ""
	assertFrozen(other, false)
	other.ExecutionID = newID()
	assertFrozen(other, false)
	recoveryOK(t, db.Model(&b).Update("expires_at", now()).Error)
	input := f.scope(task)
	delete(input, "task_id")
	f.send(t, "PUT", "/service-task-bindings/"+task, f.login, "", input, 409)
	path := f.workspacePath() + "/" + task
	body := f.workspaceRequest(task)
	f.send(t, "PUT", path, "", f.workspace, replaceWorkspaceRequest{ExpectedRevision: 1, Payload: body.Payload, Summary: body.Summary}, 409)
	if got := f.send(t, "GET", path, "", f.workspace, nil, 200); got["revision"] != float64(1) {
		t.Fatal("unexpected workspace change")
	}
	recoveryOK(t, db.Take(&b, "execution_id = ?", id).Error)
	if b.Revoked || b.ExpiresAt.After(now()) {
		t.Fatal("binding revoked or renewed")
	}
	assertConflict := func(err error) {
		t.Helper()
		var api *APIError
		if !errors.As(err, &api) || api.Code != "TASK_BINDING_CONFLICT" {
			t.Fatalf("expected frozen upload rejection, got %v", err)
		}
	}
	assertConflict(reserveUpload(t.Context(), db, newID(), check))
	upload := receivedUpload{fields: fields, filename: "late.zip"}
	_, err := f.a.commitUpload(httptest.NewRequest("POST", "/files", nil), Principal{Kind: "employee", EmployeeID: "user"}, stagedUpload{}, upload, nil, OperationReceipt{})
	assertConflict(err)
	fields["task_id"] = "another"
	recoveryOK(t, coreTransaction(db, check))
}

func TestReviewFreezeBetweenArchivePreflightAndReservation(t *testing.T) {
	f := newReleasedReviewFixture(t, anfToolkitBrand)
	const task = "archive-freeze"
	id := f.queue(t, task)
	token := f.send(t, "POST", "/service-credentials", "", f.workload, f.scope(task), 200)["access_token"].(string)
	assertReviewUploadFreeze(t, f.a, id, token, "fixture.zip")
}

func TestBapeFreezeBetweenArchivePreflightAndReservation(t *testing.T) {
	c, in, _ := expiredChromeBape(t)
	assertReviewUploadFreeze(t, c.a, in.ExecutionID, c.bapeService(t, in.TaskID), bapeResultFilename)
}

func assertReviewUploadFreeze(t *testing.T, a *App, id, token, filename string) {
	t.Helper()
	body := strings.NewReader("out")
	r := httptest.NewRequest("PUT", "/service-file-uploads/test", body)
	r.Header.Set("Authorization", "Bearer "+token)
	r.Header.Set("Content-Type", "application/octet-stream")
	r.Header.Set("Content-Disposition", "attachment; filename="+filename)
	r.Header.Set("X-File-Role", "result")
	r.Header.Set("X-File-SHA256", textHash("out"))
	r.Header.Set("X-File-Size", "3")
	claim, err := a.readSharedCredential(r)
	recoveryOK(t, err)
	access := a.serviceArchiveAccess(claim)
	authorize := access.authorize
	calls := 0
	access.authorize = func(db *gorm.DB) error {
		calls++
		err := authorize(db)
		if calls == 1 && err == nil {
			recoveryOK(t, a.DB.Create(&IdempotencyRecord{KeyHash: reviewSourceKeyFor(reviewFreezeWriteScope, id), Owner: id, Response: "null", CreatedAt: now()}).Error)
		}
		return err
	}
	w := httptest.NewRecorder()
	a.putArchive(w, r, access, newID())
	if w.Code != 403 || calls != 2 || body.Len() != 3 {
		t.Fatalf("expected denial before receiving the body, got %d, authorizations %d", w.Code, calls)
	}
	var n int64
	recoveryOK(t, a.DB.Model(&FileUploadIntent{}).Count(&n).Error)
	if n != 0 {
		t.Fatal("late upload reserved a slot")
	}
}

func TestReviewFreezeEmployeeUpload(t *testing.T) {
	a := reviewCollectionFixture(t)
	a.Config.OperationReceipts, a.Config.OperationReceiptUploads = true, true
	var app Application
	recoveryOK(t, a.DB.Take(&app, "id = ?", anfHcoToolkitApp).Error)
	app.Actions = append(app.Actions, "file.upload", "file.metadata.read")
	recoveryOK(t, a.DB.Save(&app).Error)
	service, task, execution := a.Config.SharedWorkload.ServiceID, "frozen", newID()
	scope := SharedTaskScope{ModuleID: "P4", BrandID: anfToolkitBrand, ApplicationID: anfHcoToolkitApp, TaskID: task}
	recoveryOK(t, a.DB.Create(&serviceTaskBinding{ID: bindingID(service, task), ServiceID: service, SharedTaskScope: scope, EmployeeID: "user", ExecutionID: execution}).Error)
	recoveryOK(t, a.DB.Create(&IdempotencyRecord{KeyHash: reviewSourceKeyFor(reviewFreezeWriteScope, execution), Owner: execution, Response: "null", CreatedAt: now()}).Error)
	send := func(brand string, want int) {
		t.Helper()
		var body strings.Builder
		for _, field := range [][2]string{{"brand_id", brand}, {"module_id", "P4"}, {"application_id", anfHcoToolkitApp}, {"task_id", task}} {
			body.WriteString(uploadFilePart(`Content-Disposition: form-data; name="`+field[0]+`"`) + field[1] + "\r\n")
		}
		body.WriteString(uploadFilePart(`Content-Disposition: form-data; name="file"; filename="late.zip"`) + "late" + uploadFileEnd())
		w := httptest.NewRecorder()
		a.ServeHTTP(w, receiptUploadRequest(strings.NewReader(body.String())))
		if w.Code != want {
			t.Fatalf("upload returned %d, want %d: %s", w.Code, want, w.Body)
		}
	}
	send(anfToolkitBrand, 409)
	assertUploadCounts(t, a, 0, 0, 0)
	send(hcoToolkitBrand, 201)
	assertUploadCounts(t, a, 1, 1, 0)
}
