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
	"time"
)

func TestColumbiaWorkspaceOptInWithoutDeviceEnrollment(t *testing.T) {
	scope := TaskWorkspaceScope{ModuleID: "P4", ApplicationID: "p4-columbia-review", BrandID: "fixture", VerifierRef: "columbia-ref"}
	cfg := SharedWorkloadConfig{VerifierRef: "archive-ref", WorkspaceScopes: []TaskWorkspaceScope{scope}}
	if cfg.validateWorkspaceScopes(nil) != nil || additionalReviewApplication(scope.ApplicationID) {
		t.Fatal("the two-workbook review requires a collection-only workspace")
	}
	cfg.WorkspaceScopes[0].ApplicationID = "p4-other-review"
	if cfg.validateWorkspaceScopes(nil) == nil {
		t.Fatal("unregistered review application received workspace access")
	}
}

func TestRitualsWorkspaceOptInWithoutDeviceEnrollment(t *testing.T) {
	cfg := SharedWorkloadConfig{VerifierRef: "archive-ref"}
	if cfg.WorkspaceEnabled() {
		t.Fatal("workspace enabled without an explicit verifier")
	}
	scope := TaskWorkspaceScope{ModuleID: "P4", ApplicationID: "rituals-price-audit", BrandID: "fixture", VerifierRef: "rituals-ref"}
	cfg.WorkspaceScopes = []TaskWorkspaceScope{scope}
	if err := cfg.validateWorkspaceScopes(nil); err != nil {
		t.Fatal(err)
	}
	app := &App{Config: Config{SharedWorkload: &cfg}}
	if app.reviewScopeEnabled(scope.BrandID, scope.ApplicationID) {
		t.Fatal("a collection workspace cannot enroll an execution device")
	}
	for _, change := range []func(*TaskWorkspaceScope){
		func(s *TaskWorkspaceScope) { s.ApplicationID = "other-app" },
		func(s *TaskWorkspaceScope) { s.Report = "foreign-report" },
		func(s *TaskWorkspaceScope) { s.VerifierRef = cfg.VerifierRef },
	} {
		cfg.WorkspaceScopes[0] = scope
		change(&cfg.WorkspaceScopes[0])
		if cfg.validateWorkspaceScopes(nil) == nil {
			t.Fatal("invalid collection workspace accepted")
		}
	}
}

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
	human, ok := measured["human_effort"].(map[string]any)
	if measured["delivery_count"] != float64(1) || measured["delivery_avg_ms"] != float64(1234) ||
		measured["execution_avg_ms"] != nil || measured["timing_state"] != "AVAILABLE" ||
		!ok || human["state"] != "NOT_CONNECTED" || human["saved_ms"] != nil || human["sample_count"] != nil {
		t.Fatalf("unexpected timing response %v", measured)
	}
	other := mgRequest(t, apps[1], "GET", timingPath+"&brand_id=another", "admin", "", nil, 200)
	if other["delivery_count"] != float64(0) || other["delivery_avg_ms"] != nil || other["timing_state"] != "NOT_CONNECTED" {
		t.Fatal(other)
	}
	mgRequest(t, apps[1], "GET", timingPath+"&to="+date, "admin", "", nil, 422)
	mgRequest(t, apps[1], "GET", timingPath+"&brand_id=", "admin", "", nil, 422)
	for i, sample := range []struct {
		finishedExecution, finishedDelivery   any
		executionMs, deliveryMs               any
		wantExecution, wantDelivery           any
		wantExecutionCount, wantDeliveryCount float64
	}{
		{"invalid-time", end, 500, 1234, nil, float64(1234), 0, 1},
		{end, end, 500, "invalid-duration", float64(500), nil, 1, 0},
	} {
		summary, err := json.Marshal(map[string]any{
			"task_id": first.TaskID, "brand_id": bioreToolkitBrand, "application_id": bioreToolkitApp,
			"executionFinishedAt": sample.finishedExecution, "deliveryFinishedAt": sample.finishedDelivery,
			"timing": map[string]any{"executionMs": sample.executionMs, "deliveryMs": sample.deliveryMs},
		})
		if err != nil {
			t.Fatal(err)
		}
		parse(write(apps[0], http.MethodPut, item, replaceWorkspaceRequest{
			ExpectedRevision: 3 + int64(i), Payload: winner.Payload, Summary: summary,
		}), 200)
		out := mgRequest(t, apps[1], "GET", timingPath+"&brand_id="+bioreToolkitBrand, "admin", "", nil, 200)
		if out["timing_state"] != "AVAILABLE" || out["execution_avg_ms"] != sample.wantExecution || out["delivery_avg_ms"] != sample.wantDelivery ||
			out["execution_count"] != sample.wantExecutionCount || out["delivery_count"] != sample.wantDeliveryCount {
			t.Errorf("unexpected independent timing results: %v", out)
		}
	}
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

