package core

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
)

func TestP1WorkspaceFilesPersistAndAuthorizeAcrossReplicas(t *testing.T) {
	seed := seedBioreApp(t, "view", "execute")
	const daily = "p1-biore-daily-report"
	actions := []string{"view", "execute", "file.upload", "file.download", "file.metadata.read", "dictionary.read"}
	mgWrite(t, seed, "POST", "/applications", map[string]any{"application_id": daily, "module_id": "P1", "name": "Daily report", "actions": actions}, 201)
	mgWrite(t, seed, "PUT", "/brands/"+bioreToolkitBrand+"/applications/"+daily, map[string]any{
		"module_id": "P1", "enabled": true, "expected_revision": 0, "reason": "fixture",
	}, 200)
	mgWrite(t, seed, "PUT", "/employees/user/brands/"+bioreToolkitBrand+"/modules/P1", map[string]any{
		"active": true, "expected_revision": 0, "expected_brand_epoch": 1, "reason": "fixture",
	}, 200)
	mgWrite(t, seed, "POST", "/employees/user/grants", map[string]any{
		"brand_id": bioreToolkitBrand, "module_id": "P1", "application_id": daily, "actions": actions, "expected_revision": 1, "reason": "fixture",
	}, 201)
	if err := MigrateTaskBindings(seed.DB); err != nil {
		t.Fatal(err)
	}
	if err := MigrateTaskWorkspaces(seed.DB); err != nil {
		t.Fatal(err)
	}
	cfg := seed.Config
	cfg.EnableLocal = false
	cfg.SharedNASRoot = t.TempDir()
	cfg.SharedWorkload = &SharedWorkloadConfig{
		ServiceID: "fixture", VerifierRef: "archive-verify", SigningKeyRef: "archive-sign",
		WorkspaceVerifierRef: "biore-verify", WorkspaceScopes: []TaskWorkspaceScope{
			{ModuleID: "P1", ApplicationID: daily, BrandID: bioreToolkitBrand, Report: "daily", VerifierRef: "daily-verify"},
		},
	}
	key := func(value byte) string { return base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{value}, 32)) }
	vault := &MemoryVault{Values: map[string]string{
		"archive-verify": textHash(key(1)), "biore-verify": textHash(key(2)), "daily-verify": textHash(key(3)),
	}}
	open := func() *App {
		t.Helper()
		a, err := NewApp(cfg, seed.DB, vault, seed.Identity)
		if err != nil {
			t.Fatal(err)
		}
		return a
	}
	one, two := open(), open()
	const path = "/service-task-workspaces/P1/" + daily + "/" + bioreToolkitBrand + "/tasks"
	const taskA = path + "/task-a/files"
	const taskB = path + "/task-b/files"
	const missingTask = path + "/missing/files"
	const p4 = "/service-task-workspaces/P4/" + bioreToolkitApp + "/" + bioreToolkitBrand + "/tasks/task-a/files"
	archiveTestRequest(t, two, "GET", p4+"/operation", key(2), nil, nil, 403)
	archiveTestRequest(t, two, "GET", taskA+"/operation", key(1), nil, nil, 401)
	archiveTestRequest(t, two, "GET", taskA+"/operation", key(2), nil, nil, 403)
	archiveTestRequest(t, two, "GET", strings.Replace(taskA, bioreToolkitBrand, "other-brand", 1)+"/operation", key(3), nil, nil, 403)
	archiveTestRequest(t, two, "GET", missingTask+"/operation", key(3), nil, nil, 404)
	for _, task := range []string{"task-a", "task-b"} {
		body, _ := json.Marshal(createWorkspaceRequest{
			TaskID: task, EmployeeID: "user", IdempotencyKey: task, RequestSHA256: textHash(task),
			Payload: json.RawMessage(`{}`), Summary: json.RawMessage(`{}`),
		})
		archiveTestRequest(t, one, "POST", path, key(3), bytes.NewReader(body), nil, 201)
	}
	archiveTestRequest(t, two, "GET", taskA+"/operation", key(3), nil, nil, 404)
	upload := func(app *App, route, role, data string, status int) map[string]any {
		t.Helper()
		return archiveTestRequest(t, app, "PUT", route, key(3), strings.NewReader(data), map[string]string{
			"Content-Type": "application/octet-stream", "Content-Disposition": "attachment; filename=fixture.xlsx",
			"X-File-Role": role, "X-File-SHA256": textHash(data), "X-File-Size": strconv.Itoa(len(data)),
		}, status)
	}
	original := upload(one, taskA+"/operation", "original", "input-a", 201)
	replay := upload(two, taskA+"/operation", "original", "input-a", 200)
	upload(two, taskA+"/operation", "original", "different", 409)
	other := upload(two, taskB+"/operation", "original", "input-b", 201)
	result := upload(two, taskA+"/result", "result", "output-a", 201)
	if original["file_id"] != replay["file_id"] || original["file_id"] == other["file_id"] ||
		original["file_id"] == result["file_id"] {
		t.Fatal("workspace receipts were not scoped and idempotent")
	}
	seen := archiveTestRequest(t, one, "GET", taskA+"/operation", key(3), nil, nil, 200)
	if seen["scope"].(map[string]any)["report"] != "daily" || seen["file_id"] != original["file_id"] {
		t.Fatal("workspace receipt not recovered by another instance")
	}
	archiveTestRequest(t, two, "GET", taskA+"/result/content", key(3), nil, nil, 404)
	request := httptest.NewRequest("GET", "/api/core/v1"+taskA+"/operation/content", nil)
	request.Header.Set("Authorization", "Bearer "+key(3))
	response := httptest.NewRecorder()
	two.ServeHTTP(response, request)
	if response.Code != 200 || response.Body.String() != "input-a" || response.Header().Get("X-File-SHA256") != textHash("input-a") {
		t.Fatalf("original invalid: %d %s", response.Code, response.Body)
	}
	fileID := result["file_id"].(string)
	metadata := mgRequest(t, two, "GET", "/files/"+fileID+"/metadata?brand_id="+bioreToolkitBrand, "user", "", nil, 200)
	if metadata["sha256"] != textHash("output-a") {
		t.Fatal("result lacks authorized employee metadata")
	}
	mgRequest(t, two, "GET", "/files/"+fileID+"/metadata?brand_id=other", "user", "", nil, 404)
	access := mgRequest(t, one, "POST", "/files/"+fileID+"/access-authorizations", "user", newID(), map[string]string{
		"brand_id": bioreToolkitBrand, "operation": "DOWNLOAD", "reason": "fixture",
	}, 201)
	request = httptest.NewRequest("GET", fmt.Sprintf("/api/core/v1/files/%s/content?brand_id=%s&authorization_id=%s", fileID, bioreToolkitBrand, access["authorization_id"]), nil)
	request.Header.Set("X-Synthetic-Identity", "user")
	response = httptest.NewRecorder()
	two.ServeHTTP(response, request)
	if response.Code != 200 || response.Body.String() != "output-a" {
		t.Fatalf("employee result invalid: %d %s", response.Code, response.Body)
	}
	row := serviceTaskBinding{
		ID: bindingID(cfg.SharedWorkload.ServiceID, "task-a"), ServiceID: cfg.SharedWorkload.ServiceID,
		SharedTaskScope: SharedTaskScope{ModuleID: "P1", ApplicationID: daily, BrandID: bioreToolkitBrand, TaskID: "task-a", Report: "daily"},
		EmployeeID:      "user", Revoked: true,
	}
	if err := seed.DB.Create(&row).Error; err != nil {
		t.Fatal(err)
	}
	archiveTestRequest(t, two, "GET", taskA+"/operation", key(3), nil, nil, 403)
	upload(two, taskA+"/operation", "original", "input-a", 403)
}
