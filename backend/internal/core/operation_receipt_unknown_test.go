package core

import (
	"context"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestOperationReceiptUnknownPersistence(t *testing.T) {
	first := appWithReceipts(t, testApp(t))
	second := appWithReceipts(t, first)
	checkUnknownReceiptRecovery(t, first, second)
}

func checkUnknownReceiptRecovery(t *testing.T, first, second *App) {
	t.Helper()
	const (
		path      = "/api/core/v1/employees"
		body      = `{"name":"Synthetic uncertain commit"}`
		rolledID  = "550e8400-e29b-41d4-a716-446655440081"
		rolledKey = "550e8400-e29b-41d4-a716-446655449081" // gitleaks:allow -- Synthetic idempotency UUID; public request identifier, not an authentication secret.
		commitID  = "550e8400-e29b-41d4-a716-446655440082"
		commitKey = "550e8400-e29b-41d4-a716-446655449082" // gitleaks:allow -- Synthetic idempotency UUID; public request identifier, not an authentication secret.
		uploadID  = "550e8400-e29b-41d4-a716-446655440083"
		uploadKey = "550e8400-e29b-41d4-a716-446655449083" // gitleaks:allow -- Synthetic idempotency UUID; public request identifier, not an authentication secret.
		nextID    = "550e8400-e29b-41d4-a716-446655440084"
		nextKey   = "550e8400-e29b-41d4-a716-446655449084"
	)
	actor := first.Identity.(*SyntheticIdentity).Principals["admin"]
	ctx := context.Background()
	detail := func(id string) string { return "/api/core/v1/operations/" + id }
	read := func(id string, state string) {
		t.Helper()
		requireReceiptHTTP(t, receiptHTTP(second, http.MethodGet, detail(id), "admin", "", "", ""), 200, `"state":"`+state+`"`)
	}
	assertBlocked := func(id string) {
		t.Helper()
		for _, mode := range []string{"OBJECT_VERIFIED", "OUTCOME_ACKNOWLEDGED"} {
			requireReceiptHTTP(t, receiptHTTP(second, http.MethodPut, detail(id)+"/acknowledgement", "admin", "", "", `{"mode":"`+mode+`"}`), 409, "OPERATION_NOT_CONFIRMABLE")
		}
		requireReceiptHTTP(t, receiptHTTP(second, http.MethodPost, path, "admin", nextID, nextKey, body), 409, "OPERATION_GATE_OCCUPIED")
	}
	injectCommitReceiptLoss := func(mode, id, key string) {
		t.Helper()
		original := first.DB
		defer func() { first.DB = original }()
		installUploadCommitFault(t, first, mode)
		requireReceiptHTTP(t, receiptHTTP(first, http.MethodPost, path, "admin", id, key, body), 503, `"outcome":"UNKNOWN"`)
	}

	injectCommitReceiptLoss("rolled-back", rolledID, rolledKey)
	read(rolledID, receiptUnknown)
	assertBlocked(rolledID)
	requireReceiptHTTP(t, receiptHTTP(second, http.MethodPost, path, "admin", rolledID, rolledKey, body), 200, `"state":"UNKNOWN"`)
	if err := second.ReconcileOperationReceipts(ctx); err != nil {
		t.Fatal(err)
	}
	read(rolledID, receiptNotApplied)

	injectCommitReceiptLoss("committed", commitID, commitKey)
	read(commitID, receiptCommitted)
	requireReceiptHTTP(t, receiptHTTP(second, http.MethodPut, detail(commitID)+"/acknowledgement", "admin", "", "", `{"mode":"OBJECT_VERIFIED"}`), 200, "ACKNOWLEDGED")
	var count int64
	if err := second.DB.Model(&Employee{}).Where("name = ?", "Synthetic uncertain commit").Count(&count).Error; err != nil || count != 1 {
		t.Fatalf("business commit count = %d, error %v", count, err)
	}

	// A fenced upload has a durable receipt, but the presence of an
	// unattributed published file means no safe conclusion can be made.
	fields := map[string]string{"brand_id": "synthetic-brand", "module_id": "P1", "application_id": "synthetic-app"}
	req := httptest.NewRequest(http.MethodPost, "/api/core/v1/files", nil)
	req.Pattern = "POST /api/core/v1/files"
	req.Header.Set("Operation-Id", uploadID)
	req.Header.Set("Idempotency-Key", uploadKey)
	req.Header.Set("Content-Type", multipart.NewWriter(httptest.NewRecorder()).FormDataContentType())
	input, err := operationReceiptUploadInput(req, actor.EmployeeID, fields, "synthetic-proof.txt")
	if err != nil {
		t.Fatal(err)
	}
	reserved, err := first.reserveReceipt(first.DB, actor, input)
	if err != nil {
		t.Fatal(err)
	}
	storage := filepath.Join(first.Config.StorageRoot, *reserved.UploadStorageKey)
	if err := os.WriteFile(storage, []byte("unattributed fixture"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := first.DB.Model(&OperationEmployeeGate{}).Where("employee_id = ?", actor.EmployeeID).
		Update("lease_expires_at", now().Add(-time.Minute)).Error; err != nil {
		t.Fatal(err)
	}
	if err := second.ReconcileOperationReceipts(ctx); err != nil {
		t.Fatal(err)
	}
	read(uploadID, receiptUnknown)
	assertBlocked(uploadID)
	var gate OperationEmployeeGate
	var persisted OperationReceipt
	if err := second.DB.First(&gate, "employee_id = ?", actor.EmployeeID).Error; err != nil {
		t.Fatal(err)
	}
	if err := second.DB.First(&persisted, "operation_id_hash = ?", reserved.OperationIDHash).Error; err != nil {
		t.Fatal(err)
	}
	if !gateOwnsReceipt(gate, persisted) || persisted.Generation <= reserved.Generation {
		t.Fatal("UNKNOWN did not fence old writer and retain gate")
	}
	if err := first.reserveProtectedUpload(req, reserved, stagedUpload{key: *reserved.UploadStorageKey}); err == nil {
		t.Fatal("fenced uploader acquired staging")
	}
	if err := second.ReconcileOperationReceipts(ctx); err != nil {
		t.Fatal(err)
	}
	read(uploadID, receiptUnknown)
	if err := os.Remove(storage); err != nil {
		t.Fatal(err)
	}
	assertBlocked(uploadID)
	if err := second.ReconcileOperationReceipts(ctx); err != nil {
		t.Fatal(err)
	}
	read(uploadID, receiptNotApplied)
	requireReceiptHTTP(t, receiptHTTP(second, http.MethodPost, path, "admin", nextID, nextKey, body), 201, "employee_id")
}
