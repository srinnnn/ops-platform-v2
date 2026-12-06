package core

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const testReceiptUploadBoundary = "receipt-upload-test-boundary"

func receiptUploadTestApp(t *testing.T) (*App, string) {
	t.Helper()
	app, brand := fileTestApp(t)
	app.Config.OperationReceipts = true
	app.Config.OperationReceiptUploads = true
	return app, brand
}

func receiptUploadMetadata(brand string) string {
	return receiptUploadMetadataFor(brand, "daily")
}

func receiptUploadMetadataFor(brand, application string) string {
	var header strings.Builder
	for _, entry := range [][2]string{{"brand_id", brand}, {"module_id", "P1"}, {"application_id", application}} {
		header.WriteString("--" + testReceiptUploadBoundary + "\r\nContent-Disposition: form-data; name=\"" +
			entry[0] + "\"\r\n\r\n" + entry[1] + "\r\n")
	}
	return header.String()
}

func receiptUploadRequest(body io.Reader) *http.Request {
	req := httptest.NewRequest("POST", "/api/core/v1/files", body)
	req.Header.Set("Content-Type", "multipart/form-data; boundary="+testReceiptUploadBoundary)
	req.Header.Set("Operation-Id", receiptTestOperation)
	req.Header.Set("Idempotency-Key", receiptTestKey)
	req.Header.Set("X-Synthetic-Identity", "admin")
	return req
}

func uploadFilePart(disposition string) string {
	return "--" + testReceiptUploadBoundary + "\r\n" + disposition + "\r\n\r\n"
}

func uploadFileEnd() string { return "\r\n--" + testReceiptUploadBoundary + "--\r\n" }

type receiptFileBodyProbe struct{ read bool }

func (probe *receiptFileBodyProbe) Read(dst []byte) (int, error) {
	probe.read = true
	return strings.NewReader("file bytes must not be read").Read(dst)
}

func TestReceiptUploadRejectsMultipartHeadersBeforeAnyEffects(t *testing.T) {
	app, brand := receiptUploadTestApp(t)
	const disposition = "Content-Disposition: form-data; name=\"file\"; filename="
	for _, test := range []struct {
		name, fileHeader, code string
	}{
		{"duplicate different", disposition + "\"safe.txt\"\r\n" + disposition + "\"other.txt\"", "VALIDATION_ERROR"},
		{"duplicate same", disposition + "\"safe.txt\"\r\ncontent-disposition: form-data; filename=\"safe.txt\"; name=\"file\"", "VALIDATION_ERROR"},
		{"duplicate parameter", disposition + "\"safe.txt\"; FILENAME=\"safe.txt\"", "INVALID_FILE_NAME"},
		{"extension", disposition + "\"safe.txt\"; filename*=UTF-8''other.txt", "INVALID_FILE_NAME"},
		{"continuation", disposition + "\"safe.txt\"; Filename*0*=UTF-8''other.txt", "INVALID_FILE_NAME"},
		{"missing header", "Content-Type: application/octet-stream", "VALIDATION_ERROR"},
		{"missing filename", "Content-Disposition: form-data; name=\"file\"", "VALIDATION_ERROR"},
		{"broken percent", disposition + "\"broken%.txt\"", "INVALID_FILE_NAME"},
		{"path separator", disposition + "\"bad%2Fname.txt\"", "INVALID_FILE_NAME"},
		{"decoded invalid Unicode", disposition + "\"%C3%28\"", "INVALID_FILE_NAME"},
		{"raw invalid Unicode", disposition + "\"\xC3(\"", "INVALID_FILE_NAME"},
	} {
		t.Run(test.name, func(t *testing.T) {
			probe := &receiptFileBodyProbe{}
			prefix := receiptUploadMetadata(brand) + uploadFilePart(test.fileHeader)
			req := receiptUploadRequest(io.MultiReader(strings.NewReader(prefix), probe))
			res := httptest.NewRecorder()
			app.ServeHTTP(res, req)
			if res.Code != 422 || !strings.Contains(res.Body.String(), test.code) || probe.read {
				t.Fatalf("status %d, read=%v, response=%s", res.Code, probe.read, res.Body)
			}
		})
	}
	if info, err := os.Lstat(filepath.Join(app.Config.StorageRoot, uploadJournal)); !os.IsNotExist(err) {
		t.Fatalf("unexpected upload journal: %v %v", info, err)
	}
	assertUploadCounts(t, app, 0, 0, 0)
}

