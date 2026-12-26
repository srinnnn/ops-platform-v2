package core

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"strings"
	"testing"

	"gorm.io/gorm"
)

func seedRetiredDailyScope(t *testing.T, seed *App, apps map[string]bool, s TaskWorkspaceScope) {
	t.Helper()
	if !retiredReportApplication(s.ApplicationID) {
		t.Fatal("expected retired application")
	}
	if !apps[s.ApplicationID] {
		input := map[string]any{"application_id": s.ApplicationID, "module_id": s.ModuleID, "name": s.ApplicationID, "actions": []string{"view", "execute"}}
		mgWrite(t, seed, "POST", "/applications", input, 422)
		// Preserve the pre-upgrade state after verifying rejection.
		if err := seed.DB.Create(&Application{ID: s.ApplicationID, ModuleID: s.ModuleID, Name: s.ApplicationID, Actions: []string{"view", "execute"}, Active: true, Revision: 1}).Error; err != nil {
			t.Fatal(err)
		}
		apps[s.ApplicationID] = true
	}
	if err := seed.DB.Create(&Brand{ID: s.BrandID, Name: s.BrandID, Status: "ACTIVE", Epoch: 1, Revision: 1}).Error; err != nil {
		t.Fatal(err)
	}
	path := "/brands/" + s.BrandID + "/applications/" + s.ApplicationID
	opening := map[string]any{"module_id": s.ModuleID, "enabled": true, "expected_revision": 0, "reason": "fixture"}
	mgWrite(t, seed, "PUT", path, opening, 403)
	if err := seed.DB.Create(&BrandApplication{BrandID: s.BrandID, ApplicationID: s.ApplicationID, Active: true, Revision: 1}).Error; err != nil {
		t.Fatal(err)
	}
}

func TestRetiredDailyWorkspacesRejectHistoricalCredentials(t *testing.T) {
	seed := testApp(t)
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
		ServiceID: "fixture", SigningKeyRef: "archive-sign", VerifierRef: "archive-verify", WorkspaceVerifierRef: "current-workspace",
		WorkspaceScopes: []TaskWorkspaceScope{
			{ModuleID: "P1", ApplicationID: pairedDailyWorkspaceApp, BrandID: "11111111111111111111111111111111", VerifierRef: "daily-first"},
			{ModuleID: "P1", ApplicationID: pairedDailyWorkspaceApp, BrandID: "22222222222222222222222222222222", VerifierRef: "daily-second"},
			{ModuleID: "P1", ApplicationID: legacyDailyApp, BrandID: "77777777777777777777777777777777", VerifierRef: "daily-third"},
		},
	}
	current := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{1}, 32))
	values := map[string]string{"archive-verify": textHash("archive-only"), "current-workspace": textHash(current)}
	creds := map[string]string{}
	apps := map[string]bool{}
	for i, s := range cfg.SharedWorkload.WorkspaceScopes {
		seedRetiredDailyScope(t, seed, apps, s)
		creds[s.VerifierRef] = base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{byte(32 + i)}, 32))
		values[s.VerifierRef] = textHash(creds[s.VerifierRef])
	}
	app, err := NewApp(cfg, seed.DB, &MemoryVault{Values: values}, seed.Identity)
	if err != nil {
		t.Fatal(err)
	}
	// A valid credential for a current workspace cannot read retired rules.
	path := "/service-task-workspaces/P4/" + "p4-legacy-review" + "/" + "77777777777777777777777777777777" + "/tasks/legacy-daily/report-rules"
	checkHistoricalWorkspaceRequest(t, app, "GET", path, current, nil, 403)
	for _, s := range cfg.SharedWorkload.WorkspaceScopes {
		t.Run(s.VerifierRef, func(t *testing.T) {
			scope := workspaceScope{service: cfg.SharedWorkload.ServiceID, module: s.ModuleID, app: s.ApplicationID, brand: s.BrandID, report: s.Report}
			if err := scope.authorize(seed.DB, "admin", "execute"); err == nil || err.Error() != "BRAND_NOT_ENABLED" {
				t.Fatal("retired application unexpectedly available to administrator", err)
			}
			row := seedHistoricalDailyWorkspace(t, seed.DB, scope, "admin", "legacy-daily")
			checkRetiredDailyWorkspace(t, app, scope, row, creds[s.VerifierRef])
			checkRetiredDailyRecovery(t, app, scope, creds[s.VerifierRef])
		})
	}
}

// Reconstruct a pre-upgrade row without enabling the retired creation endpoint.
func seedHistoricalDailyWorkspace(t *testing.T, db *gorm.DB, s workspaceScope, owner, task string) serviceTaskWorkspace {
	t.Helper()
	row := serviceTaskWorkspace{
		TaskKey: s.key("task", task), OwnerKey: s.key("request", owner, task), EmployeeScope: s.key("employee", owner),
		CreationNonce: newID(), TaskID: task, EmployeeID: owner, IdempotencyKey: task, RequestSHA256: textHash(task),
		Revision: 1, Payload: `{"state":"queued"}`, Summary: `{"state":"queued"}`,
	}
	if err := db.Create(&row).Error; err != nil {
		t.Fatal(err)
	}
	return row
}

