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
	for _, scope := range []struct {
		brand, app, report, otherBrand string
	}{
		{"store-period", "fixture-period", "daily", ""},
		{"store-one", "fixture-files", "", "store-two"},
		{"store-two", "fixture-files", "", "store-one"},
	} {
		t.Run(scope.app+"/"+scope.brand, func(t *testing.T) {
			testP1WorkspaceFiles(t, scope.brand, scope.app, scope.report, scope.otherBrand)
		})
	}
}

func assertBaseHTTPWorkspacePostBlocked(t *testing.T, a *App, route, token string, body []byte) {
	t.Helper()
	var before, after int64
	if err := a.DB.Model(&serviceTaskWorkspace{}).Count(&before).Error; err != nil {
		t.Fatal(err)
	}
	blocked := archiveTestRequest(t, a, "POST", route, token, bytes.NewReader(body), nil, 503)
	failure, ok := blocked["error"].(map[string]any)
	if !ok || failure["code"] != "BUSINESS_FUNCTION_NOT_RELEASED" || failure["outcome"] != "NOT_APPLIED" ||
		blocked["access_token"] != nil || blocked["task_id"] != nil {
		t.Fatal("expected a closed business route without a credential or task")
	}
	if err := a.DB.Model(&serviceTaskWorkspace{}).Count(&after).Error; err != nil || after != before {
		t.Fatal("base delivery changed the task count", err)
	}
	t.Logf("base public HTTP POST %s: 503 NOT_APPLIED, workspace count unchanged", route)
}

// Exercise the authenticated handlers separately to prepare historical tasks
// for recovery. Their results are not public POST responses in the base build.
func postHistoricalWorkspaceHandler(t *testing.T, a *App, route, token string, body []byte, status int) map[string]any {
	t.Helper()
	request := httptest.NewRequest("POST", "/api/core/v1"+route, bytes.NewReader(body))
	request.Header.Set("Authorization", "Bearer "+token)
	response := httptest.NewRecorder()
	w, request := beginRequest(response, request)
	if !employeeDeviceRequestAllowed(request) {
		t.Fatal("device credentials cannot be used for service workspaces")
	}
	a.Mux.ServeHTTP(w, request)
	var receipt map[string]any
	if err := json.Unmarshal(response.Body.Bytes(), &receipt); err != nil || response.Code != status {
		t.Fatalf("internal POST %s returned %d, want %d, decode error %v", route, response.Code, status, err)
	}
	t.Logf("internal handler POST %s: %d", route, response.Code)
	return receipt
}

