package core

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

type archiveTestTrust struct {
	actor, revision, credential string
}

func (*archiveTestTrust) Synthetic() bool { return true }
func (trust *archiveTestTrust) AuthenticateWorkload(_ context.Context, service, credential string) error {
	if service != "test-workload" || credential != trust.credential {
		return fail("UNAUTHENTICATED", 401)
	}
	return nil
}
func (trust *archiveTestTrust) ResolveTask(_ context.Context, service string, scope SharedTaskScope) (string, string, error) {
	if service != "test-workload" || !contains([]string{"task-a", "task-b"}, scope.TaskID) {
		return "", "", fail("PERMISSION_DENIED", 403)
	}
	return trust.actor, trust.revision, nil
}

func archiveTestRequest(t *testing.T, a *App, method, path, token string, body io.Reader, headers map[string]string, status int) map[string]any {
	t.Helper()
	req := httptest.NewRequest(method, "/api/core/v1"+path, body)
	req.Header.Set("Authorization", "Bearer "+token)
	for name, value := range headers {
		req.Header.Set(name, value)
	}
	out := httptest.NewRecorder()
	a.ServeHTTP(out, req)
	if out.Code != status {
		t.Fatalf("%s %s: status %d want %d: %s", method, path, out.Code, status, out.Body)
	}
	var result map[string]any
	if err := json.Unmarshal(out.Body.Bytes(), &result); err != nil {
		t.Fatal(err)
	}
	return result
}

