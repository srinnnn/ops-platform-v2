package core

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
)

const (
	weeklyTestBrand       = "synthetic-tory"
	weeklyTestTasks       = "/service-task-workspaces/P1/" + tbChannelWeeklyApp + "/" + weeklyTestBrand + "/tasks"
	weeklyTestEntry       = "/me/workbench-task-entry?brand_id=" + weeklyTestBrand + "&application_id=" + tbChannelWeeklyApp
	weeklyTestDictionary  = "/brands/" + weeklyTestBrand + "/channel-weekly-dictionary"
	weeklyTestPermissions = "/me/permissions?brand_id=" + weeklyTestBrand + "&module_id=P1&application_id=" + tbChannelWeeklyApp
)

var weeklyTestActions = []string{"view", "execute", "dictionary.read", "file.upload", "file.download", "file.metadata.read", "edit"}

func weeklyTestKey(n byte) string {
	return base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{n}, 32))
}

func weeklyTestConfig() *SharedWorkloadConfig {
	return &SharedWorkloadConfig{
		ServiceID: "test-workload", VerifierRef: "test-archive", SigningKeyRef: "test-sign", WorkspaceVerifierRef: "test-biore",
		WorkspaceScopes: []TaskWorkspaceScope{{ModuleID: "P1", ApplicationID: tbChannelWeeklyApp, BrandID: weeklyTestBrand, VerifierRef: "test-weekly"}},
	}
}

