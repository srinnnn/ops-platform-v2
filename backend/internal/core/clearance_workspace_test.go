package core

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"mime/multipart"
	"net/http/httptest"
	"testing"
)

func TestClearanceWorkspaceIsolationAndReceipt(t *testing.T) {
	seed := seedBioreApp(t, "view", "execute")
	brands := []string{anfToolkitBrand, hcoToolkitBrand}
	actions := []string{"view", "execute"}
	mgWrite(t, seed, "POST", "/applications", map[string]any{
		"application_id": clearanceWorkspaceApplication, "module_id": "P3",
		"name": "Clearance test", "actions": actions,
	}, 201)
	for index, brand := range brands {
		if err := seed.DB.Create(&Brand{ID: brand, Name: brand, Status: "ACTIVE", Epoch: 1, Revision: 1}).Error; err != nil {
			t.Fatal(err)
		}
		mgWrite(t, seed, "PUT", "/brands/"+brand+"/applications/"+clearanceWorkspaceApplication,
			map[string]any{"module_id": "P3", "enabled": true, "expected_revision": 0, "reason": "fixture"}, 200)
		mgWrite(t, seed, "PUT", "/employees/user/brands/"+brand,
			map[string]any{"active": true, "expected_revision": 0, "expected_brand_epoch": 1, "reason": "fixture"}, 200)
		mgWrite(t, seed, "PUT", "/employees/user/brands/"+brand+"/modules/P3",
			map[string]any{"active": true, "expected_revision": 0, "expected_brand_epoch": 1, "reason": "fixture"}, 200)
		mgWrite(t, seed, "POST", "/employees/user/grants", map[string]any{
			"brand_id": brand, "module_id": "P3", "application_id": clearanceWorkspaceApplication,
			"actions": actions, "expected_revision": index + 1, "reason": "fixture",
		}, 201)
	}
	for _, migrate := range []func() error{
		func() error { return MigrateTaskBindings(seed.DB) },
		func() error { return MigrateTaskWorkspaces(seed.DB) },
	} {
		if err := migrate(); err != nil {
			t.Fatal(err)
		}
	}
	scopes := []TaskWorkspaceScope{
		{ModuleID: "P3", ApplicationID: clearanceWorkspaceApplication, BrandID: brands[0], VerifierRef: "fixture-clearance-one"},
		{ModuleID: "P3", ApplicationID: clearanceWorkspaceApplication, BrandID: brands[1], VerifierRef: "fixture-clearance-two"},
	}
	config := seed.Config
	config.EnableLocal = false
	config.SharedWorkload = &SharedWorkloadConfig{
		ServiceID: "fixture-clearance", VerifierRef: "fixture-verify", SigningKeyRef: "fixture-sign",
		WorkspaceScopes: scopes,
	}
	token := func(value byte) string { return base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{value}, 32)) }
	vault := &MemoryVault{Values: map[string]string{
		"fixture-verify": textHash(token(1)), "fixture-clearance-one": textHash(token(2)), "fixture-clearance-two": textHash(token(3)),
	}}
	app, err := NewApp(config, seed.DB, vault, seed.Identity)
	if err != nil {
		t.Fatal(err)
	}
	path := func(brand string) string {
		return "/service-task-workspaces/P3/" + clearanceWorkspaceApplication + "/" + brand + "/tasks"
	}
	create := func(owner string) *bytes.Reader {
		payload, _ := json.Marshal(createWorkspaceRequest{
			TaskID: "clearance-test-task", EmployeeID: owner, IdempotencyKey: "freeze-test",
			RequestSHA256: textHash("frozen preview fixture"),
			Payload:       json.RawMessage("{\"state\":\"FROZEN\"}"),
			Summary:       json.RawMessage("{\"state\":\"FROZEN\"}"),
		})
		return bytes.NewReader(payload)
	}
	archiveTestRequest(t, app, "POST", path(brands[0]), token(1), create("user"), nil, 401)
	archiveTestRequest(t, app, "POST", path(brands[1]), token(2), create("user"), nil, 403)
	archiveTestRequest(t, app, "POST", path(brands[0]), token(2), create("other-employee"), nil, 403)
	created := archiveTestRequest(t, app, "POST", path(brands[0]), token(2), create("user"), nil, 201)
	replayed := archiveTestRequest(t, app, "POST", path(brands[0]), token(2), create("user"), nil, 200)
	if created["revision"] != float64(1) || replayed["revision"] != created["revision"] {
		t.Fatal("replay must preserve frozen revision")
	}
	ref := path(brands[0]) + "/clearance-test-task"
	receipt := "{\"expected_revision\":1,\"payload\":{\"state\":\"SIMULATED\",\"writes_performed\":0},\"summary\":{\"state\":\"SIMULATED\"}}"
	archiveTestRequest(t, app, "PUT", ref, token(2), bytes.NewBufferString(receipt), nil, 200)
	archiveTestRequest(t, app, "PUT", ref, token(2), bytes.NewBufferString(receipt), nil, 409)
	read := archiveTestRequest(t, app, "GET", ref, token(2), nil, nil, 200)
	payload, ok := read["payload"].(map[string]any)
	if !ok || payload["state"] != "SIMULATED" || payload["writes_performed"] != float64(0) || read["revision"] != float64(2) {
		t.Fatalf("wrong recorded receipt: %v", read)
	}
}