func TestServiceArchiveCredentialAndCrossReplicaReadback(t *testing.T) {
	seed := testApp(t)
	brand := mgSeed(t, seed)
	const appID = "p4-legacy-review"
	mgWrite(t, seed, "POST", "/applications", map[string]any{
		"application_id": appID, "module_id": "P4", "name": "review",
		"actions": []string{"file.upload", "file.download", "execute"},
	}, 201)
	mgWrite(t, seed, "PUT", "/brands/"+brand+"/applications/"+appID, map[string]any{
		"module_id": "P4", "enabled": true, "expected_revision": 0, "reason": "fixture",
	}, 200)
	key := make([]byte, 32)
	if _, err := rand.Read(key); err != nil {
		t.Fatal(err)
	}
	vault := &MemoryVault{Values: map[string]string{"fixture-signing-ref": base64.StdEncoding.EncodeToString(key)}}
	c := seed.Config
	c.EnableLocal = false
	c.SharedNASRoot = t.TempDir()
	c.SharedWorkload = &SharedWorkloadConfig{ServiceID: "test-workload", SigningKeyRef: "fixture-signing-ref"}
	one, err := NewApp(c, seed.DB, vault, seed.Identity)
	if err != nil {
		t.Fatal(err)
	}
	two, err := NewApp(c, seed.DB, vault, seed.Identity)
	if err != nil {
		t.Fatal(err)
	}
	trust := &archiveTestTrust{actor: "admin", revision: "revision-1", credential: newID()}
	pt := SharedTaskScope{ModuleID: "P4", BrandID: brand, ApplicationID: appID, TaskID: "task-a"}
	raw, err := json.Marshal(pt)
	if err != nil {
		t.Fatal(err)
	}
	archiveTestRequest(t, one, "POST", "/service-credentials", trust.credential, bytes.NewReader(raw), nil, 503)
	one.SharedTaskTrust, two.SharedTaskTrust = trust, trust
	archiveTestRequest(t, one, "POST", "/service-credentials", newID(), bytes.NewReader(raw), nil, 401)
	issue := func(scope SharedTaskScope) string {
		t.Helper()
		body, err := json.Marshal(scope)
		if err != nil {
			t.Fatal(err)
		}
		return archiveTestRequest(t, one, "POST", "/service-credentials", trust.credential, bytes.NewReader(body), nil, 200)["access_token"].(string)
	}
	token := issue(pt)
	payload, _, _ := strings.Cut(token, ".")
	archiveTestRequest(t, two, "GET", "/service-file-uploads/operation-original", payload+".tampered", nil, nil, 401)
	archiveTestRequest(t, two, "GET", "/service-file-uploads/operation-original", token, nil, nil, 404)
	upload := func(path, auth, role, contents, declared string, status int) map[string]any {
		t.Helper()
		return archiveTestRequest(t, one, "PUT", path, auth, strings.NewReader(contents), map[string]string{
			"Content-Type": "application/octet-stream", "Content-Disposition": "attachment; filename=fixture.xlsx",
			"X-File-Role": role, "X-File-SHA256": textHash(declared), "X-File-Size": strconv.Itoa(len(contents)),
		}, status)
	}
	original := "/service-file-uploads/operation-original"
	result := "/service-file-uploads/operation-result"
	content := original + "/content"
	upload(original, token, "original", "invalid", "fixture", 422)
	archiveTestRequest(t, two, "GET", original, token, nil, nil, 404)
	first := upload(original, token, "original", "input", "input", 201)
	replayed := upload(original, token, "original", "input", "input", 200)
	upload(original, token, "original", "new", "new", 409)
	second := upload(result, token, "result", "output", "output", 201)
	seen := archiveTestRequest(t, two, "GET", original, token, nil, nil, 200)
	if seen["file_id"] != first["file_id"] || first["file_id"] != replayed["file_id"] ||
		second["file_id"] == first["file_id"] || seen["sha256"] != textHash("input") {
		t.Fatal("receipt, digest or file ID diverged")
	}
	req := httptest.NewRequest("GET", "/api/core/v1"+content, nil)
	req.Header.Set("Authorization", "Bearer "+token)
	out := httptest.NewRecorder()
	two.ServeHTTP(out, req)
	if out.Code != 200 || out.Body.String() != "input" || out.Header().Get("Content-Type") != "application/octet-stream" ||
		out.Header().Get("Content-Length") != "5" || out.Header().Get("X-File-SHA256") != textHash("input") ||
		out.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("unexpected original readback: status=%d headers=%v body=%s", out.Code, out.Header(), out.Body)
	}
	archiveTestRequest(t, two, "GET", result+"/content", token, nil, nil, 404)
	archiveTestRequest(t, two, "GET", "/service-file-uploads/"+first["file_id"].(string)+"/content", token, nil, nil, 404)
	archiveTestRequest(t, two, "GET", content+"?file_role=result", token, nil, nil, 422)
	for content, metadata := range map[string]map[string]any{"input": first, "output": second} {
		fid := metadata["file_id"].(string)
		grant := mgWrite(t, two, "POST", "/files/"+fid+"/access-authorizations", map[string]any{
			"brand_id": brand, "operation": "DOWNLOAD", "reason": "fixture",
		}, 201)
		path := "/api/core/v1/files/" + fid + "/content?brand_id=" + brand + "&authorization_id=" + grant["authorization_id"].(string)
		if observed := fileGet(t, two, path, "admin", 200); textHash(string(observed)) != textHash(content) {
			t.Fatal("other replica returned different content")
		}
	}
	otherTask := pt
	otherTask.TaskID = "task-b"
	otherToken := issue(otherTask)
	archiveTestRequest(t, two, "GET", original, otherToken, nil, nil, 404)
	archiveTestRequest(t, two, "GET", content, otherToken, nil, nil, 404)
	upload(original, otherToken, "original", "input", "input", 409)
	claim := sharedCredential{Audience: sharedCredentialAudience, ServiceID: c.SharedWorkload.ServiceID,
		Scope: pt, EmployeeID: trust.actor, BindingRevision: trust.revision, ExpiresAt: now().Add(-time.Second).Unix()}
	raw, _ = json.Marshal(claim)
	expired := base64.RawURLEncoding.EncodeToString(raw)
	archiveTestRequest(t, two, "GET", original, expired+"."+signSharedCredential(key, expired), nil, nil, 401)
	archiveTestRequest(t, two, "GET", content, expired+"."+signSharedCredential(key, expired), nil, nil, 401)
	trust.revision = "revision-2"
	archiveTestRequest(t, two, "GET", original, token, nil, nil, 403)
	currentToken := issue(pt)
	archiveTestRequest(t, two, "GET", original, currentToken, nil, nil, 200)
	var source FileRecord
	if err := seed.DB.First(&source, "id = ?", first["file_id"]).Error; err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(c.SharedNASRoot, source.StorageKey), []byte("wrong"), 0600); err != nil {
		t.Fatal(err)
	}
	damage := archiveTestRequest(t, two, "GET", content, currentToken, nil, nil, 503)
	if damage["error"].(map[string]any)["code"] != "FILE_INTEGRITY_ERROR" {
		t.Fatal("original read accepted damaged bytes", damage)
	}
	mgWrite(t, seed, "PATCH", "/applications/"+appID, map[string]any{
		"actions": []string{"file.upload", "file.download"}, "expected_revision": 1, "reason": "fixture",
	}, 200)
	archiveTestRequest(t, two, "GET", content, currentToken, nil, nil, 403)
	var files int64
	if err := seed.DB.Model(&FileRecord{}).Count(&files).Error; err != nil || files != 2 {
		t.Fatalf("file rows = %d, err=%v", files, err)
	}
	var intents int64
	if err := seed.DB.Model(&FileUploadIntent{}).Count(&intents).Error; err != nil || intents != 0 {
		t.Fatalf("upload intents = %d, err=%v", intents, err)
	}
}