func assertUploadCounts(t *testing.T, app *App, receipts, files, intents int64) {
	t.Helper()
	for _, item := range []struct {
		model any
		count int64
	}{
		{&OperationReceipt{}, receipts}, {&OperationReplayKey{}, receipts},
		{&FileRecord{}, files}, {&FileUploadIntent{}, intents},
	} {
		var count int64
		if err := app.DB.Model(item.model).Count(&count).Error; err != nil || count != item.count {
			t.Fatalf("%T count %d want %d: %v", item.model, count, item.count, err)
		}
	}
	if len(app.uploadSlots) != 0 {
		t.Fatal("request retained process-local upload slot")
	}
}

func TestReceiptUploadUsesSharedRootWithLocalAdapterDisabled(t *testing.T) {
	app, brand := receiptUploadTestApp(t)
	app.Config.EnableLocal = false
	app.Config.SharedNASRoot = t.TempDir()
	data := receiptUploadMetadata(brand) + uploadFilePart(`Content-Disposition: form-data; name="file"; filename="shared.txt"`) + "shared bytes" + uploadFileEnd()
	send := func() *httptest.ResponseRecorder {
		response := httptest.NewRecorder()
		app.ServeHTTP(response, receiptUploadRequest(strings.NewReader(data)))
		return response
	}
	first := send()
	if first.Code != 201 {
		t.Fatalf("shared upload returned %d: %s", first.Code, first.Body)
	}
	var file FileRecord
	if err := app.DB.First(&file).Error; err != nil {
		t.Fatal(err)
	}
	content, err := os.ReadFile(filepath.Join(app.Config.SharedNASRoot, file.StorageKey))
	if err != nil || string(content) != "shared bytes" {
		t.Fatalf("file missing from the shared root: %v", err)
	}
	if _, err := os.Stat(filepath.Join(app.Config.StorageRoot, file.StorageKey)); !os.IsNotExist(err) {
		t.Fatalf("unexpected file in local storage: %v", err)
	}
	if replay := send(); replay.Code != 200 || !strings.Contains(replay.Body.String(), receiptCommitted) {
		t.Fatalf("shared replay returned %d: %s", replay.Code, replay.Body)
	}
	assertUploadCounts(t, app, 1, 1, 0)
}

