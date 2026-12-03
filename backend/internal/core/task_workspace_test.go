package core

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestBioreTaskWorkspacePersistenceAndConcurrentReplay(t *testing.T) {
	seed := seedBioreApp(t, "view", "execute", "file.upload")
	mgWrite(t, seed, "POST", "/employees/user/grants", map[string]any{
		"brand_id": bioreToolkitBrand, "module_id": "P4", "application_id": bioreToolkitApp,
		"actions": []string{"view", "execute", "file.upload"}, "expected_revision": 1, "reason": "fixture",
	}, 201)
	const url = "/service-task-workspaces/P4/" + bioreToolkitApp + "/" + bioreToolkitBrand + "/tasks"
	archiveTestRequest(t, seed, "GET", url+"?employee_id=user", "unused", nil, nil, 503)
	if err := MigrateTaskWorkspaces(seed.DB); err == nil {
		t.Fatal("workspace migration accepted without task binding schema")
	}
	if err := MigrateTaskBindings(seed.DB); err != nil {
		t.Fatal(err)
	}
	cfg := seed.Config
	cfg.EnableLocal = false
	cfg.SharedWorkload = &SharedWorkloadConfig{ServiceID: "fixture-service", SigningKeyRef: "workspace-sign", VerifierRef: "workspace-verify"}
	sharedBearer := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{1}, 32))
	bearer := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{2}, 32))
	vault := &MemoryVault{Values: map[string]string{"workspace-verify": textHash(sharedBearer), "workspace-p4-verify": textHash(bearer)}}
	open := func() *App {
		t.Helper()
		a, err := NewApp(cfg, seed.DB, vault, seed.Identity)
		if err != nil {
			t.Fatal(err)
		}
		return a
	}
	archiveTestRequest(t, open(), "GET", url+"?employee_id=user", bearer, nil, nil, 503)
	cfg.SharedWorkload.WorkspaceVerifierRef = "workspace-p4-verify"
	if _, err := NewApp(cfg, seed.DB, vault, seed.Identity); err == nil || err.Error() != "TASK_WORKSPACE_MIGRATION_REQUIRED" {
		t.Fatalf("expected workspace 0011 requirement, got %v", err)
	}
	for range 2 {
		if err := MigrateTaskWorkspaces(seed.DB); err != nil {
			t.Fatal(err)
		}
	}
	vault.Values["workspace-p4-verify"] = textHash(sharedBearer)
	if _, err := NewApp(cfg, seed.DB, vault, seed.Identity); err == nil || err.Error() != "TASK_WORKSPACE_VERIFIER_UNAVAILABLE" {
		t.Fatalf("expected duplicate verifier rejection, got %v", err)
	}
	vault.Values["workspace-p4-verify"] = textHash(bearer)
	apps := []*App{open(), open()}
	archiveTestRequest(t, apps[0], "GET", url+"?employee_id=user", "bad", nil, nil, 401)
	archiveTestRequest(t, apps[0], "GET", url+"?employee_id=user", sharedBearer, nil, nil, 401)
	archiveTestRequest(t, apps[0], "GET", "/service-task-workspaces/P4/wrong-app/"+bioreToolkitBrand+"/tasks?employee_id=user", bearer, nil, nil, 403)
	archiveTestRequest(t, apps[0], "GET", url+"?employee_id=unknown", bearer, nil, nil, 403)
	archiveTestRequest(t, apps[0], "GET", url+"?employee_id=user&cursor=-1", bearer, nil, nil, 422)
	create := func(task, owner, key, request string) createWorkspaceRequest {
		return createWorkspaceRequest{TaskID: task, EmployeeID: owner, IdempotencyKey: key, RequestSHA256: textHash(request), Payload: json.RawMessage(`{"value":1}`), Summary: json.RawMessage(`{"cursor":"created"}`)}
	}
	write := func(app *App, method, path string, body any) *httptest.ResponseRecorder {
		raw, _ := json.Marshal(body)
		r := httptest.NewRequest(method, "/api/core/v1"+path, bytes.NewReader(raw))
		credential := bearer
		if !strings.HasPrefix(path, url) {
			credential = sharedBearer
		}
		r.Header.Set("Authorization", "Bearer "+credential)
		w := httptest.NewRecorder()
		app.ServeHTTP(w, r)
		return w
	}
	parse := func(w *httptest.ResponseRecorder, status int) workspaceEnvelope {
		t.Helper()
		var result workspaceEnvelope
		if w.Code != status || json.Unmarshal(w.Body.Bytes(), &result) != nil {
			t.Fatalf("status %d want %d: %s", w.Code, status, w.Body)
		}
		return result
	}
	concurrent := func(method, path string, one, two any) [2]*httptest.ResponseRecorder {
		responses := make(chan *httptest.ResponseRecorder, 2)
		for i, body := range []any{one, two} {
			go func() { responses <- write(apps[i], method, path, body) }()
		}
		out := [2]*httptest.ResponseRecorder{<-responses, <-responses}
		if out[0].Code < out[1].Code {
			out[0], out[1] = out[1], out[0]
		}
		return out
	}
	result := concurrent(http.MethodPost, url, create("task-a", "user", "stable-key", "same"), create("task-b", "user", "stable-key", "same"))
	first, replay := parse(result[0], 201), parse(result[1], 200)
	if first.TaskID == "" || first.TaskID != replay.TaskID || first.Revision != 1 || replay.Revision != 1 {
		t.Fatalf("unexpected idempotent responses: %+v %+v", first, replay)
	}
	item := url + "/" + first.TaskID
	if w := write(apps[1], http.MethodPost, url, create("unused", "user", "stable-key", "different")); w.Code != 409 {
		t.Fatalf("digest conflict: %d %s", w.Code, w.Body)
	}
	if w := write(apps[1], http.MethodPost, url, create(first.TaskID, "admin", "stable-key", "same")); w.Code != 409 {
		t.Fatalf("cross-owner task collision: %d %s", w.Code, w.Body)
	}
	if w := write(apps[0], http.MethodPost, url, create("unexpected", "unknown", "stable-key", "same")); w.Code != 403 {
		t.Fatalf("unknown owner: %d %s", w.Code, w.Body)
	}
	patch := func(value string) replaceWorkspaceRequest {
		return replaceWorkspaceRequest{ExpectedRevision: 1, Payload: json.RawMessage(`{"value":"` + value + `"}`), Summary: json.RawMessage(`{"cursor":"edited"}`)}
	}
	result = concurrent(http.MethodPut, item, patch("alpha"), patch("beta"))
	winner := parse(result[1], 200)
	if result[0].Code != 409 || !bytes.Contains(result[0].Body.Bytes(), []byte("TASK_WORKSPACE_REVISION_CONFLICT")) || winner.Revision != 2 {
		t.Fatalf("CAS did not choose one winner: %d / %+v", result[0].Code, winner)
	}
	current := archiveTestRequest(t, apps[1], "GET", item, bearer, nil, nil, 200)
	if current["revision"] != float64(2) || current["payload"].(map[string]any)["value"] == float64(1) {
		t.Fatalf("readback missing updated payload: %v", current)
	}
	query := func(employee, query string) map[string]any {
		return archiveTestRequest(t, apps[1], "GET", url+"?employee_id="+employee+query, bearer, nil, nil, 200)
	}
	listed := query("user", "&idempotency_key=stable-key")["items"].([]any)
	if len(listed) != 1 || listed[0].(map[string]any)["task_id"] != first.TaskID || len(query("admin", "")["items"].([]any)) != 0 {
		t.Fatalf("owner list mismatch: %v", listed)
	}
	if _, exists := listed[0].(map[string]any)["payload"]; exists {
		t.Fatal("list includes full payload")
	}
	// A timing receipt travels through the same CAS write as the task summary.
	end := now()
	summary, _ := json.Marshal(map[string]any{"task_id": first.TaskID, "brand_id": bioreToolkitBrand, "application_id": bioreToolkitApp, "deliveryFinishedAt": end, "timing": map[string]any{"deliveryMs": 1234}})
	timingWrite := replaceWorkspaceRequest{ExpectedRevision: 2, Payload: winner.Payload, Summary: summary}
	parse(write(apps[0], http.MethodPut, item, timingWrite), 200)
	date := taskMetricWindow(end).Date
	timingPath := "/admin/execution-timing?from=" + date + "&to=" + date
	mgRequest(t, apps[1], "GET", timingPath, "user", "", nil, 403)
	measured := mgRequest(t, apps[1], "GET", timingPath+"&brand_id="+bioreToolkitBrand, "admin", "", nil, 200)
	if measured["delivery_count"] != float64(1) || measured["delivery_avg_ms"] != float64(1234) || measured["execution_avg_ms"] != nil || len(measured) != 5 {
		t.Fatalf("unexpected timing response %v", measured)
	}
	other := mgRequest(t, apps[1], "GET", timingPath+"&brand_id=another", "admin", "", nil, 200)
	if other["delivery_count"] != float64(0) || other["delivery_avg_ms"] != nil {
		t.Fatal(other)
	}
	mgRequest(t, apps[1], "GET", timingPath+"&to="+date, "admin", "", nil, 422)
	for i := range workspacePageSize {
		id := fmt.Sprintf("paging-%02d", i)
		parse(write(apps[0], http.MethodPost, url, create(id, "user", id, "paging")), 201)
	}
	page := query("user", "&cursor=0")
	if items := page["items"].([]any); len(items) != workspacePageSize || items[0].(map[string]any)["task_id"] != "paging-49" {
		t.Fatal("unexpected first page")
	}
	parse(write(apps[0], http.MethodPost, url, create("new-after-page", "user", "new-after-page", "paging")), 201)
	next := query("user", "&cursor="+page["next_cursor"].(string))
	if items := next["items"].([]any); len(items) != 1 || items[0].(map[string]any)["task_id"] != first.TaskID || next["next_cursor"] != nil {
		t.Fatal("keyset pagination changed after a new task")
	}
	scope := SharedTaskScope{ModuleID: "P4", ApplicationID: bioreToolkitApp, BrandID: bioreToolkitBrand, TaskID: first.TaskID}
	const intentURL = "/service-task-intents"
	w := write(apps[0], http.MethodPost, intentURL, map[string]any{
		"task_id": scope.TaskID, "employee_id": "admin", "module_id": scope.ModuleID, "application_id": scope.ApplicationID, "brand_id": scope.BrandID,
	})
	if w.Code != 409 {
		t.Fatalf("binding changed the persistence owner: %d %s", w.Code, w.Body)
	}
	w = write(apps[0], http.MethodPost, intentURL, map[string]any{
		"task_id": scope.TaskID, "employee_id": "user", "module_id": scope.ModuleID, "application_id": scope.ApplicationID, "brand_id": scope.BrandID,
	})
	if w.Code != 200 {
		t.Fatalf("matching binding rejected: %d %s", w.Code, w.Body)
	}
	mgRequest(t, apps[1], "PUT", "/service-task-bindings/"+first.TaskID, "user", "", map[string]any{
		"module_id": scope.ModuleID, "application_id": scope.ApplicationID, "brand_id": scope.BrandID,
	}, 200)
	mgRequest(t, apps[1], "POST", "/service-task-bindings/"+bindingID(cfg.SharedWorkload.ServiceID, first.TaskID)+"/revocations", "user", "", map[string]any{"expected_revision": 1, "reason": "fixture"}, 200)
	update := patch("after-revocation")
	update.ExpectedRevision = 2
	if w := write(apps[1], http.MethodPut, item, update); w.Code != 403 {
		t.Fatalf("revoked binding wrote a workspace: %d %s", w.Code, w.Body)
	}
	archiveTestRequest(t, apps[1], "GET", item, bearer, nil, nil, 200)
}
