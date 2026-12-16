package core

import (
	"bytes"
	"encoding/json"
	"errors"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"
	"time"

	"gorm.io/gorm"
)

func fileTestApp(t *testing.T) (*App, string) {
	t.Helper()
	a := testApp(t)
	bid := mgSeed(t, a)
	var app Application
	if e := a.DB.First(&app, "id = ?", "daily").Error; e != nil {
		t.Fatal(e)
	}
	app.Actions = append(app.Actions, "file.upload", "file.download", "file.metadata.read", "file.metadata.create")
	if e := a.DB.Save(&app).Error; e != nil {
		t.Fatal(e)
	}
	return a, bid
}
func fileTestUpload(t *testing.T, a *App, bid, name, content, previous string, status int) map[string]any {
	t.Helper()
	var b bytes.Buffer
	writer := multipart.NewWriter(&b)
	for k, v := range map[string]string{"brand_id": bid, "module_id": "P1", "application_id": "daily"} {
		if e := writer.WriteField(k, v); e != nil {
			t.Fatal(e)
		}
	}
	if previous != "" {
		_ = writer.WriteField("previous_file_id", previous)
	}
	part, e := writer.CreateFormFile("file", name)
	if e != nil {
		t.Fatal(e)
	}
	_, _ = part.Write([]byte(content))
	_ = writer.Close()
	r := httptest.NewRequest("POST", "/api/core/v1/files", &b)
	r.Header.Set("Content-Type", writer.FormDataContentType())
	r.Header.Set("X-Synthetic-Identity", "admin")
	r.Header.Set("Idempotency-Key", newID())
	w := httptest.NewRecorder()
	a.ServeHTTP(w, r)
	if w.Code != status {
		t.Fatalf("upload status %d want %d: %s", w.Code, status, w.Body.String())
	}
	var result map[string]any
	if e = json.Unmarshal(w.Body.Bytes(), &result); e != nil {
		t.Fatal(e)
	}
	return result
}
func fileGet(t *testing.T, a *App, path, actor string, status int) []byte {
	t.Helper()
	r := httptest.NewRequest("GET", path, nil)
	r.Header.Set("X-Synthetic-Identity", actor)
	w := httptest.NewRecorder()
	a.ServeHTTP(w, r)
	if w.Code != status {
		t.Fatalf("GET %s status %d want %d: %s", path, w.Code, status, w.Body.String())
	}
	return w.Body.Bytes()
}

func TestFilesImmutableVersionsAndIntegrity(t *testing.T) {
	a, bid := fileTestApp(t)
	first := fileTestUpload(t, a, bid, "report.txt", "first", "", 201)
	fid := first["file_id"].(string)
	taskID, hasTaskID := first["task_id"]
	if first["version"].(float64) != 1 || first["storage_key"] != nil || !hasTaskID || taskID != nil {
		t.Fatal("invalid public metadata")
	}
	second := fileTestUpload(t, a, bid, "report.txt", "second", fid, 201)
	if second["version"].(float64) != 2 {
		t.Fatal("version not incremented")
	}
	fileTestUpload(t, a, bid, "report.txt", "stale", fid, 409)
	grant := mgWrite(t, a, "POST", "/files/"+fid+"/access-authorizations", map[string]any{"brand_id": bid, "operation": "DOWNLOAD", "reason": "test"}, 201)
	path := "/api/core/v1/files/" + fid + "/content?brand_id=" + bid + "&authorization_id=" + grant["authorization_id"].(string)
	if string(fileGet(t, a, path, "admin", 200)) != "first" {
		t.Fatal("original evidence overwritten")
	}
	var row FileRecord
	if e := a.DB.First(&row, "id = ?", fid).Error; e != nil {
		t.Fatal(e)
	}
	p, e := a.storagePath(row.StorageKey)
	if e != nil {
		t.Fatal(e)
	}
	if e = os.WriteFile(p, []byte("corrupt"), 0600); e != nil {
		t.Fatal(e)
	}
	fileGet(t, a, path, "admin", 503)
	checkManagementUsage(t, a, "admin", bid, "daily", "P1", "file.upload", "success", 2)
	checkManagementUsage(t, a, "admin", bid, "daily", "P1", "file.download", "success", 1)
}
func TestFilesCrossBrandAndDownloadPermissionRevocation(t *testing.T) {
	a, bid := fileTestApp(t)
	mgAllow(t, a, bid, 1, nil, []string{"file.download", "file.metadata.read"})
	first := fileTestUpload(t, a, bid, "report.txt", "report", "", 201)
	fid := first["file_id"].(string)
	fileGet(t, a, "/api/core/v1/files/"+fid+"/metadata?brand_id=foreign", "user", 404)
	grant := mgRequest(t, a, "POST", "/files/"+fid+"/access-authorizations", "user", newID(), map[string]any{"brand_id": bid, "operation": "DOWNLOAD", "reason": "test"}, 201)
	path := "/api/core/v1/files/" + fid + "/content?brand_id=" + bid + "&authorization_id=" + grant["authorization_id"].(string)
	fileGet(t, a, path, "user", 200)
	fileGet(t, a, path, "admin", 403)
	mgWrite(t, a, "PUT", "/employees/user/brands/"+bid+"/modules/P1", map[string]any{"active": false, "expected_revision": 1, "expected_brand_epoch": 1, "reason": "withdraw"}, 200)
	fileGet(t, a, path, "user", 403)
}
func TestFilesRejectPathsSizeAndInactiveBrand(t *testing.T) {
	a, bid := fileTestApp(t)
	fileTestUpload(t, a, bid, "../escape", "x", "", 422)
	a.Config.MaxFileBytes = 4
	fileTestUpload(t, a, bid, "large", "12345", "", 413)
	mgWrite(t, a, "PATCH", "/brands/"+bid, map[string]any{"status": "INACTIVE", "expected_revision": 2, "reason": "disable"}, 200)
	fileTestUpload(t, a, bid, "small", "123", "", 403)
	if _, e := a.storagePath("../escape"); e == nil {
		t.Fatal("unsafe storage key accepted")
	}
}
func TestFilesMetadataTrustedReferenceAndHashCheck(t *testing.T) {
	a, bid := fileTestApp(t)
	first := fileTestUpload(t, a, bid, "report.txt", "first", "", 201)
	fid := first["file_id"].(string)
	payload := map[string]any{"brand_id": bid, "module_id": "P1", "application_id": "daily", "task_id": nil, "original_name": first["original_name"], "mime_type": first["mime_type"], "size": first["size"], "sha256": first["sha256"], "verified_storage_ref": fid}
	mgWrite(t, a, "POST", "/files/metadata", payload, 201)
	payload["sha256"] = "0000000000000000000000000000000000000000000000000000000000000000"
	mgWrite(t, a, "POST", "/files/metadata", payload, 422)
}

