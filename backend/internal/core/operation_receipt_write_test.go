package core

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"gorm.io/gorm"
)

const (
	testReceiptID   = "550e8400-e29b-41d4-a716-446655440001"
	testReceiptID2  = "550e8400-e29b-41d4-a716-446655440002"
	testReceiptKey  = "550e8400-e29b-41d4-a716-446655449001"
	testReceiptKey2 = "550e8400-e29b-41d4-a716-446655449002" // gitleaks:allow -- Synthetic idempotency UUID; public request identifier, not an authentication secret.
)

func receiptHTTP(a *App, method, path, identity, operationID, key, body string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Synthetic-Identity", identity)
	if operationID != "" {
		req.Header.Set("Operation-Id", operationID)
	}
	if key != "" {
		req.Header.Set("Idempotency-Key", key)
	}
	response := httptest.NewRecorder()
	a.ServeHTTP(response, req)
	return response
}

func requireReceiptHTTP(t *testing.T, response *httptest.ResponseRecorder, status int, detail string) {
	t.Helper()
	if response.Code != status || (detail != "" && !strings.Contains(response.Body.String(), detail)) {
		t.Fatalf("want HTTP %d with %q, got %d %s", status, detail, response.Code, response.Body.String())
	}
}

func appWithReceipts(t *testing.T, app *App) *App {
	t.Helper()
	config := app.Config
	config.OperationReceipts = true
	result, err := NewApp(config, app.DB, app.Vault, app.Identity)
	if err != nil {
		t.Fatal(err)
	}
	return result
}

func TestOperationReceiptWriteAndCrossSessionAcknowledgement(t *testing.T) {
	app := appWithReceipts(t, testApp(t))
	other := appWithReceipts(t, app)
	const route = "/api/core/v1/employees"
	const operations = "/api/core/v1/operations"
	const body = `{"name":"Synthetic receipt"}`
	requireReceiptHTTP(t, receiptHTTP(app, "POST", route, "admin", "", testReceiptKey, body), 422, "OPERATION_ID_REQUIRED")
	requireReceiptHTTP(t, receiptHTTP(app, "POST", route, "admin", testReceiptID, testReceiptKey, `{"name":"one","name":"two"}`), 422, "VALIDATION_ERROR")
	var count int64
	if err := app.DB.Model(&OperationReceipt{}).Count(&count).Error; err != nil || count != 0 {
		t.Fatalf("invalid requests reserved %d receipts: %v", count, err)
	}
	requireReceiptHTTP(t, receiptHTTP(app, "POST", route, "admin", testReceiptID, testReceiptKey, body), 201, "employee_id")
	requireReceiptHTTP(t, receiptHTTP(other, "POST", route, "admin", testReceiptID, testReceiptKey, body), 200, "COMMITTED")
	requireReceiptHTTP(t, receiptHTTP(other, "POST", route, "admin", testReceiptID, testReceiptKey, `{"name":"different"}`), 409, "OPERATION_ID_CONFLICT")
	requireReceiptHTTP(t, receiptHTTP(other, "POST", route, "admin", testReceiptID2, testReceiptKey, body), 409, "IDEMPOTENCY_CONFLICT")
	requireReceiptHTTP(t, receiptHTTP(other, "POST", route, "admin", testReceiptID2, testReceiptKey2, body), 409, "OPERATION_GATE_OCCUPIED")
	requireReceiptHTTP(t, receiptHTTP(other, "GET", operations, "admin", "", "", ""), 200, testReceiptID)
	requireReceiptHTTP(t, receiptHTTP(other, "GET", operations+"/"+testReceiptID, "user", "", "", ""), 404, "RESOURCE_NOT_FOUND")
	ack := operations + "/" + testReceiptID + "/acknowledgement"
	first := receiptHTTP(other, "PUT", ack, "admin", "", "", `{"mode":"OBJECT_VERIFIED"}`)
	requireReceiptHTTP(t, first, 200, "OBJECT_READBACK_VERIFIED")
	second := receiptHTTP(app, "PUT", ack, "admin", "", "", `{"mode":"OBJECT_VERIFIED"}`)
	requireReceiptHTTP(t, second, 200, "OBJECT_READBACK_VERIFIED")
	if !bytes.Equal(first.Body.Bytes(), second.Body.Bytes()) {
		t.Fatal("cross-session replay changed the acknowledgement")
	}
	requireReceiptHTTP(t, receiptHTTP(app, "GET", operations, "admin", "", "", ""), 200, `"items":[]`)
	requireReceiptHTTP(t, receiptHTTP(app, "POST", route, "admin", testReceiptID2, testReceiptKey2, body), 201, "employee_id")
}

