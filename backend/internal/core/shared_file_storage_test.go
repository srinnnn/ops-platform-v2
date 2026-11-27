package core

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"gorm.io/gorm"
	"mime/multipart"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync"
	"testing"
)

// These are two App instances with independent pools, not two processes or NAS.
func sfNodes(t *testing.T) (*App, *App, string) {
	t.Helper()
	dir := t.TempDir()
	c := Config{Mode: "test", DatabaseDriver: "sqlite", DatabaseDSN: filepath.ToSlash(filepath.Join(dir, "shared.db")) + "?_txlock=immediate&_pragma=busy_timeout(10000)&_pragma=journal_mode(WAL)", EnableLocal: true, StorageRoot: filepath.Join(dir, "files")}
	vault := &MemoryVault{}
	db, err := OpenDB(c, vault)
	if err != nil {
		t.Fatal(err)
	}
	if err = Migrate(db); err != nil {
		t.Fatal(err)
	}
	if err = db.Create(&[]Employee{{ID: "admin", Status: "ACTIVE", Superadmin: true, Revision: 1}, {ID: "user", Status: "ACTIVE", Revision: 1}}).Error; err != nil {
		t.Fatal(err)
	}
	identity := &SyntheticIdentity{Principals: map[string]Principal{"admin": {Kind: "employee", Subject: "admin", EmployeeID: "admin"}, "user": {Kind: "employee", Subject: "user", EmployeeID: "user"}}}
	a, err := NewApp(c, db, vault, identity)
	if err != nil {
		t.Fatal(err)
	}
	other, err := OpenDB(c, &MemoryVault{})
	if err != nil {
		t.Fatal(err)
	}
	b, err := NewApp(c, other, &MemoryVault{}, identity)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { p, _ := other.DB(); _ = p.Close(); p, _ = db.DB(); _ = p.Close() })
	bid := mgSeed(t, a)
	var app Application
	if err = db.First(&app, "id = ?", "daily").Error; err != nil {
		t.Fatal(err)
	}
	app.Actions = append(app.Actions, "file.upload", "file.download", "file.metadata.read", "file.metadata.create")
	if err = db.Save(&app).Error; err != nil {
		t.Fatal(err)
	}
	return a, b, bid
}
func sfUpload(a *App, bid, key, content string) (int, map[string]any) {
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	for k, v := range map[string]string{"brand_id": bid, "module_id": "P1", "application_id": "daily"} {
		_ = writer.WriteField(k, v)
	}
	part, _ := writer.CreateFormFile("file", "synthetic.txt")
	_, _ = part.Write([]byte(content))
	_ = writer.Close()
	req := httptest.NewRequest("POST", "/api/core/v1/files", &body)
	req.Header.Set("Content-Type", writer.FormDataContentType())
	req.Header.Set("X-Synthetic-Identity", "admin")
	req.Header.Set("Idempotency-Key", key)
	rec := httptest.NewRecorder()
	a.ServeHTTP(rec, req)
	out := map[string]any{}
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	return rec.Code, out
}
func TestSharedFileCrossAppDownloadAndRevocation(t *testing.T) {
	a, b, bid := sfNodes(t)
	mgAllow(t, a, bid, 1, nil, []string{"file.download", "file.metadata.read"})
	first := fileTestUpload(t, a, bid, "synthetic.txt", "shared-content", "", 201)
	fid := first["file_id"].(string)
	grant := mgRequest(t, b, "POST", "/files/"+fid+"/access-authorizations", "user", newID(), map[string]any{"brand_id": bid, "operation": "DOWNLOAD", "reason": "synthetic"}, 201)
	path := "/api/core/v1/files/" + fid + "/content?brand_id=" + bid + "&authorization_id=" + grant["authorization_id"].(string)
	if string(fileGet(t, b, path, "user", 200)) != "shared-content" {
		t.Fatal("node2 could not read node1 bytes")
	}
	fileGet(t, b, "/api/core/v1/files/"+fid+"/metadata?brand_id=other-brand", "user", 404)
	mgWrite(t, a, "PUT", "/employees/user/brands/"+bid+"/modules/P1", map[string]any{"active": false, "expected_revision": 1, "expected_brand_epoch": 1, "reason": "withdraw"}, 200)
	fileGet(t, b, path, "user", 403)
}
func TestSharedFileCrossAppIntegrityAndLimit(t *testing.T) {
	a, b, bid := sfNodes(t)
	first := fileTestUpload(t, a, bid, "synthetic.txt", "content", "", 201)
	fid := first["file_id"].(string)
	grant := mgWrite(t, b, "POST", "/files/"+fid+"/access-authorizations", map[string]any{"brand_id": bid, "operation": "DOWNLOAD", "reason": "synthetic"}, 201)
	path := "/api/core/v1/files/" + fid + "/content?brand_id=" + bid + "&authorization_id=" + grant["authorization_id"].(string)
	var row FileRecord
	if err := a.DB.First(&row, "id = ?", fid).Error; err != nil {
		t.Fatal(err)
	}
	file, err := a.storagePath(row.StorageKey)
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(file, []byte("corrupt"), 0600); err != nil {
		t.Fatal(err)
	}
	fileGet(t, b, path, "admin", 503)
	b.Config.MaxFileBytes = 4
	fileTestUpload(t, b, bid, "large", "12345", "", 413)
	b.Config.Mode = "production"
	if _, err = b.localStorage(); err == nil {
		t.Fatal("production silently accepted local shared path")
	}
}
func TestSharedFileConcurrentIdempotentUpload(t *testing.T) {
	a, b, bid := sfNodes(t)
	key := newID()
	var wg sync.WaitGroup
	results := make(chan map[string]any, 2)
	codes := make(chan int, 2)
	for _, node := range []*App{a, b} {
		wg.Add(1)
		go func(node *App) {
			defer wg.Done()
			status, result := sfUpload(node, bid, key, "same synthetic bytes")
			codes <- status
			results <- result
		}(node)
	}
	wg.Wait()
	close(results)
	close(codes)
	for status := range codes {
		if status != 201 {
			t.Fatal("concurrent upload failed", status)
		}
	}
	id := ""
	for result := range results {
		current, _ := result["file_id"].(string)
		if current == "" || id != "" && id != current {
			t.Fatal("duplicate upload result", result)
		}
		id = current
	}
	var count int64
	if err := a.DB.Model(&FileRecord{}).Count(&count).Error; err != nil || count != 1 {
		t.Fatal("duplicate metadata", count, err)
	}
	entries, err := os.ReadDir(a.Config.StorageRoot)
	if err != nil {
		t.Fatal(err)
	}
	files := 0
	for _, entry := range entries {
		if !entry.IsDir() {
			files++
		}
	}
	if files != 1 {
		t.Fatal("duplicate file bodies", files)
	}
	journal, err := os.ReadDir(filepath.Join(a.Config.StorageRoot, uploadJournal))
	if err != nil || len(journal) != 0 {
		t.Fatal("concurrent upload leaked staging entries", len(journal), err)
	}
}
func TestSharedFileMetadataFailureRecoveryPreservesEvidence(t *testing.T) {
	a, b, bid := sfNodes(t)
	root, err := a.localStorage()
	if err != nil {
		t.Fatal(err)
	}
	sentinel := filepath.Join(root, "operator-evidence")
	if err = os.WriteFile(sentinel, []byte("keep"), 0600); err != nil {
		t.Fatal(err)
	}
	if err = a.DB.Callback().Create().Before("gorm:create").Register("sf:metadata_fault", func(tx *gorm.DB) {
		if tx.Statement.Table == "file_records" {
			tx.AddError(errors.New("synthetic metadata fault"))
		}
	}); err != nil {
		t.Fatal(err)
	}
	key := newID()
	status, _ := sfUpload(a, bid, key, "recovery-content")
	if status != 503 {
		t.Fatal(status)
	}
	if err = a.DB.Callback().Create().Remove("sf:metadata_fault"); err != nil {
		t.Fatal(err)
	}
	var count int64
	_ = a.DB.Model(&FileRecord{}).Count(&count).Error
	if count != 0 {
		t.Fatal("failed transaction published metadata")
	}
	status, out := sfUpload(b, bid, key, "recovery-content")
	if status != 201 {
		t.Fatal(status, out)
	}
	// A failed metadata transaction can leave an unindexed body. Preserve it;
	// this task does not authorize GC or deletion by guessing file ownership.
	entries, err := os.ReadDir(root)
	if err != nil || len(entries) != 3 {
		t.Fatal(fmt.Sprint("evidence was removed", len(entries), err))
	}
	raw, err := os.ReadFile(sentinel)
	if err != nil || string(raw) != "keep" {
		t.Fatal("unrelated evidence changed")
	}
}