func TestFilesAuthorizationDatabaseFailureRollsBack(t *testing.T) {
	for _, mode := range []string{"issuance", "download"} {
		t.Run(mode, func(t *testing.T) {
			app, brand := fileTestApp(t)
			file := fileTestUpload(t, app, brand, "synthetic.txt", "synthetic content", "", 201)["file_id"].(string)
			path := "/files/" + file + "/access-authorizations"
			body := map[string]any{"brand_id": brand, "operation": "DOWNLOAD", "reason": "synthetic"}
			const key = "synthetic-download-auth"
			var authorizationID string
			if mode != "issuance" {
				authorizationID = mgRequest(t, app, "POST", path, "admin", key, body, 201)["authorization_id"].(string)
			}
			counts := func() [3]int64 {
				t.Helper()
				var rows [3]int64
				for i, query := range []*gorm.DB{
					app.DB.Model(&FileAuthorization{}),
					app.DB.Model(&IdempotencyRecord{}),
					app.DB.Model(&AuditEvent{}).Where("action = ?", "file.download"),
				} {
					if err := query.Count(&rows[i]).Error; err != nil {
						t.Fatal(err)
					}
				}
				return rows
			}
			before := counts()
			method := http.MethodPost
			target := "/api/core/v1" + path
			if mode == "download" {
				method = http.MethodGet
				target = "/api/core/v1/files/" + file + "/content?brand_id=" + brand + "&authorization_id=" + authorizationID
			}
			const callback = "test:file_authorization_dependency"
			table := app.DB.NamingStrategy.TableName("FileAuthorization")
			hits := 0
			injectFault := func(tx *gorm.DB) {
				if tx.Statement.Table == table {
					hits++
					tx.AddError(errors.New("synthetic-private-driver-detail"))
				}
			}
			var err error
			if mode == "issuance" {
				err = app.DB.Callback().Create().Before("gorm:create").Register(callback, injectFault)
			} else {
				err = app.DB.Callback().Query().Before("gorm:query").Register(callback, injectFault)
			}
			if err != nil {
				t.Fatal(err)
			}
			req := httptest.NewRequest(method, target, bytes.NewReader(mustJSON(body)))
			req.Header.Set("X-Synthetic-Identity", "admin")
			req.Header.Set("Idempotency-Key", key)
			response := httptest.NewRecorder()
			app.ServeHTTP(response, req)
			if mode == "issuance" {
				err = app.DB.Callback().Create().Remove(callback)
			} else {
				err = app.DB.Callback().Query().Remove(callback)
			}
			if err != nil {
				t.Fatal(err)
			}
			if hits != 1 || response.Code != http.StatusServiceUnavailable {
				t.Fatalf("expected one fault and 503, got hits=%d status=%d: %s", hits, response.Code, response.Body)
			}
			assertAuthError(t, response, "DEPENDENCY_UNAVAILABLE")
			if after := counts(); after != before {
				t.Fatalf("failed request changed authorization, idempotency or download audit counts: %v -> %v", before, after)
			}
			if mode == "download" {
				if got := string(fileGet(t, app, target, "admin", 200)); got != "synthetic content" {
					t.Fatalf("unexpected download after recovery: %q", got)
				}
				want := before
				want[2]++
				if after := counts(); after != want {
					t.Fatalf("successful download did not create exactly one audit: %v", after)
				}
				return
			}
			retry := mgRequest(t, app, "POST", path, "admin", key, body, 201)
			want := before
			want[0]++
			want[1]++
			replay := mgRequest(t, app, "POST", path, "admin", key, body, 201)
			if replay["authorization_id"] != retry["authorization_id"] || counts() != want {
				t.Fatal("recovery did not preserve same-key authorization replay")
			}
		})
	}
}