func TestServiceArchiveProductionAdapterRejectsLocalDirectory(t *testing.T) {
	_, err := openSharedNAS(Config{Mode: "production", SharedNASRoot: t.TempDir()})
	if err == nil {
		t.Fatal("local directory accepted as a production NAS mount")
	}
}

func TestSharedP1CredentialOnlyReadsItsApprovedReport(t *testing.T) {
	seed := testApp(t)
	brand := mgSeed(t, seed)
	mgWrite(t, seed, "PATCH", "/applications/daily", map[string]any{
		"expected_revision": 1, "actions": []string{"view", "execute", "dictionary.read"}, "reason": "fixture",
	}, 200)
	if err := MigrateFieldDictionary(seed.DB); err != nil {
		t.Fatal(err)
	}
	sourceBytes, err := json.Marshal(dictionaryTestCatalog())
	if err != nil {
		t.Fatal(err)
	}
	source := dictionaryTestConfig(t, sourceBytes, map[string]string{brand: "Catalog A"})
	if _, err := ImportFieldDictionary(seed.DB, "admin", "version-1", *source); err != nil {
		t.Fatal(err)
	}
	if _, err := PublishFieldDictionary(seed.DB, "admin", "version-1", "", "fixture"); err != nil {
		t.Fatal(err)
	}
	key := make([]byte, 32)
	if _, err := rand.Read(key); err != nil {
		t.Fatal(err)
	}
	c := seed.Config
	c.FieldDictionary = &FieldDictionaryConfig{Storage: "postgresql"}
	c.SharedWorkload = &SharedWorkloadConfig{ServiceID: "test-workload", SigningKeyRef: "fixture-signing-ref"}
	vault := &MemoryVault{Values: map[string]string{c.SharedWorkload.SigningKeyRef: base64.StdEncoding.EncodeToString(key)}}
	a, err := NewApp(c, seed.DB, vault, seed.Identity)
	if err != nil {
		t.Fatal(err)
	}
	trust := &archiveTestTrust{actor: "admin", revision: "revision-1", credential: newID()}
	a.SharedTaskTrust = trust
	issued := func(report string) string {
		t.Helper()
		scope := SharedTaskScope{ModuleID: "P1", BrandID: brand, ApplicationID: "daily", TaskID: "task-a", Report: report}
		raw, err := json.Marshal(scope)
		if err != nil {
			t.Fatal(err)
		}
		return archiveTestRequest(t, a, "POST", "/service-credentials", trust.credential, bytes.NewReader(raw), nil, 200)["access_token"].(string)
	}
	weekly := issued("Weekly")
	daily := issued("Daily")
	path := "/brands/" + brand + "/field-dictionary?application_id=daily"
	archiveTestRequest(t, a, "GET", path, weekly, nil, nil, 403)
	archiveTestRequest(t, a, "GET", path+"&report=Daily", weekly, nil, nil, 403)
	archiveTestRequest(t, a, "GET", path+"&report=Weekly&report=Daily", weekly, nil, nil, 422)
	view := archiveTestRequest(t, a, "GET", path+"&report=Weekly&catalog_version=version-1", weekly, nil, nil, 200)
	if view["catalog_version"] != "version-1" || view["catalog_sha256"] != source.CatalogSHA256 || len(view["mappings"].([]any)) != 1 {
		t.Fatal("unexpected version or confirmed mapping")
	}
	view = archiveTestRequest(t, a, "GET", path+"&report=Daily", daily, nil, nil, 200)
	if len(view["mappings"].([]any)) != 0 {
		t.Fatal("P1 task saw a draft")
	}
	trust.revision = "revoked"
	archiveTestRequest(t, a, "GET", path+"&report=Weekly", weekly, nil, nil, 403)
}