func TestExecutionTimingDistinguishesUnavailableSource(t *testing.T) {
	app := testApp(t)
	path := "/admin/execution-timing?from=2026-12-01&to=2026-12-04"
	withoutSource := mgRequest(t, app, "GET", path, "admin", "", nil, 200)
	human, ok := withoutSource["human_effort"].(map[string]any)
	if withoutSource["timing_state"] != "NOT_CONNECTED" || withoutSource["execution_avg_ms"] != nil ||
		!ok || human["state"] != "NOT_CONNECTED" || human["manual_baseline_ms"] != nil || human["human_intervention_ms"] != nil {
		t.Fatalf("unavailable measurements must remain null: %v", withoutSource)
	}
	mgRequest(t, app, "GET", path+"&brand_id=", "admin", "", nil, 422)
}

func TestExecutionTimingWorkspaceAccessDoesNotImplyTimingSource(t *testing.T) {
	seed := testApp(t)
	if err := MigrateTaskBindings(seed.DB); err != nil {
		t.Fatal(err)
	}
	if err := MigrateTaskWorkspaces(seed.DB); err != nil {
		t.Fatal(err)
	}
	const brand = "fixture-columbia"
	const application = "p4-columbia-review"
	cfg := seed.Config
	cfg.EnableLocal = false
	cfg.SharedWorkload = &SharedWorkloadConfig{
		ServiceID: "fixture-service", SigningKeyRef: "fixture-sign", VerifierRef: "fixture-archive",
		WorkspaceVerifierRef: "fixture-biore",
		WorkspaceScopes:      []TaskWorkspaceScope{{ModuleID: "P4", ApplicationID: application, BrandID: brand, VerifierRef: "fixture-columbia"}},
	}
	vault := &MemoryVault{Values: map[string]string{
		"fixture-archive": textHash("archive"), "fixture-biore": textHash("biore"), "fixture-columbia": textHash("columbia"),
	}}
	app, err := NewApp(cfg, seed.DB, vault, seed.Identity)
	if err != nil {
		t.Fatal(err)
	}
	end := now()
	date := taskMetricWindow(end).Date
	path := "/admin/execution-timing?from=" + date + "&to=" + date + "&brand_id="
	read := func(brandID, wantState string, wantAverage any) {
		t.Helper()
		result := mgRequest(t, app, "GET", path+brandID, "admin", "", nil, 200)
		if result["timing_state"] != wantState || result["delivery_avg_ms"] != wantAverage {
			t.Fatalf("brand %s: want %s and %v, got %v", brandID, wantState, wantAverage, result)
		}
	}
	read(bioreToolkitBrand, "NO_DATA", nil)
	read(brand, "NOT_CONNECTED", nil)

	// Preserve a previously stored, correctly scoped receipt from any authorized workspace.
	scope := workspaceScope{service: cfg.SharedWorkload.ServiceID, module: "P4", app: application, brand: brand}
	const task = "historical-timing"
	summary, err := json.Marshal(map[string]any{
		"task_id": task, "brand_id": brand, "application_id": application,
		"deliveryFinishedAt": end, "timing": map[string]any{"deliveryMs": 1234},
	})
	if err != nil {
		t.Fatal(err)
	}
	row := serviceTaskWorkspace{TaskID: task, TaskKey: scope.key("task", task), Summary: workspaceJSON(summary)}
	if err := seed.DB.Create(&row).Error; err != nil {
		t.Fatal(err)
	}
	read(brand, "AVAILABLE", float64(1234))
}