func TestClearanceSyntheticLargeOriginalThroughCore(t *testing.T) {
	a := seedBioreApp(t, "view", "execute")
	a.Config.MaxFileBytes = 20 << 20
	brand := anfToolkitBrand
	if err := a.DB.Create(&Brand{ID: brand, Name: "fixture", Status: "ACTIVE", Epoch: 1, Revision: 1}).Error; err != nil {
		t.Fatal(err)
	}
	actions := []string{"view", "file.upload", "file.metadata.read", "file.download"}
	mgWrite(t, a, "POST", "/applications", map[string]any{"application_id": clearanceWorkspaceApplication, "module_id": "P3", "name": "fixture", "actions": actions}, 201)
	mgWrite(t, a, "PUT", "/brands/"+brand+"/applications/"+clearanceWorkspaceApplication, map[string]any{"module_id": "P3", "enabled": true, "expected_revision": 0, "reason": "fixture"}, 200)
	mgWrite(t, a, "PUT", "/employees/user/brands/"+brand, map[string]any{"active": true, "expected_revision": 0, "expected_brand_epoch": 1, "reason": "fixture"}, 200)
	mgWrite(t, a, "PUT", "/employees/user/brands/"+brand+"/modules/P3", map[string]any{"active": true, "expected_revision": 0, "expected_brand_epoch": 1, "reason": "fixture"}, 200)
	mgWrite(t, a, "POST", "/employees/user/grants", map[string]any{"brand_id": brand, "module_id": "P3", "application_id": clearanceWorkspaceApplication, "actions": actions, "expected_revision": 1, "reason": "fixture"}, 201)
	content := bytes.Repeat([]byte("fixture-"), 1751751)
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	for key, value := range map[string]string{"brand_id": brand, "module_id": "P3", "application_id": clearanceWorkspaceApplication} {
		if err := writer.WriteField(key, value); err != nil {
			t.Fatal(err)
		}
	}
	part, err := writer.CreateFormFile("file", "fixture.xlsx")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = part.Write(content); err != nil {
		t.Fatal(err)
	}
	if err = writer.Close(); err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest("POST", "/api/core/v1/files", &body)
	req.Header.Set("Content-Type", writer.FormDataContentType())
	req.Header.Set("X-Synthetic-Identity", "user")
	req.Header.Set("Idempotency-Key", newID())
	rec := httptest.NewRecorder()
	a.ServeHTTP(rec, req)
	if rec.Code != 201 {
		t.Fatalf("upload status %d: %s", rec.Code, rec.Body.String())
	}
	var result map[string]any
	if err = json.Unmarshal(rec.Body.Bytes(), &result); err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(content)
	if result["sha256"] != hex.EncodeToString(sum[:]) {
		t.Fatal("uploaded checksum differs")
	}
	fileID := result["file_id"].(string)
	grant := mgRequest(t, a, "POST", "/files/"+fileID+"/access-authorizations", "user", newID(), map[string]any{"brand_id": brand, "operation": "DOWNLOAD", "reason": "fixture"}, 201)
	path := "/api/core/v1/files/" + fileID + "/content?brand_id=" + brand + "&authorization_id=" + grant["authorization_id"].(string)
	downloaded := fileGet(t, a, path, "user", 200)
	if !bytes.Equal(content, downloaded) {
		t.Fatal("download differs from uploaded bytes")
	}
}