func reopenTaskFiles(t *testing.T, f p4RegisteredFixture, change string) p4RegisteredFixture {
	t.Helper()
	cfg := f.a.Config.withReviewSnapshot()
	switch change {
	case "shop":
		cfg.SharedWorkload.ReviewRegistrations[0].ShopID = "next-shop"
	case "missing":
		cfg.SharedWorkload.ReviewRegistrations = nil
	case "disabled":
		cfg.PortableReviewSessions = false
		cfg.PortableReviewClosureScopes = nil
		cfg.SharedWorkload.ReviewRegistrations = nil
		if f.app == "document-price-audit" {
			cfg.SharedWorkload.ReviewPilots = nil
		}
	case "expired", "revoked", "wrong-owner", "wrong-service":
		changes := map[string]any{"revoked": true}
		switch change {
		case "expired":
			changes = map[string]any{"expires_at": now().Add(-time.Minute)}
		case "wrong-owner":
			changes = map[string]any{"employee_id": "admin"}
		case "wrong-service":
			changes = map[string]any{"service_id": "other"}
		}
		update := f.a.DB.Model(&serviceTaskBinding{}).Where("brand_id = ?", f.brand).Updates(changes)
		if update.Error != nil || update.RowsAffected != 1 {
			t.Fatal("missing test binding", update.Error)
		}
	}
	next, err := NewApp(cfg, f.a.DB, f.a.Vault, f.a.Identity)
	if err != nil {
		t.Fatal(err)
	}
	f.a = next
	return f
}

func taskFileRequest(t *testing.T, f p4RegisteredFixture, method, path string, body []byte, headers map[string]string, want int) []byte {
	t.Helper()
	r := httptest.NewRequest(method, "/api/core/v1"+path, bytes.NewReader(body))
	r.AddCookie(&http.Cookie{Name: sessionCookie, Value: f.login})
	r.AddCookie(&http.Cookie{Name: csrfCookie, Value: "synthetic-csrf"})
	r.Header.Set("Origin", f.a.Config.PublicOrigin)
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("X-CSRF-Token", "synthetic-csrf")
	for k, v := range headers {
		r.Header.Set(k, v)
	}
	w := httptest.NewRecorder()
	f.a.ServeHTTP(w, r)
	if w.Code != want {
		t.Errorf("%s %s status %d want %d", method, path, w.Code, want)
	}
	return w.Body.Bytes()
}

