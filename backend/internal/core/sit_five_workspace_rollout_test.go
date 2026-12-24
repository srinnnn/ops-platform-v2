package core

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"gorm.io/gorm"
)

func TestShanghaiFiveScopeEnrollmentAndRestore(t *testing.T) {
	testFiveScopeRollout(t, false)
}

func TestShanghaiHCOClosureRollout(t *testing.T) {
	testFiveScopeRollout(t, true)
}

func seedRolloutScope(t *testing.T, seed *App, apps map[string]bool, s TaskWorkspaceScope) {
	t.Helper()
	retired := s.ApplicationID == anfHcoDailyWorkspaceApp || s.ApplicationID == bioreDailyApp
	if !apps[s.ApplicationID] {
		input := map[string]any{"application_id": s.ApplicationID, "module_id": s.ModuleID, "name": s.ApplicationID, "actions": []string{"view", "execute"}}
		if retired {
			mgWrite(t, seed, "POST", "/applications", input, 422)
			// Preserve the pre-upgrade state after verifying rejection.
			if err := seed.DB.Create(&Application{ID: s.ApplicationID, ModuleID: s.ModuleID, Name: s.ApplicationID, Actions: []string{"view", "execute"}, Active: true, Revision: 1}).Error; err != nil {
				t.Fatal(err)
			}
		} else {
			mgWrite(t, seed, "POST", "/applications", input, 201)
		}
		apps[s.ApplicationID] = true
	}
	if err := seed.DB.Create(&Brand{ID: s.BrandID, Name: s.BrandID, Status: "ACTIVE", Epoch: 1, Revision: 1}).Error; err != nil {
		t.Fatal(err)
	}
	path := "/brands/" + s.BrandID + "/applications/" + s.ApplicationID
	opening := map[string]any{"module_id": s.ModuleID, "enabled": true, "expected_revision": 0, "reason": "fixture"}
	if retired {
		mgWrite(t, seed, "PUT", path, opening, 403)
		if err := seed.DB.Create(&BrandApplication{BrandID: s.BrandID, ApplicationID: s.ApplicationID, Active: true, Revision: 1}).Error; err != nil {
			t.Fatal(err)
		}
	} else {
		mgWrite(t, seed, "PUT", path, opening, 200)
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
		ServiceID: "fixture", SigningKeyRef: "archive-sign", VerifierRef: "archive-verify",
		WorkspaceScopes: []TaskWorkspaceScope{
			{ModuleID: "P1", ApplicationID: anfHcoDailyWorkspaceApp, BrandID: anfToolkitBrand, VerifierRef: "daily-first"},
			{ModuleID: "P1", ApplicationID: anfHcoDailyWorkspaceApp, BrandID: hcoToolkitBrand, VerifierRef: "daily-second"},
			{ModuleID: "P1", ApplicationID: bioreDailyApp, BrandID: bioreToolkitBrand, VerifierRef: "daily-third"},
		},
	}
	values := map[string]string{"archive-verify": textHash("archive-only")}
	creds := map[string]string{}
	apps := map[string]bool{}
	for i, s := range cfg.SharedWorkload.WorkspaceScopes {
		seedRolloutScope(t, seed, apps, s)
		creds[s.VerifierRef] = base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{byte(32 + i)}, 32))
		values[s.VerifierRef] = textHash(creds[s.VerifierRef])
	}
	app, err := NewApp(cfg, seed.DB, &MemoryVault{Values: values}, seed.Identity)
	if err != nil {
		t.Fatal(err)
	}
	for _, s := range cfg.SharedWorkload.WorkspaceScopes {
		t.Run(s.VerifierRef, func(t *testing.T) {
			scope := workspaceScope{cfg.SharedWorkload.ServiceID, s.ModuleID, s.ApplicationID, s.BrandID, s.Report}
			if err := scope.authorize(seed.DB, "admin", "execute"); err == nil || err.Error() != "BRAND_NOT_ENABLED" {
				t.Fatal("retired application unexpectedly available to administrator", err)
			}
			row := seedHistoricalDailyWorkspace(t, seed.DB, scope, "admin", "legacy-daily")
			checkRetiredDailyWorkspace(t, app, scope, row, creds[s.VerifierRef])
		})
	}
}