func testP1WorkspaceFiles(t *testing.T, brand, daily, report, otherBrand string) {
	t.Helper()
	seed := testApp(t)
	actions := []string{"view", "execute", "file.upload", "file.download", "file.metadata.read"}
	if report != "" {
		actions = append(actions, "dictionary.read")
	}
	if err := seed.DB.Create(&Brand{ID: brand, Name: "P1 fixture", Status: "ACTIVE", Epoch: 1, Revision: 1}).Error; err != nil {
		t.Fatal(err)
	}
	mgWrite(t, seed, "PUT", "/employees/user/brands/"+brand, map[string]any{
		"active": true, "expected_revision": 0, "expected_brand_epoch": 1, "reason": "fixture",
	}, 200)
	mgWrite(t, seed, "POST", "/applications", map[string]any{"application_id": daily, "module_id": "P1", "name": "Daily report", "actions": actions}, 201)
	mgWrite(t, seed, "PUT", "/brands/"+brand+"/applications/"+daily, map[string]any{
		"module_id": "P1", "enabled": true, "expected_revision": 0, "reason": "fixture",
	}, 200)
	mgWrite(t, seed, "PUT", "/employees/user/brands/"+brand+"/modules/P1", map[string]any{
		"active": true, "expected_revision": 0, "expected_brand_epoch": 1, "reason": "fixture",
	}, 200)
	mgWrite(t, seed, "POST", "/employees/user/grants", map[string]any{
		"brand_id": brand, "module_id": "P1", "application_id": daily, "actions": actions, "expected_revision": 1, "reason": "fixture",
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
		WorkspaceVerifierRef: "review-verify", WorkspaceScopes: []TaskWorkspaceScope{
			{ModuleID: "P1", ApplicationID: daily, BrandID: brand, Report: report, VerifierRef: "daily-verify"},
		},
	}
	key := func(value byte) string { return base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{value}, 32)) }
	vault := &MemoryVault{Values: map[string]string{
		"archive-verify": textHash(key(1)), "review-verify": textHash(key(2)), "daily-verify": textHash(key(3)),
	}}
	if otherBrand != "" {
		cfg.SharedWorkload.WorkspaceScopes = append(cfg.SharedWorkload.WorkspaceScopes,
			TaskWorkspaceScope{ModuleID: "P1", ApplicationID: daily, BrandID: otherBrand, VerifierRef: "other-daily-verify"})
		vault.Values["other-daily-verify"] = textHash(key(4))
	}
	fixture := *cfg.SharedWorkload
	cfg.SharedWorkload.WorkspaceScopes = nil
	open := func() *App {
		t.Helper()
		a, err := NewApp(cfg, seed.DB, vault, seed.Identity)
		if err != nil {
			t.Fatal(err)
		}
		installFileTestGrants(t, a, &fixture, vault)
		return a
	}
	one, two := open(), open()
	path := "/service-task-workspaces/P1/" + daily + "/" + brand + "/tasks"
	taskA := path + "/task-a/files"
	taskB := path + "/task-b/files"
	missingTask := path + "/missing/files"
	// Prove the review credential reaches its own workspace before testing
	// that the P1 file endpoint refuses it even within that authorized scope.
	var reviewTask string
	for scope, grant := range two.taskWorkspaceGrants {
		if scope.module == "P4" {
			if reviewTask != "" || !matchesWorkloadBearer(key(2), grant.verifier) {
				t.Fatal("expected a single review workspace with its own verifier")
			}
			reviewTask = "/service-task-workspaces/P4/" + scope.application + "/" + scope.brand + "/tasks/task-a"
		}
	}
	if reviewTask == "" {
		t.Fatal("missing review workspace")
	}
	archiveTestRequest(t, two, "GET", reviewTask, key(2), nil, nil, 404)
	archiveTestRequest(t, two, "GET", reviewTask, key(3), nil, nil, 403)
	archiveTestRequest(t, two, "GET", reviewTask+"/files/operation", key(2), nil, nil, 403)
	archiveTestRequest(t, two, "GET", taskA+"/operation", key(1), nil, nil, 401)
	archiveTestRequest(t, two, "GET", taskA+"/operation", key(2), nil, nil, 403)
	archiveTestRequest(t, two, "GET", strings.Replace(taskA, brand, "other-brand", 1)+"/operation", key(3), nil, nil, 403)
	archiveTestRequest(t, two, "GET", strings.Replace(taskA, daily, "other-app", 1)+"/operation", key(3), nil, nil, 403)
	post := func(a *App, route, token string, body []byte, status int) map[string]any {
		t.Helper()
		if !basePlatformDelivery {
			return archiveTestRequest(t, a, "POST", route, token, bytes.NewReader(body), nil, status)
		}
		assertBaseHTTPWorkspacePostBlocked(t, a, route, token, body)
		return postHistoricalWorkspaceHandler(t, a, route, token, body, status)
	}
	if otherBrand != "" {
		otherScope := strings.Replace(taskA, brand, otherBrand, 1) + "/operation"
		archiveTestRequest(t, two, "GET", otherScope, key(3), nil, nil, 403)
		archiveTestRequest(t, two, "GET", otherScope, key(4), nil, nil, 404)
		archiveTestRequest(t, two, "GET", taskA+"/operation", key(4), nil, nil, 403)
		dictionaryScope, _ := json.Marshal(SharedTaskScope{ModuleID: "P1", ApplicationID: daily, BrandID: brand, TaskID: "task-a"})
		post(one, "/service-credentials", key(1), dictionaryScope, 422)
	}
	archiveTestRequest(t, two, "GET", missingTask+"/operation", key(3), nil, nil, 404)
	create := func(a *App, token, task, owner, fingerprint string, status int) map[string]any {
		t.Helper()
		body, err := json.Marshal(createWorkspaceRequest{
			TaskID: task, EmployeeID: owner, IdempotencyKey: task, RequestSHA256: fingerprint,
			Payload: json.RawMessage(`{}`), Summary: json.RawMessage(`{}`),
		})
		if err != nil {
			t.Fatal(err)
		}
		return post(a, path, token, body, status)
	}
	create(one, key(1), "task-a", "user", textHash("task-a"), 401)
	create(one, key(3), "task-a", "unregistered", textHash("task-a"), 403)
	for _, task := range []string{"task-a", "task-b"} {
		create(one, key(3), task, "user", textHash(task), 201)
		recovered := create(two, key(3), task, "user", textHash(task), 200)
		create(two, key(3), task, "user", textHash("changed"), 409)
		current := archiveTestRequest(t, one, "GET", path+"/"+task, key(3), nil, nil, 200)
		for _, receipt := range []map[string]any{recovered, current} {
			if receipt["task_id"] != task || receipt["employee_id"] != "user" ||
				receipt["request_sha256"] != textHash(task) || receipt["revision"] != float64(1) {
				t.Fatal("a replay or rejected change altered the original workspace")
			}
		}
	}
	archiveTestRequest(t, two, "GET", strings.Replace(path, brand, "other-brand", 1)+"/task-a", key(3), nil, nil, 403)
	archiveTestRequest(t, two, "GET", strings.Replace(path, daily, "other-app", 1)+"/task-a", key(3), nil, nil, 403)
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
	if otherBrand != "" {
		otherScope := strings.Replace(taskA, brand, otherBrand, 1) + "/operation"
		archiveTestRequest(t, two, "GET", otherScope, key(3), nil, nil, 403)
		archiveTestRequest(t, two, "GET", taskA+"/operation/content", key(4), nil, nil, 403)
		archiveTestRequest(t, two, "GET", otherScope, key(4), nil, nil, 404)
	}
	reopened := open()
	seen := archiveTestRequest(t, reopened, "GET", taskA+"/operation", key(3), nil, nil, 200)
	scope := seen["scope"].(map[string]any)
	reportValue, hasReport := scope["report"]
	if scope["module_id"] != "P1" || scope["application_id"] != daily || scope["brand_id"] != brand || scope["task_id"] != "task-a" ||
		(report != "" && reportValue != report) || (report == "" && hasReport) ||
		seen["file_id"] != original["file_id"] || seen["sha256"] != textHash("input-a") || seen["file_role"] != "original" {
		t.Fatal("workspace receipt not recovered by another instance")
	}
	archiveTestRequest(t, reopened, "GET", taskA+"/operation/content?employee_id=admin", key(3), nil, nil, 422)
	archiveTestRequest(t, two, "GET", taskA+"/result/content", key(3), nil, nil, 404)
	archiveTestRequest(t, reopened, "GET", taskA+"/operation/content", key(1), nil, nil, 401)
	archiveTestRequest(t, reopened, "GET", taskA+"/operation/content", key(2), nil, nil, 403)
	archiveTestRequest(t, reopened, "GET", strings.Replace(taskA, brand, "other-brand", 1)+"/operation/content", key(3), nil, nil, 403)
	archiveTestRequest(t, reopened, "GET", strings.Replace(taskA, daily, "other-app", 1)+"/operation/content", key(3), nil, nil, 403)
	request := httptest.NewRequest("GET", "/api/core/v1"+taskA+"/operation/content", nil)
	request.Header.Set("Authorization", "Bearer "+key(3))
	response := httptest.NewRecorder()
	reopened.ServeHTTP(response, request)
	if response.Code != 200 || response.Body.String() != "input-a" || response.Header().Get("X-File-SHA256") != textHash("input-a") ||
		response.Header().Get("Content-Length") != strconv.Itoa(len("input-a")) || response.Header().Get("Content-Type") != "application/octet-stream" {
		t.Fatalf("original invalid: %d %s", response.Code, response.Body)
	}
	fileID := result["file_id"].(string)
	metadata := mgRequest(t, two, "GET", "/files/"+fileID+"/metadata?brand_id="+brand, "user", "", nil, 200)
	if metadata["sha256"] != textHash("output-a") {
		t.Fatal("result lacks authorized employee metadata")
	}
	mgRequest(t, two, "GET", "/files/"+fileID+"/metadata?brand_id=other", "user", "", nil, 404)
	access := mgRequest(t, one, "POST", "/files/"+fileID+"/access-authorizations", "user", newID(), map[string]string{
		"brand_id": brand, "operation": "DOWNLOAD", "reason": "fixture",
	}, 201)
	request = httptest.NewRequest("GET", fmt.Sprintf("/api/core/v1/files/%s/content?brand_id=%s&authorization_id=%s", fileID, brand, access["authorization_id"]), nil)
	request.Header.Set("X-Synthetic-Identity", "user")
	response = httptest.NewRecorder()
	two.ServeHTTP(response, request)
	if response.Code != 200 || response.Body.String() != "output-a" {
		t.Fatalf("employee result invalid: %d %s", response.Code, response.Body)
	}
	row := serviceTaskBinding{
		ID: bindingID(cfg.SharedWorkload.ServiceID, "task-a"), ServiceID: cfg.SharedWorkload.ServiceID,
		SharedTaskScope: SharedTaskScope{ModuleID: "P1", ApplicationID: daily, BrandID: brand, TaskID: "task-a", Report: report},
		EmployeeID:      "user", Revoked: true,
	}
	if err := seed.DB.Create(&row).Error; err != nil {
		t.Fatal(err)
	}
	archiveTestRequest(t, two, "GET", taskA+"/operation", key(3), nil, nil, 403)
	archiveTestRequest(t, reopened, "GET", taskA+"/operation/content", key(3), nil, nil, 403)
	upload(two, taskA+"/operation", "original", "input-a", 403)
}
