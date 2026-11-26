package core

import (
	"bufio"
	"bytes"
	"context"
	"io"
	"mime/multipart"
	"net"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// The prefix includes part headers and file bytes. The next read represents a
// client that pauses mid-file, with Close unblocking it like a disconnected peer.
type pausedUploadBody struct {
	data    *bytes.Reader
	prefix  int
	waiting chan struct{}
	release chan struct{}
	closed  chan struct{}
	start   sync.Once
	resume  sync.Once
	stop    sync.Once
	reads   atomic.Int64
}

func (b *pausedUploadBody) Read(p []byte) (int, error) {
	b.reads.Add(1)
	if b.prefix > 0 {
		if len(p) > b.prefix {
			p = p[:b.prefix]
		}
		n, err := b.data.Read(p)
		b.prefix -= n
		return n, err
	}
	b.start.Do(func() { close(b.waiting) })
	select {
	case <-b.closed:
		return 0, io.ErrClosedPipe
	case <-b.release:
		return b.data.Read(p)
	}
}

func (b *pausedUploadBody) Close() error {
	b.stop.Do(func() { close(b.closed) })
	return nil
}

func (b *pausedUploadBody) continueUpload() {
	b.resume.Do(func() { close(b.release) })
}

func pausedUploadRequest(t *testing.T, brand, actor string) (*http.Request, *pausedUploadBody) {
	t.Helper()
	var data bytes.Buffer
	writer := multipart.NewWriter(&data)
	for _, field := range [][2]string{{"brand_id", brand}, {"module_id", "P1"}, {"application_id", "daily"}} {
		if err := writer.WriteField(field[0], field[1]); err != nil {
			t.Fatal(err)
		}
	}
	part, err := writer.CreateFormFile("file", "upload.txt")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := part.Write(bytes.Repeat([]byte("a"), 8192)); err != nil {
		t.Fatal(err)
	}
	prefix := data.Len()
	if _, err := part.Write([]byte("end of file")); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}

	body := &pausedUploadBody{
		data: bytes.NewReader(data.Bytes()), prefix: prefix,
		waiting: make(chan struct{}), release: make(chan struct{}), closed: make(chan struct{}),
	}
	req := httptest.NewRequest(http.MethodPost, "/api/core/v1/files", body)
	req.Header.Set("Content-Type", writer.FormDataContentType())
	if actor != "" {
		req.Header.Set("X-Synthetic-Identity", actor)
	}
	req.Header.Set("Idempotency-Key", newID())
	return req, body
}

func startUploadTestRequest(t *testing.T, app *App, req *http.Request) (*httptest.ResponseRecorder, <-chan struct{}, context.CancelFunc) {
	t.Helper()
	ctx, cancel := context.WithCancel(req.Context())
	response := httptest.NewRecorder()
	done := make(chan struct{})
	go func() {
		defer close(done)
		app.ServeHTTP(response, req.WithContext(ctx))
	}()
	t.Cleanup(func() {
		cancel()
		if req.Body != nil {
			_ = req.Body.Close()
		}
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			t.Error("request did not stop during test cleanup")
		}
	})
	return response, done, cancel
}

func awaitUploadTest(t *testing.T, signal <-chan struct{}, description string) {
	t.Helper()
	select {
	case <-signal:
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for %s", description)
	}
}

func requireUploadTestFileCount(t *testing.T, app *App, want int64) {
	t.Helper()
	var count int64
	if err := app.DB.Model(&FileRecord{}).Count(&count).Error; err != nil || count != want {
		t.Fatalf("file record count = %d, want %d, error = %v", count, want, err)
	}
}

