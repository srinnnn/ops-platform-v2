package core

import (
	"errors"
	"net/http"
	"testing"

	"gorm.io/gorm"
)

const workbenchEntryQuery = "/me/workbench-task-entry?brand_id=" + "77777777777777777777777777777777" + "&application_id=" + "p4-legacy-review"

func workbenchEntryFixture(t *testing.T) *App {
	t.Helper()
	a := testApp(t)
	for _, row := range []any{
		&Brand{ID: "77777777777777777777777777777777", Status: "ACTIVE", Epoch: 1},
		&Application{ID: "p4-legacy-review", ModuleID: "P4", Active: true, Actions: []string{"view", "execute", "file.upload"}},
		&BrandApplication{BrandID: "77777777777777777777777777777777", ApplicationID: "p4-legacy-review", Active: true},
		&BrandMembership{EmployeeID: "user", BrandID: "77777777777777777777777777777777", Active: true, Confirmed: true, Epoch: 1},
		&ModuleMembership{EmployeeID: "user", BrandID: "77777777777777777777777777777777", ModuleID: "P4", Active: true, Confirmed: true, Epoch: 1},
		&Grant{ID: "entry-view", EmployeeID: "user", BrandID: "77777777777777777777777777777777", ModuleID: "P4", ApplicationID: "p4-legacy-review", Actions: []string{"view"}, Status: "ACTIVE", Epoch: 1, StartsAt: syntheticGrantStart()},
	} {
		if err := a.DB.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	return a
}

func TestWorkbenchTaskEntryRequiresCurrentScopeAndStrictQuery(t *testing.T) {
	a := workbenchEntryFixture(t)
	for _, path := range []string{
		"/me/workbench-task-entry", "/me/workbench-task-entry?brand_id=brand&application_id=",
		workbenchEntryQuery + "&brand_id=second", workbenchEntryQuery + "&application_id=second",
		workbenchEntryQuery + "&module_id=P4", "/me/workbench-task-entry?brand_id=a%2Fb&application_id=valid",
		"/me/workbench-task-entry?brand_id=%ZZ&application_id=valid",
	} {
		mgRequest(t, a, "GET", path, "user", "", nil, http.StatusUnprocessableEntity)
	}
	mgRequest(t, a, "GET", workbenchEntryQuery, "", "", nil, http.StatusUnauthorized)
	a.Identity.(*SyntheticIdentity).Principals["service"] = Principal{Subject: "service", Kind: "service", SourceApplication: "ops-p4-review"}
	mgRequest(t, a, "GET", workbenchEntryQuery, "service", "", nil, http.StatusForbidden)
	for _, path := range []string{workbenchEntryQuery, "/me/workbench-task-entry?brand_id=" + "77777777777777777777777777777777" + "&application_id=missing-app"} {
		out := mgRequest(t, a, "GET", path, "admin", "", nil, http.StatusNotFound)
		if detail, _ := out["error"].(map[string]any); detail["code"] != "RESOURCE_NOT_FOUND" {
			t.Fatal(out)
		}
	}

	if err := a.DB.Model(&Grant{}).Where("id = ?", "entry-view").Update("status", "REVOKED").Error; err != nil {
		t.Fatal(err)
	}
	mgRequest(t, a, "GET", workbenchEntryQuery, "user", "", nil, http.StatusNotFound)
}

func TestWorkbenchTaskEntryDoesNotEnableHistoricalEnrollment(t *testing.T) {
	a := workbenchEntryFixture(t)
	check := func(reason string) {
		t.Helper()
		out := mgRequest(t, a, "GET", workbenchEntryQuery, "user", "", nil, http.StatusOK)
		if len(out) != 5 || out["brand_id"] != "77777777777777777777777777777777" || out["application_id"] != "p4-legacy-review" ||
			out["module_id"] != "P4" || out["entry"] != "" || out["reason"] != reason {
			t.Fatalf("unexpected readiness: %#v", out)
		}
	}
	check("NO_EXECUTE_PERMISSION")
	grant := Grant{ID: "entry-execute", EmployeeID: "user", BrandID: "77777777777777777777777777777777", ModuleID: "P4", ApplicationID: "p4-legacy-review", Actions: []string{"execute"}, Status: "ACTIVE", Epoch: 1, StartsAt: syntheticGrantStart()}
	if err := a.DB.Create(&grant).Error; err != nil {
		t.Fatal(err)
	}
	check("NO_EXECUTE_PERMISSION")
	grant.ID, grant.Actions = "entry-upload", []string{"file.upload"}
	if err := a.DB.Create(&grant).Error; err != nil {
		t.Fatal(err)
	}
	a.Config.SharedWorkload = &SharedWorkloadConfig{ServiceID: "legacy-legacy", VerifierRef: "legacy-svc", WorkspaceVerifierRef: "legacy-workspace"}
	a.SharedTaskTrust = &persistedTaskTrust{db: a.DB, service: "legacy-legacy", fingerprint: textHash("fixture service")}
	a.taskWorkspaceGrants = map[taskWorkspaceScopeKey]taskWorkspaceGrant{legacyWorkspaceScope: {verifier: textHash("fixture workspace")}}
	check("NOT_RELEASED")
}

func TestWorkbenchTaskEntryForOtherModulesShowsNoLaunchTarget(t *testing.T) {
	a := workbenchEntryFixture(t)
	for _, row := range []any{
		&Application{ID: "daily-entry", ModuleID: "P1", Active: true, Actions: []string{"view", "execute"}},
		&BrandApplication{BrandID: "77777777777777777777777777777777", ApplicationID: "daily-entry", Active: true},
		&ModuleMembership{EmployeeID: "user", BrandID: "77777777777777777777777777777777", ModuleID: "P1", Active: true, Confirmed: true, Epoch: 1},
		&Grant{ID: "p1-entry", EmployeeID: "user", BrandID: "77777777777777777777777777777777", ModuleID: "P1", ApplicationID: "daily-entry", Actions: []string{"view", "execute"}, Status: "ACTIVE", Epoch: 1, StartsAt: syntheticGrantStart()},
	} {
		if err := a.DB.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	path := "/me/workbench-task-entry?brand_id=" + "77777777777777777777777777777777" + "&application_id=daily-entry"
	out := mgRequest(t, a, "GET", path, "user", "", nil, http.StatusOK)
	if out["module_id"] != "P1" || out["entry"] != "" || out["reason"] != "NOT_RELEASED" {
		t.Fatal(out)
	}
}

func TestWorkbenchTaskEntryDoesNotMaskPermissionLookupFailure(t *testing.T) {
	a := workbenchEntryFixture(t)
	var grantReads int
	err := a.DB.Callback().Query().Before("gorm:query").Register("test:workbench-grant-failure", func(tx *gorm.DB) {
		if tx.Statement.Table == "grants" {
			grantReads++
			if grantReads == 2 {
				_ = tx.AddError(errors.New("synthetic grant lookup failure"))
			}
		}
	})
	if err != nil {
		t.Fatal(err)
	}
	out := mgRequest(t, a, "GET", workbenchEntryQuery, "user", "", nil, http.StatusServiceUnavailable)
	if detail, _ := out["error"].(map[string]any); detail["code"] != "DEPENDENCY_UNAVAILABLE" || out["entry"] != nil || grantReads != 2 {
		t.Fatalf("permission database failure did not fail closed: grants=%d, response=%#v", grantReads, out)
	}
}
