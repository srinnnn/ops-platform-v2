package core

import (
	"bytes"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

func uploadMultipartRequest(t *testing.T, a *App, actor, bid string, fileFirst bool) (*http.Request, *bytes.Buffer) {
	t.Helper()
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	writeFields := func() {
		for _, field := range [][2]string{{"brand_id", bid}, {"module_id", "P1"}, {"application_id", "daily"}} {
			if err := writer.WriteField(field[0], field[1]); err != nil {
				t.Fatal(err)
			}
		}
	}
	writeFile := func() {
		part, err := writer.CreateFormFile("file", "upload.txt")
		if err != nil {
			t.Fatal(err)
		}
		if _, err := part.Write([]byte("synthetic body")); err != nil {
			t.Fatal(err)
		}
	}
	if fileFirst {
		writeFile()
		writeFields()
	} else {
		writeFields()
		writeFile()
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	r := httptest.NewRequest("POST", "/api/core/v1/files", &body)
	r.Header.Set("Content-Type", writer.FormDataContentType())
	r.Header.Set("X-Synthetic-Identity", actor)
	r.Header.Set("Idempotency-Key", newID())
	return r, &body
}

// Metadata must arrive before the file so the request can be rejected without
// consuming the body.
func TestUploadRequiresMetadataBeforeFile(t *testing.T) {
	a, bid := fileTestApp(t)
	r, _ := uploadMultipartRequest(t, a, "admin", bid, true)
	w := httptest.NewRecorder()
	a.ServeHTTP(w, r)
	if w.Code != 422 {
		t.Fatalf("file-first upload status %d want 422: %s", w.Code, w.Body.String())
	}
	var intents int64
	if err := a.DB.Model(&FileUploadIntent{}).Count(&intents).Error; err != nil || intents != 0 {
		t.Fatalf("slot reserved before precheck: %d %v", intents, err)
	}
}

// Capacity is taken after authorization, so requests that can never upload
// cannot exhaust the process-level slots.
func TestUnauthorizedUploadDoesNotTakeCapacity(t *testing.T) {
	a, bid := fileTestApp(t)
	for i := 0; i < maxPendingUploads; i++ {
		a.uploadSlots <- struct{}{}
	}
	r, _ := uploadMultipartRequest(t, a, "user", bid, false)
	w := httptest.NewRecorder()
	a.ServeHTTP(w, r)
	if w.Code != 403 {
		t.Fatalf("unauthorized upload status %d want 403: %s", w.Code, w.Body.String())
	}
}

// An employee without a file.upload grant is rejected before any byte is
// staged and before a slot is reserved.
func TestUploadRejectsUnauthorizedBeforeStaging(t *testing.T) {
	a, bid := fileTestApp(t)
	r, _ := uploadMultipartRequest(t, a, "user", bid, false)
	w := httptest.NewRecorder()
	a.ServeHTTP(w, r)
	if w.Code != 403 {
		t.Fatalf("unauthorized upload status %d want 403: %s", w.Code, w.Body.String())
	}
	var intents int64
	if err := a.DB.Model(&FileUploadIntent{}).Count(&intents).Error; err != nil || intents != 0 {
		t.Fatalf("intents retained: %d %v", intents, err)
	}
	requireNoUploadDirectories(t, a)
}

func TestUnauthorizedSlowUploadMetadataDoesNotCreateDirectory(t *testing.T) {
	a, bid := fileTestApp(t)
	req, data := uploadMultipartRequest(t, a, "user", bid, false)
	prefix := bytes.Index(data.Bytes(), []byte("\r\n\r\ndaily\r\n"))
	if prefix < 0 {
		t.Fatal("application_id value is missing from the test request")
	}
	body := &pausedUploadBody{
		data: bytes.NewReader(data.Bytes()), prefix: prefix + len("\r\n\r\nda"),
		waiting: make(chan struct{}), release: make(chan struct{}), closed: make(chan struct{}),
	}
	req.Body = body
	response, done, _ := startUploadTestRequest(t, a, req)
	awaitUploadTest(t, body.waiting, "paused application metadata")
	requireNoUploadDirectories(t, a)

	body.continueUpload()
	awaitUploadTest(t, done, "unauthorized upload response")
	if response.Code != http.StatusForbidden {
		t.Fatalf("unauthorized upload status %d want 403: %s", response.Code, response.Body.String())
	}
	requireNoUploadDirectories(t, a)
}

func requireNoUploadDirectories(t *testing.T, a *App) {
	t.Helper()
	entries, err := os.ReadDir(filepath.Join(a.Config.StorageRoot, uploadJournal))
	if os.IsNotExist(err) {
		return
	}
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 0 {
		t.Fatalf("staging entries present: %d", len(entries))
	}
}