func TestOperationReceiptRollbackAndExpiryFence(t *testing.T) {
	app := appWithReceipts(t, testApp(t))
	p := app.Identity.(*SyntheticIdentity).Principals["admin"]
	db := app.DB
	req := httptest.NewRequest("POST", "/api/core/v1/employees", strings.NewReader(`{"name":"Fenced"}`))
	req.Pattern = "POST /api/core/v1/employees"
	req.Header.Set("Operation-Id", testReceiptID)
	req.Header.Set("Idempotency-Key", testReceiptKey)
	input, err := operationReceiptInput(req, p.EmployeeID)
	if err != nil {
		t.Fatal(err)
	}
	reserved, err := app.reserveReceipt(db, p, input)
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&OperationEmployeeGate{}).Where("employee_id = ?", p.EmployeeID).
		Update("lease_expires_at", now().Add(-time.Minute)).Error; err != nil {
		t.Fatal(err)
	}
	if err := app.ReconcileOperationReceipts(context.Background()); err != nil {
		t.Fatal(err)
	}
	called := false
	_, err = app.executeManagementReceipt(db, req, p, input, reserved, func(*gorm.DB, *http.Request, Principal) (any, error) {
		called = true
		return nil, nil
	})
	if err == nil || called {
		t.Fatalf("stale writer reached business handler: %v %v", called, err)
	}
	requireReceiptHTTP(t, receiptHTTP(app, "GET", "/api/core/v1/operations/"+testReceiptID, "admin", "", "", ""), 200, "NOT_APPLIED")
	requireReceiptHTTP(t, receiptHTTP(app, "PATCH", "/api/core/v1/employees/user", "admin", testReceiptID2, testReceiptKey2,
		`{"name":"stale revision","expected_revision":99,"reason":"synthetic"}`), 409, "REVISION_CONFLICT")
	requireReceiptHTTP(t, receiptHTTP(app, "GET", "/api/core/v1/operations/"+testReceiptID2, "admin", "", "", ""), 200, "NOT_APPLIED")
}

func TestOperationReceiptArchiveRetainsReplayEvidence(t *testing.T) {
	app := appWithReceipts(t, testApp(t))
	const path = "/api/core/v1/employees"
	const body = `{"name":"Synthetic receipt"}`
	requireReceiptHTTP(t, receiptHTTP(app, "POST", path, "admin", testReceiptID, testReceiptKey, body), 201, "employee_id")
	requireReceiptHTTP(t, receiptHTTP(app, "PUT", "/api/core/v1/operations/"+testReceiptID+"/acknowledgement", "admin", "", "", `{"mode":"OBJECT_VERIFIED"}`), 200, "ACKNOWLEDGED")
	clock := now()
	if err := app.archiveOperationReceipts(context.Background(), clock.AddDate(0, 0, 91)); err != nil {
		t.Fatal(err)
	}
	var archive OperationReceiptArchive
	if err := app.DB.First(&archive).Error; err != nil || archive.AcknowledgedBy != "admin" {
		t.Fatalf("archive missing stable acknowledgement actor: %+v %v", archive, err)
	}
	if err := app.archiveOperationReceipts(context.Background(), clock.AddDate(0, 0, 366)); err != nil {
		t.Fatal(err)
	}
	var count int64
	if err := app.DB.Model(&OperationReceiptArchive{}).Count(&count).Error; err != nil || count != 0 {
		t.Fatalf("archive not purged: %d %v", count, err)
	}
	requireReceiptHTTP(t, receiptHTTP(app, "POST", path, "admin", testReceiptID, testReceiptKey, body), 404, "RESOURCE_NOT_FOUND")
	requireReceiptHTTP(t, receiptHTTP(app, "POST", path, "admin", testReceiptID2, testReceiptKey, body), 409, "IDEMPOTENCY_CONFLICT")
}

