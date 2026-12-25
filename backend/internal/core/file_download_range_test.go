package core

import (
	"bytes"
	"fmt"
	"net/http/httptest"
	"os"
	"strconv"
	"testing"
)

func TestFilesPrimaryOriginalRange(t *testing.T) {
	a := reviewCollectionFixture(t)
	a.Config.MaxFileBytes = 20 << 20
	var app Application
	var grant Grant
	if err := a.DB.First(&app, "id = ?", "p4-paired-review").Error; err != nil {
		t.Fatal(err)
	}
	if err := a.DB.First(&grant, "brand_id = ? AND employee_id = ?", "11111111111111111111111111111111", "user").Error; err != nil {
		t.Fatal(err)
	}
	app.Actions = append(app.Actions, "file.download")
	grant.Actions = append(grant.Actions, "file.download")
	for _, item := range []any{&app, &grant} {
		if err := a.DB.Save(item).Error; err != nil {
			t.Fatal(err)
		}
	}

	const size = 15 << 20
	content := make([]byte, size)
	for i := range content {
		content[i] = byte(i % 251)
	}
	row := FileRecord{ID: newID(), BrandID: "11111111111111111111111111111111", ModuleID: "P4", ApplicationID: "p4-paired-review",
		TaskID: newID(), OriginalName: "plan.XLSX", MimeType: "application/octet-stream", Size: size, SHA256: textHash(string(content)),
		StorageKey: newID(), LineageID: newID(), Version: 1, CreatedBy: "user", CreatedAt: now()}
	path, err := a.storagePath(row.StorageKey)
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(path, content, 0600); err != nil {
		t.Fatal(err)
	}
	if err = a.DB.Create(&row).Error; err != nil {
		t.Fatal(err)
	}
	ticket := mgRequest(t, a, "POST", "/files/"+row.ID+"/access-authorizations", "user", newID(), map[string]any{"brand_id": row.BrandID, "operation": "DOWNLOAD", "reason": "test"}, 201)
	url := "/api/core/v1/files/" + row.ID + "/content?brand_id=" + row.BrandID + "&authorization_id=" + ticket["authorization_id"].(string)
	get := func(actor string, status int, ranges ...string) *httptest.ResponseRecorder {
		t.Helper()
		r := httptest.NewRequest("GET", url, nil)
		r.Header.Set("X-Synthetic-Identity", actor)
		for _, value := range ranges {
			r.Header.Add("Range", value)
		}
		w := httptest.NewRecorder()
		a.ServeHTTP(w, r)
		if w.Code != status {
			t.Fatalf("range %q got %d want %d", ranges, w.Code, status)
		}
		return w
	}
	task := reviewCollectionRow(t, a, row.BrandID, row.TaskID, row.CreatedBy)
	setInput := func(id string) {
		task.Summary = workspaceJSON(fmt.Sprintf(`{"file_archive":{"inputs":{"state":"VERIFIED","files":[{"file_id":"%s"}]}}}`, id))
		if err := a.DB.Save(&task).Error; err != nil {
			t.Fatal(err)
		}
	}
	setInput(row.ID)
	part := func(start, end int) []byte {
		t.Helper()
		w := get("user", 206, fmt.Sprintf("bytes=%d-%d", start, end))
		end = min(end, size-1)
		if w.Header().Get("Content-Range") != fmt.Sprintf("bytes %d-%d/%d", start, end, size) || w.Header().Get("Content-Length") != strconv.Itoa(end-start+1) || w.Header().Get("Accept-Ranges") != "bytes" || !bytes.Equal(w.Body.Bytes(), content[start:end+1]) {
			t.Fatalf("incorrect bytes or headers %d-%d", start, end)
		}
		return w.Body.Bytes()
	}
	if !bytes.Equal(append(part(0, 8<<20-1), part(8<<20, 16<<20-1)...), content) {
		t.Fatal("incomplete workbook")
	}
	part(0, 0)
	part(size-1, size-1)
	if !bytes.Equal(get("user", 200).Body.Bytes(), content) {
		t.Fatal("changed whole-file response")
	}
	get("admin", 403, "bytes=0-1")
	for _, ranges := range [][]string{{"bytes=1-0"}, {"bytes=15728640-15728641"}, {"bytes=-1"}, {"bytes=0-"}, {"items=1-2"}, {"bytes=0-1,2-3"}, {"bytes=0-1", "bytes=2-3"}, {"bytes=0-18446744073709551616"}} {
		w := get("user", 416, ranges...)
		if w.Body.Len() != 0 || w.Header().Get("Content-Range") != "bytes */15728640" {
			t.Fatal("invalid unsatisfied range")
		}
	}
	var count int64
	if err := a.DB.Model(&AuditEvent{}).Where("action = ? AND actor_id = ? AND status = ?", "file.download", "user", "success").Count(&count).Error; err != nil || count != 5 {
		t.Fatalf("download audit count %d: %v", count, err)
	}
	setInput(newID())
	if !bytes.Equal(get("user", 200, "bytes=0-1").Body.Bytes(), content) {
		t.Fatal("ordinary upload treated as archived input")
	}
	setInput(row.ID)
	row.OriginalName = "result.zip"
	if err := a.DB.Save(&row).Error; err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(get("user", 200, "bytes=0-1").Body.Bytes(), content) {
		t.Fatal("range affected result ZIP")
	}
	row.OriginalName = "plan.xlsx"
	if err := a.DB.Save(&row).Error; err != nil {
		t.Fatal(err)
	}
	content[size-1] ^= 1
	if err := os.WriteFile(path, content, 0600); err != nil {
		t.Fatal(err)
	}
	get("user", 503, "bytes=0-1")
	grant.Status = "REVOKED"
	if err := a.DB.Save(&grant).Error; err != nil {
		t.Fatal(err)
	}
	get("user", 403, "bytes=0-1")
}

func TestFilesPrimaryOriginalScope(t *testing.T) {
	row := FileRecord{ModuleID: "P4", BrandID: "22222222222222222222222222222222", ApplicationID: "p4-paired-review", TaskID: "task", OriginalName: "source.xlsx", MimeType: "application/octet-stream"}
	if !primaryOriginalWorkbook(row) {
		t.Fatal("PARTNER workbook not recognized")
	}
	for _, change := range []func(*FileRecord){
		func(r *FileRecord) { r.BrandID = "other" }, func(r *FileRecord) { r.ApplicationID = "other" }, func(r *FileRecord) { r.ModuleID = "P1" },
		func(r *FileRecord) { r.TaskID = "" }, func(r *FileRecord) { r.MimeType = "text/plain" }, func(r *FileRecord) { r.OriginalName = "source.xlsx.zip" },
	} {
		other := row
		change(&other)
		if primaryOriginalWorkbook(other) {
			t.Fatal("unexpected workbook scope")
		}
	}
}