func TestReceiptSharedUploadRejectsUnavailableStorageWithoutReservingOperation(t *testing.T) {
	for _, name := range []string{"missing directory", "unprotected route", "production requires real NAS"} {
		t.Run(name, func(t *testing.T) {
			app, brand := receiptUploadTestApp(t)
			app.Config.EnableLocal = false
			app.Config.SharedNASRoot = t.TempDir()
			switch name {
			case "missing directory":
				app.Config.SharedNASRoot = filepath.Join(app.Config.SharedNASRoot, "missing")
			case "unprotected route":
				app.Config.OperationReceiptUploads = false
			case "production requires real NAS":
				app.Config.Mode = "production"
				app.Config.PublicOrigin = "https://portal.fixture.invalid"
				app.Identity = &SessionIdentity{}
				session := LoginSession{EmployeeID: "admin", SessionHash: textHash("upload-session"), CSRFHash: textHash("upload-csrf"),
					Active: true, ExpiresAt: now().Add(time.Hour)}
				if err := app.DB.Create(&session).Error; err != nil {
					t.Fatal(err)
				}
			}
			probe := &receiptFileBodyProbe{}
			header := uploadFilePart(`Content-Disposition: form-data; name="file"; filename="shared.txt"`)
			response := httptest.NewRecorder()
			request := receiptUploadRequest(io.MultiReader(strings.NewReader(receiptUploadMetadata(brand)+header), probe))
			if app.Config.Mode == "production" {
				request.Header.Set("Origin", app.Config.PublicOrigin)
				request.Header.Set("X-CSRF-Token", "upload-csrf")
				request.AddCookie(&http.Cookie{Name: sessionCookie, Value: "upload-session"})
				request.AddCookie(&http.Cookie{Name: csrfCookie, Value: "upload-csrf"})
			}
			app.ServeHTTP(response, request)
			if response.Code != 503 || !strings.Contains(response.Body.String(), "FILE_ADAPTER_UNAVAILABLE") || probe.read {
				t.Fatalf("unavailable shared upload returned %d, read file=%v: %s", response.Code, probe.read, response.Body)
			}
			assertUploadCounts(t, app, 0, 0, 0)
		})
	}
}

func TestReceiptSharedUploadSlotExhaustionLeavesEmployeeGateFree(t *testing.T) {
	app, brand := receiptUploadTestApp(t)
	app.Config.EnableLocal = false
	app.Config.SharedNASRoot = t.TempDir()
	for len(app.uploadSlots) < cap(app.uploadSlots) {
		app.uploadSlots <- struct{}{}
	}
	probe := &receiptFileBodyProbe{}
	header := uploadFilePart(`Content-Disposition: form-data; name="file"; filename="shared.txt"`)
	response := httptest.NewRecorder()
	app.ServeHTTP(response, receiptUploadRequest(io.MultiReader(strings.NewReader(receiptUploadMetadata(brand)+header), probe)))
	if response.Code != 503 || !strings.Contains(response.Body.String(), "UPLOAD_CAPACITY_UNAVAILABLE") || probe.read {
		t.Fatalf("full upload pool returned %d, read file=%v: %s", response.Code, probe.read, response.Body)
	}
	for len(app.uploadSlots) > 0 {
		<-app.uploadSlots
	}
	assertUploadCounts(t, app, 0, 0, 0)
	var gates int64
	if err := app.DB.Model(&OperationEmployeeGate{}).Count(&gates).Error; err != nil || gates != 0 {
		t.Fatalf("capacity refusal retained %d gates: %v", gates, err)
	}
}

func TestReceiptUploadCommitsOnceAndPreservesFilename(t *testing.T) {
	app, brand := receiptUploadTestApp(t)
	send := func(name, data string) *httptest.ResponseRecorder {
		t.Helper()
		body := receiptUploadMetadata(brand) +
			uploadFilePart("Content-Disposition: form-data; name=\"file\"; filename=\""+name+"\"") +
			data + uploadFileEnd()
		res := httptest.NewRecorder()
		app.ServeHTTP(res, receiptUploadRequest(strings.NewReader(body)))
		return res
	}
	first := send("核验+%25%252F😀.txt", "\x00\xffcontent")
	if first.Code != 201 || first.Header().Get("Operation-Id") != strings.ToLower(receiptTestOperation) {
		t.Fatalf("first upload %d: %s", first.Code, first.Body)
	}
	var metadata map[string]any
	if err := json.Unmarshal(first.Body.Bytes(), &metadata); err != nil || metadata["original_name"] != "核验+%%2F😀.txt" {
		t.Fatalf("filename was not decoded exactly once: %s, %v", first.Body, err)
	}
	same := send("%E6%A0%B8%E9%AA%8C+%25%252F%F0%9F%98%80.txt", "\x00\xffcontent")
	if same.Code != 200 || !strings.Contains(same.Body.String(), receiptCommitted) {
		t.Fatalf("equivalent filename replay %d: %s", same.Code, same.Body)
	}
	changed := send("核验+%25%252F😀.txt", "changed")
	if changed.Code != 409 || !strings.Contains(changed.Body.String(), "OPERATION_ID_CONFLICT") {
		t.Fatalf("different content replay %d: %s", changed.Code, changed.Body)
	}
	var row OperationReceipt
	if err := app.DB.First(&row).Error; err != nil || row.State != receiptCommitted || row.ResultID == nil || *row.ResultID != metadata["file_id"] {
		t.Fatalf("unexpected committed receipt: %+v, %v", row, err)
	}
	assertUploadCounts(t, app, 1, 1, 0)
}

