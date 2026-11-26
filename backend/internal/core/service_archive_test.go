package core

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"io"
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
	const appID = "p4-biore-review"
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