func TestFilesTrustedTaskDownload(t *testing.T) {
	receiptHeaders := func() map[string]string {
		id := newID()
		return map[string]string{
			"Operation-Id":    id[:8] + "-" + id[8:12] + "-4" + id[13:16] + "-a" + id[17:20] + "-" + id[20:],
			"Idempotency-Key": newID(),
		}
	}
	for _, change := range []string{"shop", "missing", "disabled", "expired", "revoked", "wrong-owner", "wrong-service", "view-only"} {
		t.Run(change, func(t *testing.T) {
			f := newP4RegisteredFixtureAt(t, "coupon", "prior-shop")
			task := newID()
			f.send(t, "POST", f.workspacePath(), "", f.workspace, f.source(task), 201)
			f.prepareOriginal(t, task)
			scope := SharedTaskScope{ModuleID: "P4", BrandID: f.brand, ApplicationID: f.app, TaskID: task}
			token := f.send(t, "POST", "/service-credentials", "", f.workload, scope, 200)["access_token"].(string)
			receipt := archiveTestRequest(t, f.a, "GET", "/service-file-uploads/original-"+task, token, nil, nil, 200)
			base := "/files/" + mapString(receipt, "file_id")
			var app Application
			var grant Grant
			if err := f.a.DB.First(&app, "id = ?", f.app).Error; err != nil {
				t.Fatal(err)
			}
			if err := f.a.DB.First(&grant, "employee_id = ? AND brand_id = ? AND application_id = ?", "user", f.brand, f.app).Error; err != nil {
				t.Fatal(err)
			}
			app.Actions = append(app.Actions, "file.metadata.read", "file.metadata.create")
			grant.Actions = append(grant.Actions, "file.metadata.read", "file.metadata.create")
			admin := f
			if change == "view-only" {
				// Shared employee uploads and grant changes use the same protected profile.
				cfg := f.a.Config
				cfg.OperationReceipts, cfg.OperationReceiptUploads = true, true
				var err error
				f.a, err = NewApp(cfg, f.a.DB, f.a.Vault, f.a.Identity)
				if err != nil {
					t.Fatal(err)
				}
				admin.a = f.a
				// Split task visibility from ordinary file access before issuing the ticket.
				admin.login = portableTestProof(t)
				if err := f.a.DB.Create(&LoginSession{SessionHash: textHash(admin.login), CSRFHash: textHash("synthetic-csrf"), EmployeeID: "admin", Active: true, ExpiresAt: now().Add(time.Hour)}).Error; err != nil {
					t.Fatal(err)
				}
				grant.Actions = []string{"view"}
			}
			if err := f.a.DB.Save(&app).Error; err != nil {
				t.Fatal(err)
			}
			if err := f.a.DB.Save(&grant).Error; err != nil {
				t.Fatal(err)
			}
			if change == "view-only" {
				var user Employee
				if err := f.a.DB.First(&user, "id = ?", "user").Error; err != nil {
					t.Fatal(err)
				}
				create := receiptHeaders()
				taskFileRequest(t, admin, "POST", "/employees/user/grants", mustJSON(map[string]any{
					"brand_id": f.brand, "module_id": "P4", "application_id": f.app, "expected_revision": user.Revision,
					"actions":   []string{"execute", "file.upload", "file.download", "file.metadata.read", "file.metadata.create"},
					"starts_at": syntheticGrantStart(), "reason": "retain ordinary file permissions",
				}), create, 201)
				taskFileRequest(t, admin, "PUT", "/operations/"+create["Operation-Id"]+"/acknowledgement", mustJSON(map[string]string{"mode": "OBJECT_VERIFIED"}), nil, 200)
			}
			metadata := base + "/metadata?brand_id=" + f.brand
			registration := mustJSON(fileRegistration{BrandID: f.brand, ModuleID: "P4", ApplicationID: f.app, TaskID: &task, Name: mapString(receipt, "original_name"), Mime: "application/octet-stream", Size: int64(len(task)), SHA256: textHash(task), StorageRef: mapString(receipt, "file_id")})
			taskFileRequest(t, f, "GET", metadata, nil, nil, 200)
			taskFileRequest(t, f, "POST", "/files/metadata", registration, nil, 201)
			req := mustJSON(map[string]any{"brand_id": f.brand, "operation": "DOWNLOAD", "reason": "synthetic download"})
			headers := map[string]string{"Idempotency-Key": newID()}
			path := base + "/access-authorizations"
			var issued map[string]any
			if json.Unmarshal(taskFileRequest(t, f, "POST", path, req, headers, 201), &issued) != nil || mapString(issued, "authorization_id") == "" {
				t.Fatal("missing download authorization")
			}
			content := base + "/content?brand_id=" + f.brand + "&authorization_id=" + mapString(issued, "authorization_id")
			if string(taskFileRequest(t, f, "GET", content, nil, nil, 200)) != task {
				t.Fatal("wrong original")
			}
			if change == "view-only" {
				taskFileRequest(t, admin, "GET", metadata, nil, nil, 404)
				taskFileRequest(t, admin, "GET", content, nil, nil, 404)
				taskFileRequest(t, admin, "POST", path, req, map[string]string{"Idempotency-Key": newID()}, 404)
				taskFileRequest(t, f, "GET", base+"/metadata?brand_id=another", nil, nil, 404)
				upload := func(previous string, want int) []byte {
					t.Helper()
					var body strings.Builder
					for _, field := range [][2]string{{"brand_id", f.brand}, {"module_id", "P4"}, {"application_id", f.app}, {"previous_file_id", previous}} {
						if field[1] != "" {
							body.WriteString(uploadFilePart(`Content-Disposition: form-data; name="`+field[0]+`"`) + field[1] + "\r\n")
						}
					}
					body.WriteString(uploadFilePart(`Content-Disposition: form-data; name="file"; filename="`+mapString(receipt, "original_name")+`"`) + "ordinary" + uploadFileEnd())
					h := receiptHeaders()
					h["Content-Type"] = "multipart/form-data; boundary=" + testReceiptUploadBoundary
					return taskFileRequest(t, f, "POST", "/files", []byte(body.String()), h, want)
				}
				upload(mapString(receipt, "file_id"), 404)
				taskFileRequest(t, admin, "POST", "/employees/user/grants/"+grant.ID+"/revoke", mustJSON(map[string]any{
					"brand_id": f.brand, "expected_revision": grant.Revision, "reason": "revoke only task view",
				}), receiptHeaders(), 200)
				f = reopenTaskFiles(t, f, "")
				var live FileAuthorization
				if err := f.a.DB.First(&live, "id = ?", mapString(issued, "authorization_id")).Error; err != nil ||
					live.EmployeeID != "user" || live.FileID != mapString(receipt, "file_id") || !live.ExpiresAt.After(now()) {
					t.Fatal("old ticket must still be valid when task view is revoked", err)
				}
				checkTickets := unchangedRows[FileAuthorization](t, f.a)
				if string(taskFileRequest(t, f, "GET", content, nil, nil, 403)) == task {
					t.Fatal("revoked task view exposed the original")
				}
				taskFileRequest(t, f, "GET", metadata, nil, nil, 403)
				taskFileRequest(t, f, "POST", "/files/metadata", registration, nil, 403)
				taskFileRequest(t, f, "POST", path, req, headers, 403)
				taskFileRequest(t, f, "POST", path, req, map[string]string{"Idempotency-Key": newID()}, 403)
				checkTickets()
				var ordinary, ticket map[string]any
				if json.Unmarshal(upload("", 201), &ordinary) != nil || mapString(ordinary, "file_id") == "" {
					t.Fatal("ordinary file was not created")
				}
				other := "/files/" + mapString(ordinary, "file_id")
				taskFileRequest(t, f, "GET", other+"/metadata?brand_id="+f.brand, nil, nil, 200)
				if json.Unmarshal(taskFileRequest(t, f, "POST", other+"/access-authorizations", req, map[string]string{"Idempotency-Key": newID()}, 201), &ticket) != nil || mapString(ticket, "authorization_id") == "" {
					t.Fatal("ordinary download was not authorized")
				}
				url := other + "/content?brand_id=" + f.brand + "&authorization_id=" + mapString(ticket, "authorization_id")
				if string(taskFileRequest(t, f, "GET", url, nil, nil, 200)) != "ordinary" {
					t.Fatal("revoking task view impaired ordinary file access")
				}
				return
			}
			f = reopenTaskFiles(t, f, change)
			taskFileRequest(t, f, "GET", metadata, nil, nil, 404)
			taskFileRequest(t, f, "POST", "/files/metadata", registration, nil, 404)
			if string(taskFileRequest(t, f, "GET", content, nil, nil, 404)) == task {
				t.Error("prior download authorization exposed original")
			}
			taskFileRequest(t, f, "POST", path, req, headers, 404)
			taskFileRequest(t, f, "POST", path, req, map[string]string{"Idempotency-Key": newID()}, 404)
		})
	}
}