func weeklyTestApp(t *testing.T) *App {
	t.Helper()
	seed := testApp(t)
	if err := MigrateTaskBindings(seed.DB); err != nil {
		t.Fatal(err)
	}
	if err := MigrateTaskWorkspaces(seed.DB); err != nil {
		t.Fatal(err)
	}
	for _, row := range []any{
		&Brand{ID: weeklyTestBrand, Name: "ToryBurch", VerificationStatus: "VERIFIED", Status: "ACTIVE", Epoch: 1, Revision: 1},
		&Application{ID: tbChannelWeeklyApp, ModuleID: "P1", Active: true, Actions: weeklyTestActions},
		&BrandApplication{BrandID: weeklyTestBrand, ApplicationID: tbChannelWeeklyApp, Active: true},
		&Employee{ID: "peer", Status: "ACTIVE", Revision: 1},
	} {
		if err := seed.DB.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	for _, employee := range []string{"user", "peer"} {
		for _, row := range []any{
			&BrandMembership{EmployeeID: employee, BrandID: weeklyTestBrand, Active: true, Confirmed: true, Epoch: 1},
			&ModuleMembership{EmployeeID: employee, BrandID: weeklyTestBrand, ModuleID: "P1", Active: true, Confirmed: true, Epoch: 1},
			&Grant{ID: "weekly-" + employee, EmployeeID: employee, BrandID: weeklyTestBrand, ModuleID: "P1", ApplicationID: tbChannelWeeklyApp, Actions: weeklyTestActions, Status: "ACTIVE", Epoch: 1, StartsAt: syntheticGrantStart()},
		} {
			if err := seed.DB.Create(row).Error; err != nil {
				t.Fatal(err)
			}
		}
	}
	users := seed.Identity.(*SyntheticIdentity).Principals
	users["peer"] = Principal{Subject: "peer", Kind: "employee", EmployeeID: "peer"}
	users["service"] = Principal{Subject: "test", Kind: "service", SourceApplication: "ops-p1-data"}
	cfg := seed.Config
	cfg.EnableLocal, cfg.SharedNASRoot, cfg.SharedWorkload = false, t.TempDir(), weeklyTestConfig()
	vault := &MemoryVault{Values: map[string]string{
		"test-archive": textHash(weeklyTestKey(1)), "test-biore": textHash(weeklyTestKey(2)), "test-weekly": textHash(weeklyTestKey(3)),
	}}
	a, err := NewApp(cfg, seed.DB, vault, seed.Identity)
	if err != nil {
		t.Fatal(err)
	}
	return a
}

func weeklyTestGrant(t *testing.T, a *App, actions []string) {
	t.Helper()
	if err := a.DB.Model(&Grant{}).Where("id = ?", "weekly-user").Updates(Grant{Actions: actions}).Error; err != nil {
		t.Fatal(err)
	}
}

func weeklyTestCreate(t *testing.T, a *App, actor, task, key, summary string, status int) map[string]any {
	t.Helper()
	raw, err := json.Marshal(createWorkspaceRequest{TaskID: task, EmployeeID: actor, IdempotencyKey: key, RequestSHA256: textHash(task + summary), Payload: json.RawMessage("{}"), Summary: json.RawMessage(summary)})
	if err != nil {
		t.Fatal(err)
	}
	return archiveTestRequest(t, a, "POST", weeklyTestTasks, weeklyTestKey(3), bytes.NewReader(raw), nil, status)
}

func TestChannelWeeklyScopeAndWorkbench(t *testing.T) {
	for _, change := range []func(*TaskWorkspaceScope){
		func(w *TaskWorkspaceScope) { w.BrandID = "UNVERIFIED" },
		func(w *TaskWorkspaceScope) { w.ModuleID = "P4" },
		func(w *TaskWorkspaceScope) { w.ApplicationID = "other" },
		func(w *TaskWorkspaceScope) { w.Report = "916" },
		func(w *TaskWorkspaceScope) { w.VerifierRef = "test-archive" },
		func(w *TaskWorkspaceScope) { w.VerifierRef = "test-biore" },
	} {
		cfg := Config{Mode: "test", SharedWorkload: weeklyTestConfig()}
		change(&cfg.SharedWorkload.WorkspaceScopes[0])
		if cfg.validateSharedWorkload() == nil {
			t.Fatal("invalid workspace accepted")
		}
	}
	cfg := Config{Mode: "test", SharedWorkload: weeklyTestConfig()}
	second := cfg.SharedWorkload.WorkspaceScopes[0]
	second.BrandID, second.VerifierRef = "other-brand", "other-workspace"
	cfg.SharedWorkload.WorkspaceScopes = append(cfg.SharedWorkload.WorkspaceScopes, second)
	if cfg.validateSharedWorkload() == nil {
		t.Fatal("two weekly workspaces accepted")
	}
	if (SharedTaskScope{ModuleID: "P1", BrandID: weeklyTestBrand, ApplicationID: tbChannelWeeklyApp, Report: "916", TaskID: "test"}).valid() {
		t.Fatal("shared credential path must stay closed")
	}

	a := weeklyTestApp(t)
	check := func(reason, entry string) {
		t.Helper()
		out := mgRequest(t, a, "GET", weeklyTestEntry, "user", "", nil, 200)
		if out["entry"] != entry || out["reason"] != reason || out["module_id"] != "P1" {
			t.Fatal(out)
		}
	}
	check("AVAILABLE", "TB_CHANNEL_WEEKLY")
	mgRequest(t, a, "GET", weeklyTestEntry, "admin", "", nil, 404)
	mgRequest(t, a, "GET", weeklyTestEntry, "service", "", nil, 403)
	for _, missing := range []string{"execute", "file.upload", "dictionary.read", "view"} {
		actions := slices.DeleteFunc(slices.Clone(weeklyTestActions), func(v string) bool { return v == missing })
		weeklyTestGrant(t, a, actions)
		if missing == "view" {
			mgRequest(t, a, "GET", weeklyTestEntry, "user", "", nil, 404)
		} else {
			check("NO_EXECUTE_PERMISSION", "")
		}
		if missing == "dictionary.read" || missing == "view" {
			mgRequest(t, a, "GET", weeklyTestDictionary, "user", "", nil, 403)
		}
	}
	weeklyTestGrant(t, a, weeklyTestActions)
	for _, b := range []Brand{
		{Name: "Thom Browne", Aliases: []string{"TB"}, VerificationStatus: "VERIFIED"},
		{Name: "TB", VerificationStatus: "VERIFIED"},
		{Name: "Tory Burch", VerificationStatus: "PENDING"},
	} {
		if err := a.DB.Model(&Brand{}).Where("id = ?", weeklyTestBrand).Updates(b).Error; err != nil {
			t.Fatal(err)
		}
		mgRequest(t, a, "GET", weeklyTestEntry, "user", "", nil, 404)
		mgRequest(t, a, "GET", weeklyTestDictionary, "user", "", nil, 404)
		archiveTestRequest(t, a, "GET", weeklyTestTasks+"/tb-rules-2", weeklyTestKey(3), nil, nil, 403)
		weeklyTestCreate(t, a, "user", "a", "a", "{}", 404)
	}
	if err := a.DB.Model(&Brand{}).Where("id = ?", weeklyTestBrand).Update("verification_status", "VERIFIED").Error; err != nil {
		t.Fatal(err)
	}
	check("AVAILABLE", "TB_CHANNEL_WEEKLY")
	a.taskWorkspaceGrants = nil
	check("NOT_RELEASED", "")
	mgRequest(t, a, "GET", weeklyTestDictionary, "user", "", nil, 404)
	grants := mgRequest(t, a, "GET", weeklyTestPermissions, "user", "", nil, 200)
	if len(grants["permissions"].([]any)) != 0 {
		t.Fatal("unregistered scope visible")
	}
}

func TestChannelWeeklyDictionaryOnlyProjectsModelNames(t *testing.T) {
	a := weeklyTestApp(t)
	mgRequest(t, a, "GET", weeklyTestDictionary, "", "", nil, 401)
	mgRequest(t, a, "GET", weeklyTestDictionary, "service", "", nil, 403)
	mgRequest(t, a, "GET", weeklyTestDictionary, "admin", "", nil, 404)
	mgRequest(t, a, "GET", strings.Replace(weeklyTestDictionary, weeklyTestBrand, "other", 1), "user", "", nil, 404)
	mgRequest(t, a, "GET", weeklyTestDictionary+"?dataset=other", "user", "", nil, 422)
	mgRequest(t, a, "GET", "/brands/"+weeklyTestBrand+"/field-dictionary?application_id="+tbChannelWeeklyApp, "user", "", nil, 403)
	mgRequest(t, a, "GET", "/admin/platform-dictionary?platform=tencent-youshu", "user", "", nil, 403)
	weeklyTestGrant(t, a, []string{"view", "dictionary.read"})
	response := mgRequest(t, a, "GET", weeklyTestDictionary, "user", "", nil, 200)
	fields := response["fields"].(map[string]any)
	uv, paid := fields["uv"].([]any), fields["paid"].([]any)
	if len(response) != 3 || response["version"] != channelWeeklyCatalog || response["sha256"] != platformDictionaryDigests[channelWeeklyCatalog] ||
		len(fields) != 2 || len(uv) != 24 || len(paid) != 25 || uv[1] != "一级渠道" || paid[2] != "渠道描述" || paid[18] != "UV价值" {
		t.Fatal(response)
	}
	catalogs, _, err := loadPlatformDictionaries(platformDictionaryFiles)
	if err != nil {
		t.Fatal(err)
	}
	c := catalogs[channelWeeklyCatalog]
	matched := 0
	for _, d := range c.Datasets {
		if d.Locator.ReportID == nil || *d.Locator.ReportID != "916" {
			continue
		}
		for i, f := range d.ModelFields {
			slot, ok := map[int64]string{35605880: "uv", 35605737: "paid"}[f.WidgetID]
			if !ok {
				continue
			}
			if fields[slot].([]any)[f.Position] != f.Name {
				t.Fatalf("mismatch %s at %d", slot, f.Position)
			}
			matched++
			if matched == 1 {
				d.ModelFields[i].Position = -1
				if _, err := channelWeeklyDictionary(c); err == nil {
					t.Fatal("invalid model position accepted")
				}
				d.ModelFields[i] = f
			}
		}
	}
	if matched != 49 {
		t.Fatal(matched)
	}
	if _, err := channelWeeklyDictionary(catalogs["2026-12-11-evidence-v2"]); err == nil {
		t.Fatal("wrong dictionary version accepted")
	}
}

func TestChannelWeeklyRulePublicationIsImmutableAndScoped(t *testing.T) {
	a := weeklyTestApp(t)
	const rule = "tb-rules-2"
	const summary = `{"kind":"channel_rules","version":2}`
	const third = `{"kind":"channel_rules","version":3}`
	token := weeklyTestKey(3)
	weeklyTestGrant(t, a, slices.DeleteFunc(slices.Clone(weeklyTestActions), func(v string) bool { return v == "edit" }))
	weeklyTestCreate(t, a, "user", rule, "publication", summary, 403)
	weeklyTestGrant(t, a, weeklyTestActions)
	weeklyTestCreate(t, a, "user", "tb-rules-3", "third", third, 409)
	weeklyTestCreate(t, a, "user", "tb-rules-1", "first", summary, 422)
	weeklyTestCreate(t, a, "user", "tb-rules-02", "noncanonical", summary, 422)
	weeklyTestCreate(t, a, "user", rule, "bad", third, 422)
	weeklyTestCreate(t, a, "user", rule, "bad", "{}", 422)
	weeklyTestCreate(t, a, "user", rule, "publication", summary, 201)
	weeklyTestCreate(t, a, "user", rule, "publication", summary, 200)
	replay, err := json.Marshal(createWorkspaceRequest{TaskID: "tb-rules-3", EmployeeID: "user", IdempotencyKey: "publication",
		RequestSHA256: textHash(rule + summary), Payload: json.RawMessage("{}"), Summary: json.RawMessage(third)})
	if err != nil {
		t.Fatal(err)
	}
	archiveTestRequest(t, a, "POST", weeklyTestTasks, token, bytes.NewReader(replay), nil, 409)
	weeklyTestCreate(t, a, "peer", rule, "conflict", summary, 409)
	weeklyTestCreate(t, a, "peer", "tb-rules-3", "third", third, 201)
	weeklyTestCreate(t, a, "user", "normal", "normal", "{}", 201)
	path := weeklyTestTasks + "/" + rule
	archiveTestRequest(t, a, "PUT", path, token, strings.NewReader(`{"expected_revision":1,"payload":{},"summary":{}}`), nil, 403)
	archiveTestRequest(t, a, "GET", path+"/files/test", token, nil, nil, 403)
	archiveTestRequest(t, a, "GET", path, weeklyTestKey(1), nil, nil, 401)
	archiveTestRequest(t, a, "GET", path, weeklyTestKey(2), nil, nil, 403)
	if err := a.DB.Model(&Employee{}).Where("id = ?", "user").Update("status", "DISABLED").Error; err != nil {
		t.Fatal(err)
	}
	got := archiveTestRequest(t, a, "GET", path, token, nil, nil, 200)
	if got["revision"] != float64(1) || got["employee_id"] != "user" {
		t.Fatal(got)
	}
	archiveTestRequest(t, a, "GET", weeklyTestTasks+"/normal", token, nil, nil, 403)
	archiveTestRequest(t, a, "GET", weeklyTestTasks+"?employee_id=user", token, nil, nil, 403)
	archiveTestRequest(t, a, "GET", weeklyTestTasks+"/tb-rules-4", token, nil, nil, 404)
	if err := a.DB.Model(&BrandApplication{}).Where("brand_id = ?", weeklyTestBrand).Update("active", false).Error; err != nil {
		t.Fatal(err)
	}
	archiveTestRequest(t, a, "GET", path, token, nil, nil, 403)
	var published []AuditEvent
	if err := a.DB.Where("application_id = ? AND brand_id = ? AND action = ?", tbChannelWeeklyApp, weeklyTestBrand, "channel_weekly.rules.publish").Find(&published).Error; err != nil {
		t.Fatal(err)
	}
	if len(published) != 2 {
		t.Fatalf("publication events: %d", len(published))
	}
	for _, event := range published {
		expected := map[string]string{rule: "user", "tb-rules-3": "peer"}
		task := event.Details["task_id"].(string)
		if expected[task] != event.ActorID {
			t.Fatal(event)
		}
	}
}

func TestChannelWeeklyWorkspaceFilesTimingAndAudit(t *testing.T) {
	a := weeklyTestApp(t)
	token := weeklyTestKey(3)
	const task = "run"
	const resource = weeklyTestTasks + "/" + task
	const timingPath = "/admin/execution-timing?from=2025-12-01&to=2025-12-02&module_id=P1&brand_id=" + weeklyTestBrand
	if result := mgRequest(t, a, "GET", timingPath, "admin", "", nil, 200); result["timing_state"] != "NO_DATA" {
		t.Fatal(result)
	}
	weeklyTestCreate(t, a, "user", task, "weekly", "{}", 201)
	weeklyTestCreate(t, a, "user", task, "weekly", "{}", 200)
	weeklyTestCreate(t, a, "peer", task, "other", "{}", 409)
	archiveTestRequest(t, a, "GET", resource, weeklyTestKey(2), nil, nil, 403)
	archiveTestRequest(t, a, "GET", strings.Replace(resource, weeklyTestBrand, "other", 1), token, nil, nil, 403)
	archiveTestRequest(t, a, "GET", strings.Replace(resource, tbChannelWeeklyApp, bioreDailyApp, 1), token, nil, nil, 403)
	for _, op := range []string{"uv", "paid"} {
		path := resource + "/files/" + op
		headers := map[string]string{
			"Content-Type": "application/octet-stream", "Content-Disposition": "attachment; filename=" + op + ".xlsx",
			"X-File-Role": "result", "X-File-SHA256": textHash("sample"), "X-File-Size": "6",
		}
		file := archiveTestRequest(t, a, "PUT", path, token, strings.NewReader("sample"), headers, 201)
		replay := archiveTestRequest(t, a, "PUT", path, token, strings.NewReader("sample"), headers, 200)
		if file["file_id"] != replay["file_id"] || file["scope"].(map[string]any)["report"] != nil {
			t.Fatal(replay)
		}
		id := file["file_id"].(string)
		meta := "/files/" + id + "/metadata?brand_id=" + weeklyTestBrand
		auth := "/files/" + id + "/access-authorizations"
		mgRequest(t, a, "GET", meta, "user", "", nil, 200)
		mgRequest(t, a, "GET", meta, "peer", "", nil, 404)
		request := map[string]string{"brand_id": weeklyTestBrand, "operation": "DOWNLOAD", "reason": "fixture"}
		mgRequest(t, a, "POST", auth, "peer", newID(), request, 404)
		access := mgRequest(t, a, "POST", auth, "user", newID(), request, 201)
		download := "/files/" + id + "/content?brand_id=" + weeklyTestBrand + "&authorization_id=" + access["authorization_id"].(string)
		mgRequest(t, a, "GET", download, "peer", "", nil, 404)
		r := httptest.NewRequest("GET", "/api/core/v1"+download, nil)
		r.Header.Set("X-Synthetic-Identity", "user")
		w := httptest.NewRecorder()
		a.ServeHTTP(w, r)
		if w.Code != 200 || w.Body.String() != "sample" {
			t.Fatalf("download %d %s", w.Code, w.Body)
		}
	}
	update, err := json.Marshal(map[string]any{
		"expected_revision": 1, "payload": map[string]any{}, "summary": map[string]any{
			"task_id": task, "application_id": tbChannelWeeklyApp, "brand_id": weeklyTestBrand,
			"executionFinishedAt": "2025-12-01T03:00:00Z", "deliveryFinishedAt": "2025-12-01T04:00:00Z",
			"timing": map[string]any{"executionMs": 20, "deliveryMs": 100},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	archiveTestRequest(t, a, "PUT", resource, token, bytes.NewReader(update), nil, 200)
	archiveTestRequest(t, a, "PUT", resource, token, bytes.NewReader(update), nil, 409)
	stats := mgRequest(t, a, "GET", timingPath, "admin", "", nil, 200)
	if stats["timing_state"] != "AVAILABLE" || stats["execution_avg_ms"] != float64(20) || stats["delivery_avg_ms"] != float64(100) {
		t.Fatal(stats)
	}
	for action, want := range map[string]int64{"file.upload": 2, "file.download": 2, "workspace.create": 1, "workspace.update": 1} {
		var count int64
		if err := a.DB.Model(&AuditEvent{}).Where("application_id = ? AND brand_id = ? AND actor_id = ? AND action = ?", tbChannelWeeklyApp, weeklyTestBrand, "user", action).Count(&count).Error; err != nil || count != want {
			t.Fatalf("%s: %d %v", action, count, err)
		}
	}
}