func TestReceiptUploadRejectsInvalidMetadataAndTrailingPart(t *testing.T) {
	app, brand := receiptUploadTestApp(t)
	const fileHeader = "Content-Disposition: form-data; name=\"file\"; filename=\"test.txt\""
	metadata := receiptUploadMetadata(brand)
	invalidTask := "--" + testReceiptUploadBoundary + "\r\nContent-Disposition: form-data; name=\"task_id\"\r\n\r\n\xC3(\r\n"
	probe := &receiptFileBodyProbe{}
	res := httptest.NewRecorder()
	app.ServeHTTP(res, receiptUploadRequest(io.MultiReader(strings.NewReader(metadata+invalidTask+uploadFilePart(fileHeader)), probe)))
	if res.Code != 422 || probe.read {
		t.Fatalf("invalid task metadata %d, read=%v: %s", res.Code, probe.read, res.Body)
	}
	assertUploadCounts(t, app, 0, 0, 0)
	trailer := "\r\n--" + testReceiptUploadBoundary + "\r\nContent-Disposition: form-data; name=\"task_id\"\r\n\r\nlate"
	res = httptest.NewRecorder()
	app.ServeHTTP(res, receiptUploadRequest(strings.NewReader(metadata+uploadFilePart(fileHeader)+"data"+trailer+uploadFileEnd())))
	if res.Code != 422 || !strings.Contains(res.Body.String(), "VALIDATION_ERROR") {
		t.Fatalf("trailing form field %d: %s", res.Code, res.Body)
	}
	assertUploadCounts(t, app, 1, 0, 0)
	var row OperationReceipt
	if err := app.DB.First(&row).Error; err != nil || row.State != receiptNotApplied {
		t.Fatalf("staged rejection not settled safely: %+v, %v", row, err)
	}
}

func TestReceiptUploadKeepsBindingOnKnownBusinessRollback(t *testing.T) {
	app, brand := receiptUploadTestApp(t)
	if err := app.DB.Exec("CREATE TRIGGER deny_receipt_file BEFORE INSERT ON file_records BEGIN SELECT RAISE(ABORT, 'synthetic rollback'); END").Error; err != nil {
		t.Fatal(err)
	}
	send := func(content string) *httptest.ResponseRecorder {
		header := uploadFilePart("Content-Disposition: form-data; name=\"file\"; filename=\"test.txt\"")
		body := receiptUploadMetadata(brand) + header + content + uploadFileEnd()
		res := httptest.NewRecorder()
		app.ServeHTTP(res, receiptUploadRequest(strings.NewReader(body)))
		return res
	}
	failed := send("original")
	if failed.Code != 503 {
		t.Fatalf("injected rollback returned %d: %s", failed.Code, failed.Body)
	}
	assertUploadCounts(t, app, 1, 0, 0)
	var replay OperationReplayKey
	if err := app.DB.First(&replay).Error; err != nil || replay.RequestHash == nil || len(*replay.RequestHash) != 64 {
		t.Fatalf("completed stream binding lost on business rollback: %+v, %v", replay, err)
	}
	if err := app.DB.Exec("DROP TRIGGER deny_receipt_file").Error; err != nil {
		t.Fatal(err)
	}
	changed := send("changed")
	if changed.Code != 409 || !strings.Contains(changed.Body.String(), "OPERATION_ID_CONFLICT") {
		t.Fatalf("different bytes reused rolled-back key: %d %s", changed.Code, changed.Body)
	}
	same := send("original")
	if same.Code != 200 || !strings.Contains(same.Body.String(), receiptNotApplied) {
		t.Fatalf("original binding did not recover known rollback: %d %s", same.Code, same.Body)
	}
	assertUploadCounts(t, app, 1, 0, 0)
}