func TestUploadHTTP10SlowBodiesLeaveDatabaseAvailable(t *testing.T) {
	app, brand := fileTestApp(t)
	type upload struct {
		body     *pausedUploadBody
		response *httptest.ResponseRecorder
		done     <-chan struct{}
	}
	uploads := make([]upload, 10)
	for i := range uploads {
		req, body := pausedUploadRequest(t, brand, "admin")
		response, done, _ := startUploadTestRequest(t, app, req)
		uploads[i] = upload{body, response, done}
	}
	for _, item := range uploads {
		awaitUploadTest(t, item.body.waiting, "paused file body")
	}

	// The normal readiness handler queries the same SQLite database. The
	// fixture has one connection, so any open upload transaction blocks it.
	response, done, _ := startUploadTestRequest(t, app, httptest.NewRequest(http.MethodGet, "/health/ready", nil))
	awaitUploadTest(t, done, "database readiness while all ten uploads are paused")
	if response.Code != http.StatusOK {
		t.Fatalf("database readiness while uploading = %d: %s", response.Code, response.Body)
	}
	for _, item := range uploads {
		item.body.continueUpload()
	}
	for i, item := range uploads {
		awaitUploadTest(t, item.done, "completed upload")
		if item.response.Code != http.StatusCreated {
			t.Fatalf("upload %d = %d: %s", i, item.response.Code, item.response.Body)
		}
	}
	requireUploadTestFileCount(t, app, 10)
}

func TestUploadHTTPUnauthenticatedBodyUnread(t *testing.T) {
	app, brand := fileTestApp(t)
	app.Identity = &SessionIdentity{}
	req, body := pausedUploadRequest(t, brand, "")
	response, done, _ := startUploadTestRequest(t, app, req)
	awaitUploadTest(t, done, "unauthenticated response")
	if reads := body.reads.Load(); reads != 0 {
		t.Fatalf("unauthenticated request read the body %d times", reads)
	}
	if response.Code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated upload = %d: %s", response.Code, response.Body)
	}
	requireUploadTestFileCount(t, app, 0)
}

func TestUploadHTTPCancellationUnblocksBody(t *testing.T) {
	app, brand := fileTestApp(t)
	req, body := pausedUploadRequest(t, brand, "admin")
	response, done, cancel := startUploadTestRequest(t, app, req)
	awaitUploadTest(t, body.waiting, "paused file body")
	cancel()
	awaitUploadTest(t, done, "canceled upload with body still paused")
	if response.Code != http.StatusServiceUnavailable {
		t.Fatalf("canceled upload = %d: %s", response.Code, response.Body)
	}
	requireUploadTestFileCount(t, app, 0)
}

func TestUploadHTTPRechecksPermissionsAfterStreaming(t *testing.T) {
	for _, test := range []struct {
		name, actor, errorCode string
		status                 int
	}{
		{"disabled-employee", "user", "UNAUTHENTICATED", http.StatusUnauthorized},
		{"disabled-brand", "admin", "BRAND_DISABLED", http.StatusForbidden},
	} {
		t.Run(test.name, func(t *testing.T) {
			app, brand := fileTestApp(t)
			mgAllow(t, app, brand, 1, nil, []string{"file.upload"})
			var employee Employee
			if err := app.DB.First(&employee, "id = ?", "user").Error; err != nil {
				t.Fatal(err)
			}

			req, body := pausedUploadRequest(t, brand, test.actor)
			response, done, _ := startUploadTestRequest(t, app, req)
			awaitUploadTest(t, body.waiting, "paused file body")

			path, revision := "/api/core/v1/brands/"+brand, int64(2)
			if test.actor == "user" {
				path, revision = "/api/core/v1/employees/user", employee.Revision
			}
			change := httptest.NewRequest(http.MethodPatch, path, bytes.NewReader(mustJSON(map[string]any{
				"status": "INACTIVE", "expected_revision": revision, "reason": "synthetic disable during upload",
			})))
			change.Header.Set("Content-Type", "application/json")
			change.Header.Set("X-Synthetic-Identity", "admin")
			change.Header.Set("Idempotency-Key", newID())
			changeResponse, changed, _ := startUploadTestRequest(t, app, change)
			awaitUploadTest(t, changed, "permission change before upload completion")
			if changeResponse.Code != http.StatusOK {
				t.Fatalf("permission change = %d: %s", changeResponse.Code, changeResponse.Body)
			}

			body.continueUpload()
			awaitUploadTest(t, done, "upload after permission change")
			if response.Code != test.status {
				t.Fatalf("upload after permission change = %d, want %d: %s", response.Code, test.status, response.Body)
			}
			assertAuthError(t, response, test.errorCode)
			requireUploadTestFileCount(t, app, 0)
		})
	}
}