func TestExecutionTimingOptionalStartAndTrustedModuleScope(t *testing.T) {
	seed := testApp(t)
	if err := MigrateTaskBindings(seed.DB); err != nil {
		t.Fatal(err)
	}
	if err := MigrateTaskWorkspaces(seed.DB); err != nil {
		t.Fatal(err)
	}
	cfg := seed.Config
	cfg.EnableLocal = false
	cfg.SharedWorkload = &SharedWorkloadConfig{
		ServiceID: "fixture-service", SigningKeyRef: "fixture-sign", VerifierRef: "fixture-archive",
		WorkspaceVerifierRef: "fixture-biore",
		WorkspaceScopes:      []TaskWorkspaceScope{{ModuleID: "P1", ApplicationID: bioreDailyApp, BrandID: bioreToolkitBrand, VerifierRef: "fixture-daily"}},
	}
	vault := &MemoryVault{Values: map[string]string{
		"fixture-archive": textHash("archive"), "fixture-biore": textHash("biore"), "fixture-daily": textHash("daily"),
	}}
	app, err := NewApp(cfg, seed.DB, vault, seed.Identity)
	if err != nil {
		t.Fatal(err)
	}
	const endDate = "2025-12-02"
	day := time.Date(2025, 12, 2, 0, 0, 0, 0, auditShanghai)
	add := func(task, keyModule, keyBrand, claimedModule, application string, finished time.Time, elapsed int) {
		t.Helper()
		scope := workspaceScope{service: cfg.SharedWorkload.ServiceID, module: keyModule, app: application, brand: keyBrand}
		summary, err := json.Marshal(map[string]any{
			"task_id": task, "brand_id": bioreToolkitBrand, "application_id": application, "module_id": claimedModule,
			"executionFinishedAt": finished.UTC(), "timing": map[string]any{"executionMs": elapsed},
		})
		if err != nil {
			t.Fatal(err)
		}
		row := serviceTaskWorkspace{TaskID: task, TaskKey: scope.key("task", task), OwnerKey: scope.key("request", "fixture", task), Summary: workspaceJSON(summary)}
		if err := seed.DB.Create(&row).Error; err != nil {
			t.Fatal(err)
		}
	}
	add("p1-before", "P1", bioreToolkitBrand, "P1", bioreDailyApp, day.Add(-time.Nanosecond), 100)
	add("p1-start", "P1", bioreToolkitBrand, "P1", bioreDailyApp, day, 200)
	add("p4-end", "P4", bioreToolkitBrand, "P1", bioreToolkitApp, day.AddDate(0, 0, 1).Add(-time.Nanosecond), 301)
	add("p4-next", "P4", bioreToolkitBrand, "P4", bioreToolkitApp, day.AddDate(0, 0, 1), 900)
	add("wrong-key-module", "P2", bioreToolkitBrand, "P1", bioreDailyApp, day, 999)
	add("wrong-key-brand", "P1", "another", "P1", bioreDailyApp, day, 999)
	add("observed-zero", "P4", bioreToolkitBrand, "P4", bioreToolkitApp, day.AddDate(0, 0, 2), 0)
	add("near-json-limit", "P4", bioreToolkitBrand, "P4", bioreToolkitApp, day.AddDate(0, 0, 3), maxTimingMilliseconds)
	add("over-json-limit", "P4", bioreToolkitBrand, "P4", bioreToolkitApp, day.AddDate(0, 0, 3), 1)
	const path = "/admin/execution-timing"
	for _, tc := range []struct {
		name, query, state string
		count              float64
		average, total     any
	}{
		{"omitted start across modules", "to=" + endDate, "AVAILABLE", 3, float64(200), float64(601)},
		{"old caller with inclusive start and end", "to=" + endDate + "&from=" + endDate, "AVAILABLE", 2, float64(251), float64(501)},
		{"P1 omits start", "to=" + endDate + "&module_id=P1", "AVAILABLE", 2, float64(150), float64(300)},
		{"P1 honors explicit start", "to=" + endDate + "&module_id=P1&from=" + endDate, "AVAILABLE", 1, float64(200), float64(200)},
		{"P4 ignores summary module", "to=" + endDate + "&module_id=P4", "AVAILABLE", 1, float64(301), float64(301)},
		{"P2 has no publisher", "to=" + endDate + "&module_id=P2", "NOT_CONNECTED", 0, nil, nil},
		{"P3 has no publisher", "to=" + endDate + "&module_id=P3", "NOT_CONNECTED", 0, nil, nil},
		{"P4 publisher precedes sample", "to=2025-12-01&module_id=P4", "NO_DATA", 0, nil, nil},
		{"brand and module intersect", "to=" + endDate + "&module_id=P1&brand_id=another", "NOT_CONNECTED", 0, nil, nil},
		{"zero is an observed duration", "from=2025-12-04&to=2025-12-04&module_id=P4", "AVAILABLE", 1, float64(0), float64(0)},
		{"unsafe sum leaves count and average intact", "from=2025-12-05&to=2025-12-05&module_id=P4", "AVAILABLE", 2, float64(4503599627370496), nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := mgRequest(t, app, "GET", path+"?"+tc.query, "admin", "", nil, 200)
			if got["timing_state"] != tc.state || got["execution_count"] != tc.count || got["execution_avg_ms"] != tc.average || got["execution_total_ms"] != tc.total {
				t.Fatalf("unexpected scoped timing: %v", got)
			}
		})
	}
	mgRequest(t, app, "GET", path+"?to="+endDate+"&module_id=P1", "user", "", nil, 403)
	for _, query := range []string{
		"module_id=P1", "to=", "to=" + endDate + "&from=", "to=" + endDate + "&from=2025-12-03",
		"to=" + endDate + "&from=invalid", "to=" + endDate + "&module_id=", "to=" + endDate + "&module_id=P5",
		"to=" + endDate + "&module_id=p1", "to=" + endDate + "&module_id=P1&module_id=P4",
	} {
		t.Run(query, func(t *testing.T) {
			mgRequest(t, app, "GET", path+"?"+query, "admin", "", nil, 422)
		})
	}
}

func TestExecutionTimingAverageRoundsExactHalfIndependentOfRowOrder(t *testing.T) {
	for _, samples := range [][]int64{{0, 7, 0, 0, 6, 2}, {2, 6, 0, 0, 7, 0}} {
		var measured measuredAverage
		for _, sample := range samples {
			measured.add(json.RawMessage(fmt.Sprint(sample)), json.RawMessage(`"2020-01-01T00:00:00Z"`), nil, time.Now())
		}
		if got := measured.average(); got == nil || *got != 3 {
			t.Fatalf("15 ms across six samples must round to 3 ms, samples %v", samples)
		}
	}
}