// Exercise replay and recovery through separate Apps and database pools.
func checkUnboundReceiptReplay(t *testing.T, first, second *App, brand, application string) {
	t.Helper()
	const uploadID = "550e8400-e29b-41d4-a716-446655440091"
	const uploadKey = "550e8400-e29b-41d4-a716-446655449091" // gitleaks:allow -- Synthetic idempotency UUID; public request identifier, not an authentication secret.
	const managementID = "550e8400-e29b-41d4-a716-446655440092"
	const managementKey = "550e8400-e29b-41d4-a716-446655449092" // gitleaks:allow -- Synthetic idempotency UUID; public request identifier, not an authentication secret.
	const freshID = "550e8400-e29b-41d4-a716-446655440093"
	const freshKey = "550e8400-e29b-41d4-a716-446655449093" // gitleaks:allow -- Synthetic idempotency UUID; public request identifier, not an authentication secret.
	const reuseID = "550e8400-e29b-41d4-a716-446655440094"
	header := uploadFilePart("Content-Disposition: form-data; name=\"file\"; filename=\"test.txt\"")
	prefix := receiptUploadMetadataFor(brand, application) + header
	request := func(operationID, key string, body io.Reader) *http.Request {
		req := receiptUploadRequest(body)
		req.Header.Set("Operation-Id", operationID)
		req.Header.Set("Idempotency-Key", key)
		return req
	}
	countUploads := func() [4]int64 {
		t.Helper()
		var counts [4]int64
		for i, model := range []any{&OperationReceipt{}, &OperationReplayKey{}, &FileRecord{}, &FileUploadIntent{}} {
			if err := second.DB.Model(model).Count(&counts[i]).Error; err != nil {
				t.Fatal(err)
			}
		}
		return counts
	}
	trailer := "\r\n--" + testReceiptUploadBoundary + "\r\nContent-Disposition: form-data; name=\"task_id\"\r\n\r\nlate"
	before := countUploads()
	failed := httptest.NewRecorder()
	first.ServeHTTP(failed, request(uploadID, uploadKey, strings.NewReader(prefix+"data"+trailer+uploadFileEnd())))
	requireReceiptHTTP(t, failed, 422, "VALIDATION_ERROR")
	original := countUploads()
	if want := [4]int64{before[0] + 1, before[1] + 1, before[2], before[3]}; original != want {
		t.Fatalf("failed upload left unexpected records: got %v want %v", original, want)
	}

	readBack := func() string {
		t.Helper()
		var row OperationReceipt
		if err := second.DB.First(&row, "operation_id = ?", uploadID).Error; err != nil || row.State != receiptNotApplied {
			t.Fatalf("expected settled upload, got %q: %v", row.State, err)
		}
		var key OperationReplayKey
		if err := second.DB.First(&key, "operation_id_hash = ?", row.OperationIDHash).Error; err != nil || key.RequestHash != nil {
			t.Fatalf("incomplete upload unexpectedly has a digest: %v", err)
		}
		return key.IdempotencyKeyHash
	}
	oldKeyHash := readBack()
	probe := &receiptFileBodyProbe{}
	replayed := httptest.NewRecorder()
	second.ServeHTTP(replayed, request(uploadID, uploadKey, io.MultiReader(strings.NewReader(prefix), probe)))
	requireReceiptHTTP(t, replayed, 409, "IDEMPOTENCY_CONFLICT")
	if probe.read || strings.Contains(replayed.Body.String(), `"outcome":"UNKNOWN"`) || countUploads() != original || len(second.uploadSlots) != 0 {
		t.Fatal("terminal replay consumed file bytes, changed durable counts or returned UNKNOWN")
	}
	sendUpload := func(app *App, operationID, key string) *httptest.ResponseRecorder {
		response := httptest.NewRecorder()
		app.ServeHTTP(response, request(operationID, key, strings.NewReader(prefix+"data"+uploadFileEnd())))
		return response
	}
	requireReceiptHTTP(t, sendUpload(second, freshID, freshKey), 201, "file_id")
	requireReceiptHTTP(t, sendUpload(first, freshID, freshKey), 200, receiptCommitted)
	requireReceiptHTTP(t, sendUpload(first, reuseID, uploadKey), 409, "IDEMPOTENCY_CONFLICT")
	want := [4]int64{original[0] + 1, original[1] + 1, original[2] + 1, original[3]}
	if got := countUploads(); got != want || readBack() != oldKeyHash || oldKeyHash == "" {
		t.Fatalf("fresh upload or replay changed permanent key or produced extra records: got %v want %v", got, want)
	}
	freshAck := "/api/core/v1/operations/" + freshID + "/acknowledgement"
	requireReceiptHTTP(t, receiptHTTP(first, http.MethodPut, freshAck, "admin", "", "", `{"mode":"OBJECT_VERIFIED"}`), 200, "ACKNOWLEDGED")

	const path = "/api/core/v1/employees"
	const body = `{"name":"Synthetic missing digest replay"}`
	requireReceiptHTTP(t, receiptHTTP(first, http.MethodPost, path, "admin", managementID, managementKey, body), 201, "employee_id")
	hash := receiptOperationHash(managementID)
	var managementKeyRow OperationReplayKey
	if err := first.DB.First(&managementKeyRow, "operation_id_hash = ?", hash).Error; err != nil || managementKeyRow.RequestHash == nil {
		t.Fatalf("management request has no original digest: %v", err)
	}
	if err := first.DB.Model(&OperationReplayKey{}).Where("operation_id_hash = ?", hash).Update("request_hash", nil).Error; err != nil {
		t.Fatal(err)
	}
	previousCallback := second.OnMaintenanceFailure
	defer func() { second.OnMaintenanceFailure = previousCallback }()
	var alarms []MaintenanceFailure
	second.OnMaintenanceFailure = func(failure MaintenanceFailure) { alarms = append(alarms, failure) }
	requireReceiptHTTP(t, receiptHTTP(second, http.MethodPost, path, "admin", managementID, managementKey, body), 503, "DEPENDENCY_UNAVAILABLE")
	requireReceiptHTTP(t, receiptHTTP(second, http.MethodPost, path, "admin", managementID, managementKey, `{"name":"Changed request"}`), 503, "DEPENDENCY_UNAVAILABLE")
	requireMissingDigestAlarms(t, alarms, 2)
	var count int64
	if err := second.DB.Model(&Employee{}).Where("name IN ?", []string{"Synthetic missing digest replay", "Changed request"}).Count(&count).Error; err != nil || count != 1 {
		t.Fatalf("invalid management replay executed: %d %v", count, err)
	}
	if err := first.DB.Model(&managementKeyRow).Update("request_hash", *managementKeyRow.RequestHash).Error; err != nil {
		t.Fatal(err)
	}
	ack := "/api/core/v1/operations/" + managementID + "/acknowledgement"
	requireReceiptHTTP(t, receiptHTTP(second, http.MethodPut, ack, "admin", "", "", `{"mode":"OBJECT_VERIFIED"}`), 200, "ACKNOWLEDGED")
}