// Called by the portability suite after its existing legacy write tests.
func runOperationReceiptPortability(t *testing.T, config Config, db, peer *gorm.DB, vault SecretStore, identity IdentityProvider) (*App, *App) {
	t.Helper()
	config.OperationReceipts = true
	config.OperationReceiptUploads = true
	if err := RenewHAContract(config, db, vault); err != nil {
		t.Fatal(err)
	}
	first, err := NewApp(config, db, vault, identity)
	if err != nil {
		t.Fatal(err)
	}
	second, err := NewApp(config, peer, vault, identity)
	if err != nil {
		t.Fatal(err)
	}
	const route = "/api/core/v1/employees"
	ids := []string{testReceiptID, testReceiptID2}
	keys := []string{testReceiptKey, testReceiptKey2}
	apps := []*App{first, second}
	responses := make([]*httptest.ResponseRecorder, 2)
	start := make(chan struct{})
	var completed sync.WaitGroup
	for i := range apps {
		completed.Add(1)
		go func(i int) {
			defer completed.Done()
			<-start
			responses[i] = receiptHTTP(apps[i], "POST", route, "admin", ids[i], keys[i],
				fmt.Sprintf(`{"name":"portable receipt %d"}`, i))
		}(i)
	}
	close(start)
	completed.Wait()
	winner := 0
	if responses[1].Code == 201 {
		winner = 1
	}
	requireReceiptHTTP(t, responses[winner], 201, "employee_id")
	requireReceiptHTTP(t, responses[1-winner], 409, "OPERATION_GATE_OCCUPIED")
	detail := "/api/core/v1/operations/" + ids[winner]
	resp := receiptHTTP(apps[1-winner], "GET", detail, "admin", "", "", "")
	requireReceiptHTTP(t, resp, 200, "COMMITTED")
	var view operationReceiptView
	if err := json.Unmarshal(resp.Body.Bytes(), &view); err != nil || view.ResultRef == nil {
		t.Fatalf("receipt unavailable on separate App: %v", err)
	}
	requireReceiptHTTP(t, receiptHTTP(apps[1-winner], "PUT", detail+"/acknowledgement", "admin", "", "", `{"mode":"OBJECT_VERIFIED"}`), 200, "ACKNOWLEDGED")
	requireReceiptHTTP(t, receiptHTTP(apps[winner], "GET", detail, "admin", "", "", ""), 200, "OBJECT_READBACK_VERIFIED")

	// Same reserved write path, but the next outcome includes the shared
	// filesystem journal and an immutable metadata readback.
	var brand Brand
	if err := db.Where("status = ?", "ACTIVE").First(&brand).Error; err != nil {
		t.Fatal(err)
	}
	var application Application
	if err := db.First(&application).Error; err != nil {
		t.Fatal(err)
	}
	application.Actions = append(application.Actions, "file.upload", "file.metadata.read")
	if err := db.Save(&application).Error; err != nil {
		t.Fatal(err)
	}
	uploadID := "550e8400-e29b-41d4-a716-446655440003"
	uploadKey := "550e8400-e29b-41d4-a716-446655449003" // gitleaks:allow -- Synthetic idempotency UUID; public request identifier, not an authentication secret.
	var content bytes.Buffer
	multipartBody := multipart.NewWriter(&content)
	for _, field := range [][2]string{{"brand_id", brand.ID}, {"module_id", application.ModuleID}, {"application_id", application.ID}} {
		if err := multipartBody.WriteField(field[0], field[1]); err != nil {
			t.Fatal(err)
		}
	}
	file, err := multipartBody.CreateFormFile("file", "测试%25表.txt")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := file.Write([]byte("isolated storage fixture")); err != nil {
		t.Fatal(err)
	}
	if err := multipartBody.Close(); err != nil {
		t.Fatal(err)
	}
	upload := httptest.NewRequest("POST", "/api/core/v1/files", &content)
	upload.Header.Set("Content-Type", multipartBody.FormDataContentType())
	upload.Header.Set("Operation-Id", uploadID)
	upload.Header.Set("Idempotency-Key", uploadKey)
	upload.Header.Set("X-Synthetic-Identity", "admin")
	uploaded := httptest.NewRecorder()
	first.ServeHTTP(uploaded, upload)
	requireReceiptHTTP(t, uploaded, 201, "测试%表.txt")
	uploadDetail := "/api/core/v1/operations/" + uploadID
	requireReceiptHTTP(t, receiptHTTP(second, "GET", uploadDetail, "admin", "", "", ""), 200, "COMMITTED")
	requireReceiptHTTP(t, receiptHTTP(second, "PUT", uploadDetail+"/acknowledgement", "admin", "", "", `{"mode":"OBJECT_VERIFIED"}`), 200, "ACKNOWLEDGED")
	return first, second
}