func checkRetiredDailyWorkspace(t *testing.T, a *App, s workspaceScope, row serviceTaskWorkspace, bearer string) {
	t.Helper()
	base := "/service-task-workspaces/" + s.module + "/" + s.app + "/" + s.brand + "/tasks"
	item := base + "/" + row.TaskID
	newTask := row.TaskID + "-new"
	create := createWorkspaceRequest{TaskID: newTask, EmployeeID: row.EmployeeID, IdempotencyKey: newTask, RequestSHA256: textHash(newTask), Payload: json.RawMessage("{}"), Summary: json.RawMessage("{}")}
	update := replaceWorkspaceRequest{ExpectedRevision: row.Revision, Payload: json.RawMessage("{}"), Summary: json.RawMessage("{}")}
	archiveTestRequest(t, a, "GET", base, bearer, nil, nil, 403)
	archiveTestRequest(t, a, "GET", base+"?employee_id="+row.EmployeeID, bearer, nil, nil, 403)
	checkHistoricalWorkspaceRequest(t, a, "POST", base, bearer, mustJSON(create), 403)
	archiveTestRequest(t, a, "GET", item, bearer, nil, nil, 403)
	checkHistoricalWorkspaceRequest(t, a, "PUT", item, bearer, mustJSON(update), 403)
	archiveTestRequest(t, a, "GET", item+"/files/source", bearer, nil, nil, 403)
	archiveTestRequest(t, a, "GET", item+"/files/source/content", bearer, nil, nil, 403)
	archiveTestRequest(t, a, "PUT", item+"/files/source", bearer, strings.NewReader("fixture"), map[string]string{
		"Content-Type": "application/octet-stream", "Content-Disposition": "attachment; filename=fixture.xlsx",
		"X-File-Role": "original", "X-File-SHA256": textHash("fixture"), "X-File-Size": "7",
	}, 403)
	checkHistoricalWorkspaceRequest(t, a, "GET", item+"/report-rules", "", nil, 401)
	checkHistoricalWorkspaceRequest(t, a, "GET", item+"/report-rules", bearer, nil, 403)
	if stored, err := findWorkspace(a.DB, s, row.TaskID); err != nil || stored != row {
		t.Fatal("denial changed a historical workspace", err)
	}
	var count int64
	if err := a.DB.Model(&serviceTaskWorkspace{}).Where("task_key = ?", s.key("task", newTask)).Count(&count).Error; err != nil || count != 0 {
		t.Fatal("denial created a workspace", err)
	}
	if err := a.DB.Model(&FileRecord{}).Where("brand_id = ? AND application_id = ? AND task_id = ?", s.brand, s.app, row.TaskID).Count(&count).Error; err != nil || count != 0 {
		t.Fatal("denial archived a file", err)
	}
}

func checkMissingHistoricalRules(t *testing.T, a *App, base, archiveBearer, bearer string) {
	t.Helper()
	checkHistoricalWorkspaceRequest(t, a, "GET", base+"/missing/report-rules", archiveBearer, nil, 401)
	checkHistoricalWorkspaceRequest(t, a, "GET", strings.Replace(base, "77777777777777777777777777777777", "another-brand", 1)+"/missing/report-rules", bearer, nil, 403)
	checkHistoricalWorkspaceRequest(t, a, "GET", base+"/missing/report-rules", bearer, nil, 403)
}

// Reopening Core must not revive a retired workspace, even when the employee
// still has active membership and a historical execute grant.
func checkRetiredDailyRecovery(t *testing.T, a *App, s workspaceScope, bearer string) {
	t.Helper()
	const user = "user"
	grant := Grant{ID: newID(), EmployeeID: user, BrandID: s.brand, ModuleID: s.module, ApplicationID: s.app, Epoch: 1, Actions: []string{"execute"}, Status: "ACTIVE", StartsAt: syntheticGrantStart(), Revision: 1}
	for _, model := range []any{
		&BrandMembership{EmployeeID: user, BrandID: s.brand, Active: true, Confirmed: true, Epoch: 1, Revision: 1},
		&ModuleMembership{EmployeeID: user, BrandID: s.brand, ModuleID: s.module, Active: true, Confirmed: true, Epoch: 1, Revision: 1},
		&grant,
	} {
		if err := a.DB.Create(model).Error; err != nil {
			t.Fatal(err)
		}
	}
	if err := s.authorize(a.DB, user, "execute"); err == nil || err.Error() != "BRAND_NOT_ENABLED" {
		t.Fatal("historical employee grant re-enabled retired application", err)
	}
	before := seedHistoricalDailyWorkspace(t, a.DB, s, user, newID())
	checkRetiredDailyWorkspace(t, a, s, before, bearer)
	for _, verify := range []func(*gorm.DB) error{MigrateTaskWorkspaces, checkHASchema} {
		if err := verify(a.DB); err != nil {
			t.Fatal(err)
		}
	}
	reopened, err := NewApp(a.Config, a.DB, a.Vault, a.Identity)
	if err != nil {
		t.Fatal(err)
	}
	checkRetiredDailyWorkspace(t, reopened, s, before, bearer)
	newer := seedHistoricalDailyWorkspace(t, a.DB, s, user, newID())
	if err := s.checkBinding(a.DB, newer, true); err != nil {
		t.Fatal(err)
	}
	if err := a.DB.Create(&serviceTaskBinding{ID: bindingID(s.service, newer.TaskID), ServiceID: s.service, EmployeeID: user,
		SharedTaskScope: SharedTaskScope{ModuleID: s.module, ApplicationID: s.app, BrandID: s.brand, TaskID: newer.TaskID, Report: s.report}, Revoked: true}).Error; err != nil {
		t.Fatal(err)
	}
	if err := s.checkBinding(a.DB, newer, true); err == nil || err.Error() != "PERMISSION_DENIED" {
		t.Fatal("revoked binding was accepted", err)
	}
	checkRetiredDailyWorkspace(t, reopened, s, newer, bearer)
	if err := a.DB.Model(&grant).Update("status", "REVOKED").Error; err != nil {
		t.Fatal(err)
	}
	checkRetiredDailyWorkspace(t, reopened, s, before, bearer)
}