func testFiveScopeRollout(t *testing.T, hco bool) {
	t.Setenv("OPS_CORE_SIT_BAPE_COLLECTOR_SHA256", "")
	base := bundledSITWorkspaceConfig(t)
	if hco {
		base.PublicOrigin = "https://rscsiyu-sit.baozun.com"
		base.RedirectURI = base.PublicOrigin + "/api/core/v1/auth/callback"
		base.PostLogoutURI = base.PublicOrigin + "/"
	}
	operator, err := UACRegistrationOperator()
	if err != nil {
		t.Fatal(err)
	}
	base.BioreRuleOperators = map[string]string{operator: "admin"}
	old, expanded, err := SITFiveWorkspaceProfiles(base)
	if err != nil {
		t.Fatal(err)
	}
	pilot, portable, err := SITPortableReviewProfiles(base)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(old, pilot) || len(expanded.SharedWorkload.WorkspaceScopes) != 9 ||
		!reflect.DeepEqual(old.SharedWorkload.ReviewPilots, expanded.SharedWorkload.ReviewPilots) ||
		old.PortableReviewSessions != expanded.PortableReviewSessions || len(expanded.PortableReviewClosureScopes) != 0 ||
		expanded.SharedWorkload.RapidoCollection.ApplicationID != "p4-rapido-review" || !portable.PortableReviewSessions {
		t.Fatal("scope changes affect existing device, employee or portable session policy")
	}
	otherBase := base
	ha := *base.HA
	ha.DeploymentEnvironment = "production"
	otherBase.HA = &ha
	if _, _, err := SITFiveWorkspaceProfiles(otherBase); err == nil {
		t.Fatal("accepted non-SIT environment")
	}
	vault := sitWorkspaceTestVault()
	creds := map[string]string{}
	for i, s := range expanded.SharedWorkload.WorkspaceScopes {
		token := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{byte(32 + i)}, 32))
		creds[s.VerifierRef] = token
		vault.values[s.VerifierRef] = textHash(token)
	}
	changed := expanded
	workload := *changed.SharedWorkload
	workload.WorkspaceScopes = workload.WorkspaceScopes[:8]
	changed.SharedWorkload = &workload
	if _, err := fiveScopeContracts(base, changed, vault); err == nil {
		t.Fatal("accepted different scope list")
	}
	r, err := fiveScopeContracts(base, expanded, vault)
	if err != nil {
		t.Fatal(err)
	}
	first, second := sitFiveWorkspaceScopes[0].scope.VerifierRef, sitFiveWorkspaceScopes[1].scope.VerifierRef
	saved := vault.values[second]
	delete(vault.values, second)
	if _, err := fiveScopeContracts(base, expanded, vault); err == nil {
		t.Fatal("missing scoped verifier accepted")
	}
	vault.values[second] = vault.values[first]
	if _, err := fiveScopeContracts(base, expanded, vault); err == nil {
		t.Fatal("duplicate scoped verifier accepted")
	}
	vault.values[second] = saved
	for _, pair := range r.pairs {
		if pair.before.ConfigDigest == pair.after.ConfigDigest {
			t.Fatal("five verifiers missing from registry digest")
		}
	}
	seed := testApp(t)
	target, err := BioreRuleMaintenanceProfile(base, FiveScopeActive, sitWorkspaceDBFingerprint)
	if err != nil {
		t.Fatal(err)
	}
	rulesDir := t.TempDir()
	for _, name := range bioreRuleNames {
		if err := os.WriteFile(filepath.Join(rulesDir, name), []byte("example: true\n"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	checkRuleMaintenance := func(active bool) {
		t.Helper()
		if seed.DB.Dialector.Name() != "postgres" {
			return
		}
		change := &BioreRuleChange{Directory: rulesDir, Version: "fixture-v1", Reason: "test-scope"}
		for _, operation := range []*BioreRuleChange{nil, change} {
			_, err := target.ManageBioreReportRules(seed.DB, vault, operation)
			if active && err != nil {
				t.Fatal("active profile refused rule maintenance", err)
			}
			if !active && (err == nil || err.Error() != "REPORT_RULES_REGISTERED_SCOPE_MISMATCH") {
				t.Fatal("unactivated or restored rule maintenance", err)
			}
		}
	}
	apps := map[string]bool{}
	for _, item := range sitFiveWorkspaceScopes {
		seedRolloutScope(t, seed, apps, item.scope)
	}
	mgWrite(t, seed, "POST", "/applications", map[string]any{"application_id": bapeToolkitApp, "module_id": "P4", "name": "BAPE", "actions": []string{"view", "execute"}}, 201)
	if err := seed.DB.Create(&Brand{ID: bapeToolkitBrand, Name: "BAPE", Status: "ACTIVE", Epoch: 1, Revision: 1}).Error; err != nil {
		t.Fatal(err)
	}
	mgWrite(t, seed, "PUT", "/brands/"+bapeToolkitBrand+"/applications/"+bapeToolkitApp, map[string]any{"module_id": "P4", "enabled": true, "expected_revision": 0, "reason": "fixture"}, 200)
	if err := MigrateTaskBindings(seed.DB); err != nil {
		t.Fatal(err)
	}
	if err := MigrateTaskWorkspaces(seed.DB); err != nil {
		t.Fatal(err)
	}
	// The test store may be SQLite or an isolated local PostgreSQL cluster.
	var grantCount int64
	if err := seed.DB.Model(&Grant{}).Count(&grantCount).Error; err != nil {
		t.Fatal(err)
	}
	if !hco {
		t.Run("ANF_only_enrollment", func(t *testing.T) {
			roll, err := fiveSourceContracts(base, expanded, vault)
			if err != nil {
				t.Fatal(err)
			}
			release, err := anfReviewProfiles(roll, vault)
			if err != nil {
				t.Fatal(err)
			}
			tx := seed.DB.Begin()
			if tx.Error != nil {
				t.Fatal(tx.Error)
			}
			defer tx.Rollback()
			if err := tx.Save(&release.previous).Error; err != nil {
				t.Fatal(err)
			}
			if _, err := release.start(tx, vault, nil, true); err == nil {
				t.Fatal("opened before 0012")
			}
			if enrolled, err := release.state(tx, false); err != nil || enrolled {
				t.Fatal(err)
			}
			if code, err := release.activate(tx); err != nil || code != "ANF_REVIEW_REGISTERED" {
				t.Fatal(code, err)
			}
			if code, err := release.activate(tx); err != nil || code != "ANF_REVIEW_ALREADY_REGISTERED" {
				t.Fatal(code, err)
			}
			active := &App{Config: release.enabled}
			if !active.portableReviewScope(anfToolkitBrand, anfHcoToolkitApp) || active.portableReviewScope(hcoToolkitBrand, anfHcoToolkitApp) || active.portableReviewScope(bapeToolkitBrand, bapeToolkitApp) {
				t.Fatal("incorrect scope")
			}
			if tx.Dialector.Name() == "postgres" {
				for _, enable := range []bool{true, false} {
					app, err := release.start(tx, vault, nil, enable)
					if err != nil || app.Config.PortableReviewSessions != enable {
						t.Fatal(err)
					}
				}
			}
			if err := tx.Delete(&SchemaMigration{}, "version = ?", reviewSessionSchema).Error; err != nil {
				t.Fatal(err)
			}
			if _, err := release.start(tx, vault, nil, true); err == nil {
				t.Fatal("missing ledger accepted")
			}
		})
	}
	for i, pair := range r.pairs {
		if i > 0 {
			if err := MigrateReviewSessions(seed.DB); err != nil {
				t.Fatal(err)
			}
		}
		before := pair.before
		if err := seed.DB.Save(&before).Error; err != nil {
			t.Fatal(err)
		}
		get := func() HAContract {
			var row HAContract
			if err := seed.DB.Take(&row, "id = ?", "core").Error; err != nil {
				t.Fatal(err)
			}
			return row
		}
		change := func(restore bool) {
			t.Helper()
			var err error
			if seed.DB.Dialector.Name() == "postgres" {
				_, err = SwitchSITFiveWorkspaceScopes(base, expanded, seed.DB, vault, restore)
			} else {
				err = seed.DB.Transaction(func(tx *gorm.DB) error { _, err := r.transition(tx, restore); return err })
			}
			if err != nil {
				t.Fatal(err)
			}
		}
		createdBape := false
		checkHTTP := func(mode string, positive bool) {
			if seed.DB.Dialector.Name() != "postgres" {
				return
			}
			t.Helper()
			app, err := NewSITFiveWorkspaceApp(base, expanded, seed.DB, vault, mode, nil)
			if err != nil {
				t.Fatal(err)
			}
			if app.Config.PortableReviewSessions {
				t.Fatal("enabled portable employee execute")
			}
			if !app.legacyBAPEToolkit {
				t.Fatal("five-scope rollout changed the BAPE employee package")
			}
			taskID := fmt.Sprintf("bape-legacy-%d", i)
			path := "/service-task-workspaces/P4/" + bapeToolkitApp + "/" + bapeToolkitBrand + "/tasks"
			if !createdBape {
				raw, err := json.Marshal(createWorkspaceRequest{TaskID: taskID, EmployeeID: "admin", IdempotencyKey: taskID, RequestSHA256: textHash(taskID), Payload: json.RawMessage(`{"status":"RUNNING"}`), Summary: json.RawMessage(`{"status":"RUNNING"}`)})
				if err != nil {
					t.Fatal(err)
				}
				archiveTestRequest(t, app, "POST", path, creds["bee-pilot-bape"], bytes.NewReader(raw), nil, 201)
				createdBape = true
			}
			priorTask := archiveTestRequest(t, app, "GET", path+"/"+taskID, creds["bee-pilot-bape"], nil, nil, 200)
			if priorTask["revision"] != float64(1) || priorTask["payload"].(map[string]any)["status"] != "RUNNING" {
				t.Fatal("old task changed during release")
			}
			request := func(scope TaskWorkspaceScope, token string) int {
				// Only active workspaces may reach query validation (422).
				path := fmt.Sprintf("/api/core/v1/service-task-workspaces/%s/%s/%s/tasks", scope.ModuleID, scope.ApplicationID, scope.BrandID)
				req := httptest.NewRequest("GET", path, nil)
				req.Header.Set("Authorization", "Bearer "+token)
				resp := httptest.NewRecorder()
				app.ServeHTTP(resp, req)
				return resp.Code
			}
			for n, row := range sitFiveWorkspaceScopes {
				want := 401
				if positive {
					want = 422
					if row.scope.ApplicationID == anfHcoDailyWorkspaceApp {
						want = 403
					}
				}
				if actual := request(row.scope, creds[row.scope.VerifierRef]); actual != want {
					t.Fatalf("mode %s operation %d = %d want %d", mode, n, actual, want)
				}
				if positive && request(row.scope, creds[sitFiveWorkspaceScopes[(n+1)%5].scope.VerifierRef]) != 403 {
					t.Fatal("foreign scope authorized")
				}
				if positive {
					path := fmt.Sprintf("/service-task-workspaces/%s/%s/%s/tasks", row.scope.ModuleID, row.scope.ApplicationID, row.scope.BrandID)
					bearer := creds[row.scope.VerifierRef]
					if row.scope.ApplicationID == anfHcoDailyWorkspaceApp {
						archiveTestRequest(t, app, "GET", path+"?employee_id=admin", bearer, nil, nil, 403)
						archiveTestRequest(t, app, "GET", path+"?employee_id=user", bearer, nil, nil, 403)
					} else {
						archiveTestRequest(t, app, "GET", path+"?employee_id=admin", bearer, nil, nil, 200)
						archiveTestRequest(t, app, "GET", path+"?employee_id=user", bearer, nil, nil, 404)
					}
				}
			}
			for _, existing := range old.SharedWorkload.WorkspaceScopes {
				want := 422
				if existing.ApplicationID == bioreDailyApp {
					want = 403
				}
				if status := request(existing, creds[existing.VerifierRef]); status != want {
					t.Fatalf("old scope %s in %s = %d want %d", existing.ApplicationID, mode, status, want)
				}
			}
		}
		checkHTTP(FiveScopeBridge, false)
		if seed.DB.Dialector.Name() == "postgres" {
			if _, err := NewSITFiveWorkspaceApp(base, expanded, seed.DB, vault, FiveScopeActive, nil); err == nil {
				t.Fatal("unregistered scopes implicitly active")
			}
		}
		checkRuleMaintenance(false)
		change(false)
		change(false)
		if get() != pair.after {
			t.Fatal("incorrect activation")
		}
		checkHTTP(FiveScopeBridge, false)
		checkHTTP(FiveScopeActive, true)
		if hco && seed.DB.Dialector.Name() == "postgres" {
			testSITHCOReceiptSuccessor(t, base, seed.DB, vault, pair, i, creds)
		} else if !hco {
			checkRuleMaintenance(true)
		}
		change(true)
		change(true)
		if get() != pair.before {
			t.Fatal("rollback changed a prior capability")
		}
		checkHTTP(FiveScopeRestore, false)
		checkRuleMaintenance(false)
	}
	var afterGrants, events int64
	if err := seed.DB.Model(&Grant{}).Count(&afterGrants).Error; err != nil || afterGrants != grantCount {
		t.Fatal("employee grants changed")
	}
	if err := seed.DB.Model(&AuditEvent{}).Where("action IN ?", []string{"deployment.workspace_scopes.activate", "deployment.workspace_scopes.restore"}).Count(&events).Error; err != nil || events != 4 {
		t.Fatal("wrong idempotent transition audit count", events, err)
	}
}