func TestFilesTrustedTaskParts(t *testing.T) {
	for _, tool := range []string{"export", "document"} {
		t.Run(tool+"/private-scope", func(t *testing.T) {
			f := newP4RegisteredFixtureAt(t, tool, "prior-shop")
			task := newID()
			f.send(t, "POST", f.workspacePath(), "", f.workspace, f.source(task), 201)
			f.prepareOriginal(t, task)
			list := func() []byte {
				t.Helper()
				response := archiveTestRequest(t, f.a, "GET", f.workspacePath()+"?employee_id=user", f.workspace, nil, nil, 200)
				items := response["items"].([]any)
				if len(items) != 1 || items[0].(map[string]any)["task_id"] != task || response["next_cursor"] != nil {
					t.Fatal("expected the original task exactly once")
				}
				return mustJSON(response)
			}
			before := list()
			path, headers := archivePrivateTaskPart(t, f, task)
			parts := strings.Split(path, "/")
			if len(parts) != 5 || parts[2] != task || !validID(parts[3]) || len(headers) != 1 {
				t.Fatal("invalid part receipt")
			}
			id := parts[3]
			f = reopenTaskFiles(t, f, "")
			if string(taskFileRequest(t, f, "GET", path, nil, headers, 200)) != task {
				t.Fatal("part not recovered by its original owner")
			}
			admin := f
			admin.login = portableTestProof(t)
			if err := f.a.DB.Create(&LoginSession{SessionHash: textHash(admin.login), CSRFHash: textHash("synthetic-csrf"), EmployeeID: "admin", Active: true, ExpiresAt: now().Add(time.Hour)}).Error; err != nil {
				t.Fatal(err)
			}
			taskFileRequest(t, admin, "GET", "/me", nil, nil, 200)
			guest := f
			guest.login = ""
			taskFileRequest(t, guest, "GET", path, nil, headers, 401)
			taskFileRequest(t, admin, "GET", path, nil, headers, 404)
			taskFileRequest(t, f, "GET", strings.Replace(path, "/"+task+"/", "/"+newID()+"/", 1), nil, headers, 404)
			taskFileRequest(t, f, "GET", strings.Replace(path, "brand_id="+f.brand, "brand_id=another-brand", 1), nil, headers, 404)
			listed := list()
			if !bytes.Equal(before, listed) || bytes.Contains(listed, []byte(id)) {
				t.Fatal("private part changed the task listing")
			}
			for header, operation := range headers {
				prefix, ok := strings.CutSuffix(operation, textHash(task))
				if !ok || bytes.Contains(listed, []byte(operation)) {
					t.Fatal("private operation missing or visible in the listing")
				}
				taskFileRequest(t, f, "GET", path, nil, map[string]string{header: prefix + textHash("wrong-operation")}, 404)
			}
			checkTickets := unchangedRows[FileAuthorization](t, f.a)
			base := "/files/" + id
			for _, actor := range []p4RegisteredFixture{f, admin} {
				taskFileRequest(t, actor, "GET", base+"/metadata?brand_id="+f.brand, nil, headers, 404)
				taskFileRequest(t, actor, "GET", base+"/content?brand_id="+f.brand, nil, headers, 404)
				taskFileRequest(t, actor, "POST", base+"/access-authorizations", mustJSON(map[string]any{
					"brand_id": f.brand, "operation": "DOWNLOAD", "reason": "private part",
				}), map[string]string{"Idempotency-Key": newID()}, 404)
			}
			checkTickets()
			var count int64
			if err := f.a.DB.Model(&FileRecord{}).Where("id = ?", id).Count(&count).Error; err != nil || count != 0 {
				t.Fatal("part registered as a generic file", err)
			}
		})
		if !basePlatformDelivery {
			t.Run(tool+"/standalone", func(t *testing.T) {
				f := reopenTaskFiles(t, newP4RegisteredFixtureAt(t, tool, "prior-shop"), "disabled")
				task := newID()
				s := workspaceScope{service: f.a.Config.SharedWorkload.ServiceID, module: "P4", app: f.app, brand: f.brand}
				// The standalone archive predates task dispatch. Load its two existing
				// ownership records without enrolling a device or opening a workspace.
				parent := serviceTaskWorkspace{TaskID: task, EmployeeID: "user", TaskKey: s.key("task", task), OwnerKey: s.key("request", "user", task), EmployeeScope: s.key("employee", "user"), CreationNonce: newID(), IdempotencyKey: task, RequestSHA256: textHash(task), Revision: 1, Summary: "{}", Payload: "{}"}
				if err := f.a.DB.Create(&parent).Error; err != nil {
					t.Fatal(err)
				}
				expiry := now().Add(time.Hour)
				binding := serviceTaskBinding{ID: bindingID(s.service, task), ServiceID: s.service, EmployeeID: "user", Revision: 1, ExpiresAt: &expiry, SharedTaskScope: SharedTaskScope{ModuleID: "P4", BrandID: f.brand, ApplicationID: f.app, TaskID: task}}
				if err := f.a.DB.Create(&binding).Error; err != nil {
					t.Fatal(err)
				}
				path, headers := archivePrivateTaskPart(t, f, task)
				f.send(t, "POST", "/service-credentials", "", f.workload, binding.SharedTaskScope, 403)
				var grant Grant
				if err := f.a.DB.First(&grant, "employee_id = ? AND brand_id = ? AND application_id = ?", "user", f.brand, f.app).Error; err != nil {
					t.Fatal(err)
				}
				grant.Actions = append(grant.Actions[:0], "view")
				if err := f.a.DB.Save(&grant).Error; err != nil {
					t.Fatal(err)
				}
				if string(taskFileRequest(t, f, "GET", path, nil, headers, 200)) != task {
					t.Fatal("independent part missing")
				}
				for _, field := range []string{"payload", "summary"} {
					if err := f.a.DB.Model(&parent).Update(field, `{"unexpected":true}`).Error; err != nil {
						t.Fatal(err)
					}
					taskFileRequest(t, f, "GET", path, nil, headers, 404)
					if err := f.a.DB.Model(&parent).Update(field, "{}").Error; err != nil {
						t.Fatal(err)
					}
				}
				if err := f.a.DB.Model(&binding).Update("execution_id", "another-assignment").Error; err != nil {
					t.Fatal(err)
				}
				taskFileRequest(t, f, "GET", path, nil, headers, 404)
				if err := f.a.DB.Model(&binding).Update("execution_id", "").Error; err != nil {
					t.Fatal(err)
				}
				taskFileRequest(t, f, "GET", path, nil, headers, 200)
				if err := f.a.DB.Model(&binding).Update("revoked", true).Error; err != nil {
					t.Fatal(err)
				}
				taskFileRequest(t, f, "GET", path, nil, headers, 404)
			})
		}
		for _, change := range []string{"shop", "missing", "disabled", "expired", "revoked", "wrong-owner"} {
			t.Run(tool+"/"+change, func(t *testing.T) {
				f := newP4RegisteredFixtureAt(t, tool, "prior-shop")
				task := newID()
				f.send(t, "POST", f.workspacePath(), "", f.workspace, f.source(task), 201)
				f.prepareOriginal(t, task)
				path, headers := archivePrivateTaskPart(t, f, task)
				if string(taskFileRequest(t, f, "GET", path, nil, headers, 200)) != task {
					t.Fatal("wrong task part")
				}
				f = reopenTaskFiles(t, f, change)
				want := 404
				if tool == "export" && (change == "missing" || basePlatformDelivery && change == "disabled") {
					want = 403
				}
				if string(taskFileRequest(t, f, "GET", path, nil, headers, want)) == task {
					t.Error("prior task part exposed")
				}
			})
		}
	}
}