func requireMissingDigestAlarms(t *testing.T, alarms []MaintenanceFailure, count int) {
	t.Helper()
	if len(alarms) != count {
		t.Fatalf("got %d maintenance alarms, want %d", len(alarms), count)
	}
	for _, alarm := range alarms {
		if alarm.Operation != "receipt.replay" || alarm.StorageKey != "" || alarm.Failures != 1 || alarm.Recovered != 0 ||
			alarm.ErrorCode() != "RECEIPT_DIGEST_MISSING" || alarm.Cause.Error() != "RECEIPT_DIGEST_MISSING" {
			t.Fatalf("unexpected missing digest alarm: %+v", alarm)
		}
	}
}

func TestReceiptUploadUnboundTerminalReplay(t *testing.T) {
	legacy, brand := receiptUploadTestApp(t)
	app, err := NewApp(legacy.Config, legacy.DB, legacy.Vault, legacy.Identity)
	if err != nil {
		t.Fatal(err)
	}
	checkUnboundReceiptReplay(t, app, app, brand, "daily")
}

func TestReceiptUploadUnboundReplayPreservesState(t *testing.T) {
	for _, test := range []struct {
		state   string
		outcome string
	}{
		{receiptPending, "UNKNOWN"},
		{receiptUnknown, "UNKNOWN"},
		{receiptCommitted, "NOT_APPLIED"},
	} {
		t.Run(test.state, func(t *testing.T) {
			app, brand := receiptUploadTestApp(t)
			req := receiptUploadRequest(nil)
			input, err := operationReceiptUploadInput(req, "admin", map[string]string{
				"brand_id": brand, "module_id": "P1", "application_id": "daily",
			}, "test.txt")
			if err != nil {
				t.Fatal(err)
			}
			principal := Principal{Kind: "employee", Subject: "admin", EmployeeID: "admin"}
			row, err := app.reserveReceipt(app.DB, principal, input)
			if err != nil {
				t.Fatal(err)
			}
			switch test.state {
			case receiptUnknown:
				app.recordOperationUnknown(context.Background(), row)
			case receiptCommitted:
				// Simulate inconsistent durable data without manufacturing a digest.
				if err := app.DB.Model(&row).Update("state", receiptCommitted).Error; err != nil {
					t.Fatal(err)
				}
			}
			var original, after OperationReceipt
			if err := app.DB.First(&original, "operation_id_hash = ?", row.OperationIDHash).Error; err != nil || original.State != test.state {
				t.Fatalf("fixture state = %q: %v", original.State, err)
			}
			prefix := receiptUploadMetadata(brand) + uploadFilePart("Content-Disposition: form-data; name=\"file\"; filename=\"test.txt\"")
			probe := &receiptFileBodyProbe{}
			var alarms []MaintenanceFailure
			app.OnMaintenanceFailure = func(failure MaintenanceFailure) { alarms = append(alarms, failure) }
			response := httptest.NewRecorder()
			app.ServeHTTP(response, receiptUploadRequest(io.MultiReader(strings.NewReader(prefix), probe)))
			requireReceiptHTTP(t, response, 503, "DEPENDENCY_UNAVAILABLE")
			if probe.read || !strings.Contains(response.Body.String(), `"outcome":"`+test.outcome+`"`) {
				t.Fatalf("unexpected replay response or file read: %s", response.Body)
			}
			if err := app.DB.First(&after, "operation_id_hash = ?", row.OperationIDHash).Error; err != nil || after.State != original.State || after.Generation != original.Generation {
				t.Fatalf("replay changed state or generation: %q/%d, %v", after.State, after.Generation, err)
			}
			var gate OperationEmployeeGate
			if err := app.DB.First(&gate, "employee_id = ?", "admin").Error; err != nil || !gateOwnsReceipt(gate, after) {
				t.Fatalf("replay released the employee gate: %v", err)
			}
			assertUploadCounts(t, app, 1, 0, 0)
			wantAlarms := 0
			if test.state == receiptCommitted {
				wantAlarms = 1
			}
			requireMissingDigestAlarms(t, alarms, wantAlarms)
		})
	}
}
