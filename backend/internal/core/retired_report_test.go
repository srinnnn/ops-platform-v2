package core

import (
	"bytes"
	"encoding/json"
	"strings"
	"testing"
)

// Exercise the file handlers with synthetic P1 identities in memory. The
// public configuration must still reject each of these scopes.
func installFileTestGrants(t *testing.T, a *App, fixture *SharedWorkloadConfig, vault *MemoryVault) {
	t.Helper()
	grants, err := loadWorkspaceGrants(fixture, vault, vault.Values[fixture.VerifierRef])
	if err != nil {
		t.Fatal(err)
	}
	for s, g := range grants {
		if s.module == "P1" {
			if retiredReportApplication(s.application) || (s.application != "fixture-period" && s.application != "fixture-files") {
				t.Fatal("unexpected fixture application")
			}
			candidate := *a.Config.SharedWorkload
			candidate.WorkspaceScopes = []TaskWorkspaceScope{{
				ModuleID: "P1", BrandID: s.brand, ApplicationID: s.application, VerifierRef: "fixture-verifier",
			}}
			if candidate.validateWorkspaceScopes(nil) == nil {
				t.Fatal("unregistered fixture accepted by runtime")
			}
			a.taskWorkspaceGrants[s] = g
		}
	}
}

func testRetiredReportAccess(t *testing.T, legacy string) {
	t.Helper()
	a, brand := armSeed(t)
	actions := []string{"view", "execute", "dictionary.read", "file.upload"}
	for _, id := range []string{legacy, strings.ToUpper(legacy)} {
		mgWrite(t, a, "POST", "/applications", map[string]any{"application_id": id, "module_id": "P1", "name": "Fixture", "actions": actions}, 422)
	}
	var count int64
	if err := a.DB.Model(&Application{}).Where("id = ?", legacy).Count(&count).Error; err != nil || count != 0 {
		t.Fatal("retired application was registered", err)
	}
	// Model an earlier installation with a still-active opening and employee grant.
	for _, row := range []any{
		&Application{ID: legacy, ModuleID: "P1", Name: "Former report", Active: true, Actions: actions, Revision: 1},
		&BrandApplication{BrandID: brand, ApplicationID: legacy, Active: true, Revision: 1},
		&Grant{ID: newID(), BrandID: brand, EmployeeID: "user", ModuleID: "P1", ApplicationID: legacy, Actions: actions, Status: "ACTIVE", Epoch: 1, StartsAt: syntheticGrantStart(), Revision: 1},
	} {
		if err := a.DB.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	for _, actor := range []string{"user", "admin"} {
		for _, action := range actions {
			if err := authorize(a.DB, Principal{Kind: "employee", EmployeeID: actor}, brand, "P1", legacy, action); !isAuthorizationDenial(err) {
				t.Fatalf("%s: action %s returned %v", actor, action, err)
			}
		}
		query := "?brand_id=" + brand + "&module_id=P1&application_id=" + legacy
		mgRequest(t, a, "GET", "/me/permissions"+query, actor, "", nil, 403)
		permissions := mgRequest(t, a, "GET", "/me/permissions?brand_id="+brand, actor, "", nil, 200)
		visible, _ := json.Marshal(permissions["permissions"])
		if bytes.Contains(visible, []byte(legacy)) {
			t.Fatal("old permission returned")
		}
		apps := mgRequest(t, a, "GET", "/applications?brand_id="+brand, actor, "", nil, 200)
		data, _ := json.Marshal(apps)
		if bytes.Contains(data, []byte(legacy)) {
			t.Fatal("retired application listed")
		}
	}
	catalog := mgRequest(t, a, "GET", "/applications", "admin", "", nil, 200)
	raw, _ := json.Marshal(catalog)
	if bytes.Contains(raw, []byte(legacy)) {
		t.Fatal("retired application listed in admin catalog")
	}
	opening := "/brands/" + brand + "/applications/" + legacy
	mgWrite(t, a, "PUT", opening, map[string]any{"module_id": "P1", "enabled": true, "expected_revision": 1, "reason": "fixture"}, 403)
	mgWrite(t, a, "PATCH", "/applications/"+legacy, map[string]any{"active": true, "expected_revision": 1, "reason": "fixture"}, 403)
	mgWrite(t, a, "POST", "/employees/user/grants", map[string]any{"brand_id": brand, "module_id": "P1", "application_id": legacy, "actions": actions, "expected_revision": 1, "reason": "fixture"}, 403)
	scope := SharedTaskScope{BrandID: brand, ModuleID: "P1", ApplicationID: legacy, TaskID: "fixture", Report: "daily"}
	if scope.valid() {
		t.Fatal("retired scope can receive a new credential")
	}
	worker := armReady(t, a)
	retired := armBody(brand, "retired")
	retired["application_id"] = legacy
	mgRequest(t, a, "POST", "/automation/executions", "service", "", retired, 403)
	if err := a.DB.Model(&Execution{}).Count(&count).Error; err != nil || count != 0 {
		t.Fatal("a rejected execution reached the queue", err)
	}
	// Reproduce a previously authorized job that remained queued during the upgrade.
	mgRequest(t, a, "POST", "/automation/executions", "service", "", armBody(brand, "queued"), 202)
	var queued Execution
	if err := a.DB.Take(&queued, "state = ?", "QUEUED").Error; err != nil {
		t.Fatal(err)
	}
	queued.Envelope["application_id"] = legacy
	if err := a.DB.Save(&queued).Error; err != nil {
		t.Fatal(err)
	}
	claim := func(key string) map[string]any {
		return mgRequest(t, a, "POST", "/automation/resources/"+worker+"/claims", worker, "",
			map[string]any{"resource_generation": 1, "expected_revision": 2, "idempotency_key": key}, 200)
	}
	if assignment, ok := claim("old")["assignment"]; !ok || assignment != nil {
		t.Fatal("a retired execution was assigned")
	}
	mgRequest(t, a, "POST", "/automation/executions", "service", "", armBody(brand, "current"), 202)
	if job := claim("next")["assignment"].(map[string]any); job["task_id"] != "task-current" {
		t.Fatal("an old queue entry displaced an authorized task")
	}
	var saved Execution
	if err := a.DB.Take(&saved, "id = ?", queued.ID).Error; err != nil || saved.State != "QUEUED" ||
		saved.LeaseID != "" || saved.Fence != 0 || saved.Revision != queued.Revision {
		t.Fatal("the old queue entry changed", err)
	}
	mgWrite(t, a, "PUT", opening, map[string]any{"module_id": "P1", "enabled": false, "expected_revision": 1, "reason": "fixture"}, 200)
	mgWrite(t, a, "PATCH", "/applications/"+legacy, map[string]any{"active": false, "expected_revision": 1, "reason": "fixture"}, 200)
}