func archivePrivateTaskPart(t *testing.T, f p4RegisteredFixture, task string) (string, map[string]string) {
	t.Helper()
	scope := SharedTaskScope{ModuleID: "P4", BrandID: f.brand, ApplicationID: f.app, TaskID: task}
	policy, path, name := exportParts, "/export-evidence/", "evidence-000001.json.part"
	if f.app == "document-price-audit" {
		policy, path, name = documentPDFParts, "/document-pdf/", "source-"+textHash(task)+"-001.pdf.part"
	}
	operation := policy.prefix + textHash(task)
	if !f.a.Config.PortableReviewSessions {
		// These records predate registration. No token or new upload is needed.
		s := workspaceScope{service: f.a.Config.SharedWorkload.ServiceID, module: "P4", app: f.app, brand: f.brand}
		id := newID()
		input := serviceArchiveInput{Scope: scope, Role: "evidence", Filename: name, Size: int64(len(task)), SHA256: textHash(task)}
		receipt := IdempotencyRecord{KeyHash: digest([]any{"service", s.service, serviceArchiveScope, operation}), RequestHash: digest(input), Response: string(mustJSON(serviceArchiveReceipt{input, id})), Owner: newID(), CreatedAt: now()}
		part := serviceTaskWorkspace{TaskKey: s.key("evidence-part", task, operation), OwnerKey: s.key("evidence-file", id), EmployeeScope: s.key("evidence-owner", task, "user"), CreationNonce: newID(), TaskID: task, EmployeeID: "user", IdempotencyKey: operation, RequestSHA256: input.SHA256, Revision: 1, Summary: "{}", Payload: workspaceJSON(strconv.Quote(base64.StdEncoding.EncodeToString([]byte(task))))}
		if err := f.a.DB.Create(&receipt).Error; err != nil {
			t.Fatal(err)
		}
		if err := f.a.DB.Create(&part).Error; err != nil {
			t.Fatal(err)
		}
		return path + task + "/" + id + "/content?brand_id=" + f.brand, map[string]string{policy.operationHeader: operation}
	}
	token := f.send(t, "POST", "/service-credentials", "", f.workload, scope, 200)["access_token"].(string)
	headers := map[string]string{"Content-Disposition": "attachment; filename=" + name, "Content-Type": "application/octet-stream", "X-File-Size": strconv.Itoa(len(task)), "X-File-SHA256": textHash(task), "X-File-Role": "evidence"}
	receipt := archiveTestRequest(t, f.a, "PUT", "/service-file-uploads/"+operation, token, strings.NewReader(task), headers, 201)
	return path + task + "/" + mapString(receipt, "file_id") + "/content?brand_id=" + f.brand, map[string]string{policy.operationHeader: operation}
}