// The second App has independent admission state but shares the database and
// storage directory. It must observe the same durable staging limit.
func TestUploadHTTPCapacityIsSharedAcrossApps(t *testing.T) {
	app, brand := fileTestApp(t)
	peer, err := NewApp(app.Config, app.DB, app.Vault, app.Identity)
	if err != nil {
		t.Fatal(err)
	}
	type pendingUpload struct {
		done   <-chan struct{}
		cancel context.CancelFunc
	}
	pending := make([]pendingUpload, maxPendingUploads)
	for i := range pending {
		req, body := pausedUploadRequest(t, brand, "admin")
		_, done, cancel := startUploadTestRequest(t, app, req)
		pending[i] = pendingUpload{done, cancel}
		awaitUploadTest(t, body.waiting, "reserved upload body")
	}

	req, data := uploadMultipartRequest(t, peer, "admin", brand, false)
	prefix := bytes.Index(data.Bytes(), []byte("\r\n\r\nsynthetic body"))
	if prefix < 0 {
		t.Fatal("file body is missing from the test request")
	}
	body := &pausedUploadBody{
		data: bytes.NewReader(data.Bytes()), prefix: prefix + len("\r\n\r\n"),
		waiting: make(chan struct{}), release: make(chan struct{}), closed: make(chan struct{}),
	}
	req.Body = body
	response, done, _ := startUploadTestRequest(t, peer, req)
	awaitUploadTest(t, done, "upload capacity refusal without file bytes")
	if response.Code != http.StatusServiceUnavailable {
		t.Fatalf("over-capacity upload = %d: %s", response.Code, response.Body)
	}
	assertAuthError(t, response, "UPLOAD_CAPACITY_UNAVAILABLE")
	var count int64
	if err := app.DB.Model(&FileUploadIntent{}).Count(&count).Error; err != nil || count != maxPendingUploads {
		t.Fatalf("capacity refusal left %d reservations, want %d: %v", count, maxPendingUploads, err)
	}

	for _, upload := range pending {
		upload.cancel()
	}
	for _, upload := range pending {
		awaitUploadTest(t, upload.done, "canceled reserved upload")
	}

	if err := app.DB.Model(&FileUploadIntent{}).Count(&count).Error; err != nil || count != 0 {
		t.Fatalf("canceled uploads left %d reservations, error = %v", count, err)
	}
	requireUploadTestFileCount(t, app, 0)
}

func TestUploadHTTPServerRejectsUnauthorizedBeforeBodyArrives(t *testing.T) {
	app, _ := fileTestApp(t)
	server := httptest.NewServer(app)
	defer server.Close()
	conn, err := net.DialTimeout("tcp", server.Listener.Addr().String(), 2*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	if err := conn.SetDeadline(time.Now().Add(2 * time.Second)); err != nil {
		t.Fatal(err)
	}
	header := "POST /api/core/v1/files HTTP/1.1\r\nHost: localhost\r\nContent-Length: 128\r\nContent-Type: multipart/form-data; boundary=synthetic\r\n\r\n"
	if _, err := io.WriteString(conn, header); err != nil {
		t.Fatal(err)
	}
	response, err := http.ReadResponse(bufio.NewReader(conn), &http.Request{Method: http.MethodPost})
	if err != nil {
		t.Fatalf("server waited for the unauthorized body: %v", err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusUnauthorized || !response.Close {
		t.Fatalf("expected 401 and a closed connection, got %d close=%t", response.StatusCode, response.Close)
	}
}