func TestFileDownloadAuthorizationReplayKeepsOriginalDeadline(t *testing.T) {
	app, brand := fileTestApp(t)
	file := fileTestUpload(t, app, brand, "synthetic.txt", "synthetic content", "", 201)["file_id"].(string)
	path := "/files/" + file + "/access-authorizations"
	body := map[string]any{"brand_id": brand, "operation": "DOWNLOAD", "reason": "synthetic"}
	const key = "synthetic-download-auth"
	before := now()
	original := mgRequest(t, app, "POST", path, "admin", key, body, 201)
	id := original["authorization_id"].(string)
	expiry, err := time.Parse(time.RFC3339Nano, original["expires_at"].(string))
	if err != nil || expiry.Before(before.Add(60*time.Second)) || expiry.After(now().Add(60*time.Second)) {
		t.Fatalf("first grant did not have a 60-second lifetime: %v, %v", expiry, err)
	}
	content := "/api/core/v1/files/" + file + "/content?brand_id=" + brand + "&authorization_id=" + id

	assertReplay := func() {
		t.Helper()
		replay := mgRequest(t, app, "POST", path, "admin", key, body, 201)
		if len(replay) != len(original) || replay["authorization_id"] != original["authorization_id"] ||
			replay["file_id"] != original["file_id"] || replay["expires_at"] != original["expires_at"] {
			t.Fatalf("replay changed the original result: original=%v replay=%v", original, replay)
		}
	}
	for _, elapsed := range []time.Duration{30 * time.Second, 61 * time.Second} {
		// Shift only the persisted authorization deadline. The immutable
		// idempotency result retains the timestamp returned at issuance.
		effectiveExpiry := now().Add(60*time.Second - elapsed)
		if err := app.DB.Model(&FileAuthorization{}).Where("id = ?", id).Update("expires_at", effectiveExpiry).Error; err != nil {
			t.Fatal(err)
		}
		assertReplay()
		assertReplay()
		var grant FileAuthorization
		if err := app.DB.First(&grant, "id = ?", id).Error; err != nil || !grant.ExpiresAt.Equal(effectiveExpiry) {
			t.Fatalf("replay changed the persisted deadline: grant=%v error=%v", grant.ExpiresAt, err)
		}
		var count int64
		if err := app.DB.Model(&FileAuthorization{}).Count(&count).Error; err != nil || count != 1 {
			t.Fatalf("replay created another grant: count=%d error=%v", count, err)
		}
		if elapsed < 60*time.Second {
			if got := string(fileGet(t, app, content, "admin", 200)); got != "synthetic content" {
				t.Fatalf("valid authorization returned %q", got)
			}
		} else {
			fileGet(t, app, content, "admin", 403)
		}
	}

	changed := map[string]any{"brand_id": brand, "operation": "DOWNLOAD", "reason": "changed"}
	conflict := mgRequest(t, app, "POST", path, "admin", key, changed, 409)
	if conflict["error"].(map[string]any)["code"] != "IDEMPOTENCY_CONFLICT" {
		t.Fatalf("unexpected conflicting payload result: %v", conflict)
	}
	fresh := mgRequest(t, app, "POST", path, "admin", "fresh-download", body, 201)
	var count int64
	if err := app.DB.Model(&FileAuthorization{}).Count(&count).Error; err != nil || count != 2 || fresh["authorization_id"] == id {
		t.Fatalf("new key did not issue exactly one fresh authorization: count=%d error=%v", count, err)
	}
	freshContent := "/api/core/v1/files/" + file + "/content?brand_id=" + brand + "&authorization_id=" + fresh["authorization_id"].(string)
	fileGet(t, app, freshContent, "admin", 200)
	if err := app.DB.Delete(&FileAuthorization{}, "id = ?", id).Error; err != nil {
		t.Fatal(err)
	}
	assertReplay()
	fileGet(t, app, content, "admin", 403)
}
