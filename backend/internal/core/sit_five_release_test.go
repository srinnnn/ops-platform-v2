package core

import (
	"errors"
	"fmt"
	"gorm.io/gorm"
	"net/http/httptest"
	"testing"
	"time"
)

func testFiveSourceRelease(t *testing.T, base Config, db *gorm.DB, vault SecretStore, previous HAContract, index int, creds map[string]string) {
	_, expanded, err := SITFiveWorkspaceProfiles(base)
	if err != nil {
		t.Fatal(err)
	}
	registered := func() HAContract {
		t.Helper()
		var row HAContract
		if err := db.Take(&row, "id = ?", "core").Error; err != nil {
			t.Fatal(err)
		}
		return row
	}
	defer func() {
		if err := db.Save(&previous).Error; err != nil {
			t.Fatal(err)
		}
	}()
	switchMode := func(mode string) {
		t.Helper()
		if code, err := SwitchSITFiveRelease(base, expanded, db, vault, mode); err != nil {
			t.Fatal(mode, code, err)
		}
	}
	open := func(mode string) *App {
		t.Helper()
		a, err := NewSITFiveReleaseApp(base, expanded, db, vault, mode, nil)
		if err != nil {
			t.Fatal(mode, err)
		}
		return a
	}
	verify := func(a *App) {
		t.Helper()
		if a.Config.PortableReviewSessions || a.Config.SharedWorkload.RapidoCollection == nil {
			t.Fatal("five release changed employee policy")
		}
		path := fmt.Sprintf("/service-task-workspaces/P4/%s/%s/tasks/bape-legacy-%d", bapeToolkitApp, bapeToolkitBrand, index)
		task := archiveTestRequest(t, a, "GET", path, creds["bee-pilot-bape"], nil, nil, 200)
		if task["revision"] != float64(1) || task["payload"].(map[string]any)["status"] != "RUNNING" {
			t.Fatal("in-flight task changed")
		}
		for n, scope := range sitFiveWorkspaceScopes {
			path := fmt.Sprintf("/api/core/v1/service-task-workspaces/%s/%s/%s/tasks", scope.scope.ModuleID, scope.scope.ApplicationID, scope.scope.BrandID)
			foreign := sitFiveWorkspaceScopes[(n+1)%len(sitFiveWorkspaceScopes)].scope.VerifierRef
			for ref, want := range map[string]int{scope.scope.VerifierRef: 422, foreign: 403} {
				req := httptest.NewRequest("GET", path, nil)
				req.Header.Set("Authorization", "Bearer "+creds[ref])
				rec := httptest.NewRecorder()
				a.ServeHTTP(rec, req)
				if rec.Code != want {
					t.Fatalf("%s got %d want %d", scope.scope.ApplicationID, rec.Code, want)
				}
			}
			route := fmt.Sprintf("/service-task-workspaces/%s/%s/%s/tasks", scope.scope.ModuleID, scope.scope.ApplicationID, scope.scope.BrandID)
			archiveTestRequest(t, a, "GET", route+"?employee_id=admin", creds[scope.scope.VerifierRef], nil, nil, 200)
			archiveTestRequest(t, a, "GET", route+"?employee_id=user", creds[scope.scope.VerifierRef], nil, nil, 404)
		}
	}
	normal := func(want string) (*App, error) {
		t.Helper()
		app, effective, err := NewSITFiveActiveOrReleaseBridge(base, expanded, db, vault, nil)
		if err == nil && effective != want {
			t.Fatalf("effective mode %s want %s", effective, want)
		}
		return app, err
	}
	imageOnly, err := normal(FiveReleaseBridge)
	if err != nil {
		t.Fatal("existing BEE config refused read-only #45 bridge", err)
	}
	verify(imageOnly)
	bridge := open(FiveReleaseBridge)
	verify(bridge)
	if registered() != previous {
		t.Fatal("bridge wrote the registration")
	}
	if _, err := NewSITFiveReleaseApp(base, expanded, db, vault, FiveReleaseActive, nil); err == nil {
		t.Fatal("active started without an explicit transition")
	}
	bogus := previous
	bogus.ConfigDigest = textHash("synthetic-unregistered")
	if err := db.Save(&bogus).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := normal(""); err == nil || registered() != bogus {
		t.Fatal("image compatibility accepted unknown row")
	}
	if _, err := SwitchSITFiveRelease(base, expanded, db, vault, FiveReleaseActive); err == nil || registered() != bogus {
		t.Fatal("unknown registration advanced")
	}
	if err := db.Save(&previous).Error; err != nil {
		t.Fatal(err)
	}
	switchMode(FiveReleaseActive)
	switchMode(FiveReleaseActive)
	after := registered()
	if after.SourceVersion != RuntimeSourceVersion || after == previous {
		t.Fatal("wrong compiled source")
	}
	verify(bridge)
	ordinary, err := normal(FiveScopeActive)
	if err != nil {
		t.Fatal(err)
	}
	verify(ordinary)
	active := open(FiveReleaseActive)
	verify(active)
	t.Run("previous active image survives upgrade and can be restored", func(t *testing.T) {
		compiled := RuntimeSourceVersion
		defer func() { RuntimeSourceVersion = compiled }()
		last := base
		ha := *base.HA
		ha.SourceVersion = fivePreviousActiveSource
		last.HA = &ha
		RuntimeSourceVersion = ha.SourceVersion
		_, lastExpanded, err := SITFiveWorkspaceProfiles(last)
		if err != nil {
			t.Fatal(err)
		}
		lastContracts, err := fiveScopeContracts(last, lastExpanded, vault)
		if err != nil {
			t.Fatal(err)
		}
		lastActive := lastContracts.pairs[index].after
		RuntimeSourceVersion = compiled

		t.Run("activity must drain before an older source can serve", func(t *testing.T) {
			brand := []string{anfToolkitBrand, hcoToolkitBrand}[index]
			t.Run("dispatch and restore serialize on the registration", func(t *testing.T) {
				dispatch := db.Begin()
				defer dispatch.Rollback()
				if err := active.activityReleaseActive(dispatch); err != nil {
					t.Fatal(err)
				}
				err := db.Transaction(func(restore *gorm.DB) error {
					if err := restore.Exec("SET LOCAL lock_timeout = '100ms'").Error; err != nil {
						return err
					}
					_, err := readFiveRegistration(restore, true)
					return err
				})
				var locked interface{ SQLState() string }
				if !errors.As(err, &locked) || locked.SQLState() != "55P03" {
					t.Fatal("restore was not locked out by dispatch", err)
				}
			})
			for _, tc := range []struct {
				name, kind, state, resource, closure string
				expired, blocked                     bool
			}{
				{"queued", anfActivityList, "QUEUED", "", "", false, true},
				{"leased", anfActivityList, "RUNNING", "device", "", false, true},
				{"awaiting closure", anfActivityList, "EXECUTION_COMPLETED", "device", "CLEANUP_PENDING", true, true},
				{"outcome pending", anfActivityList, "OUTCOME_UNKNOWN", "device", "REVIEW_REQUIRED", true, true},
				{"closed", anfActivityList, "EXECUTION_COMPLETED", "device", "RECEIVED", true, false},
				{"cancelled before claim", anfActivityList, "CANCELLED", "", "", false, false},
				{"expired before claim", anfActivityList, "QUEUED", "", "", true, false},
				{"ordinary review", "review", "QUEUED", "", "", false, false},
			} {
				t.Run(tc.name, func(t *testing.T) {
					expires := now().Add(time.Hour)
					if tc.expired {
						expires = now().Add(-time.Hour)
					}
					ex := Execution{ID: newID(), SourceApplication: "ops-p4-review", BrandID: brand,
						Kind: "EMPLOYEE_AGENT", State: tc.state, ResourceID: tc.resource, ClosureState: tc.closure, ExpiresAt: expires,
						Envelope: map[string]any{"application_id": hcoClosureApplication, "task_type": tc.kind}}
					if err := db.Create(&ex).Error; err != nil {
						t.Fatal(err)
					}
					defer db.Delete(&ex)
					code, err := SwitchSITFiveRelease(base, expanded, db, vault, FiveReleasePreviousRestore)
					if tc.blocked {
						if err == nil || code != "ANF_ACTIVITY_DRAIN_REQUIRED" || registered() != after {
							t.Fatal("in-flight activity lost its serving source", code, err)
						}
					} else {
						if err != nil || registered() != lastActive {
							t.Fatal("drained or unrelated task blocked recovery", code, err)
						}
						switchMode(FiveReleaseActive)
					}
				})
			}
		})

		switchMode(FiveReleasePreviousRestore)
		switchMode(FiveReleasePreviousRestore)
		if registered() != lastActive {
			t.Fatal("previous compiled image registration differs")
		}
		verify(open(FiveReleasePreviousRestore))
		moving, mode, err := NewSITFiveReleaseActiveOrBridge(base, expanded, db, vault, nil)
		if err != nil || mode != FiveReleaseBridge || registered() != lastActive {
			t.Fatal("image-only start did not serve preceding registration read-only", mode, err)
		}
		verify(moving)
		if err := db.Transaction(moving.activityReleaseActive); err == nil {
			t.Fatal("new activity dispatch was open on the preceding registration")
		}
		if err := db.Transaction(moving.rapidoRecovery.allow); err != nil {
			t.Fatal(err)
		}
		if active.haCheck(t.Context()) == nil {
			t.Fatal("strict active instance survived a rollback")
		}
		verifyOld := func() {
			RuntimeSourceVersion = ha.SourceVersion
			defer func() { RuntimeSourceVersion = compiled }()
			lastApp, err := NewSITFiveReleaseApp(last, lastExpanded, db, vault, FiveReleaseActive, nil)
			if err != nil {
				t.Fatal(err)
			}
			verify(lastApp)
		}
		verifyOld()
		switchMode(FiveReleaseActive)
		verify(moving)
		verify(active)
		if err := db.Transaction(active.activityReleaseActive); err != nil {
			t.Fatal("new activity dispatch remained unavailable on the active registration", err)
		}
		if registered() != after {
			t.Fatal("successor registration changed on retry")
		}
		switchMode(FiveReleasePreviousRestore)
		verify(moving)
		if err := db.Transaction(active.activityReleaseActive); err == nil {
			t.Fatal("a stale instance allowed a new activity after restoring the prior source")
		}
		verifyOld()
		switchMode(FiveReleaseActive)
	})
	hco, err := NewSITHCOClosureApp(base, db, vault, HCOClosureBridge, nil)
	if index == 1 {
		if err != nil {
			t.Fatal("installed session predecessor inaccessible to later HCO bridge", err)
		}
		if hco.requirePortableReviewTrust(hcoToolkitBrand, hcoClosureApplication) == nil {
			t.Fatal("unsigned HCO closure enabled")
		}
	} else if err == nil {
		t.Fatal("HCO bridge admitted uninstalled 0012")
	}
	if registered() != after {
		t.Fatal("later HCO bridge changed registration")
	}
	t.Run("explicit HCO transition requires 0012", func(t *testing.T) {
		tx := db.Begin()
		if tx.Error != nil {
			t.Fatal(tx.Error)
		}
		defer tx.Rollback()
		r, _, err := hcoClosureRollout(base, vault)
		if err != nil {
			t.Fatal(err)
		}
		code, err := hcoClosureTransition(r, tx, HCOClosureActive)
		if (index == 0 && (err == nil || code != "HCO_REVIEW_REQUIRES_EXISTING_SESSION_SCHEMA")) || (index == 1 && (err != nil || code != "HCO_REVIEW_ACTIVE")) {
			t.Fatal(code, err)
		}
	})
	t.Run("private artifacts only permit compatible recovery", func(t *testing.T) {
		tx := db.Begin()
		if tx.Error != nil {
			t.Fatal(tx.Error)
		}
		defer tx.Rollback()
		r, err := fiveSourceContracts(base, expanded, vault)
		if err != nil {
			t.Fatal(err)
		}
		file := FileRecord{ID: "source-private", StorageKey: "source-private", LineageID: rapidoTaskFileLineage + "synthetic", CreatedBy: "owner", Version: 1}
		if err := tx.Create(&file).Error; err != nil {
			t.Fatal(err)
		}
		if code, err := r.transition(tx, FiveReleaseRestore); err == nil || code != "HCO_REVIEW_COMPATIBLE_IMAGE_REQUIRED" {
			t.Fatal("unsafe restore", code, err)
		}
		if _, err := r.transition(tx, FiveReleaseCompatibleRestore); err != nil {
			t.Fatal(err)
		}
		var saved FileRecord
		if err := tx.Take(&saved, "id = ?", file.ID).Error; err != nil || saved.CreatedBy != file.CreatedBy || saved.LineageID != file.LineageID {
			t.Fatal("file was altered", err)
		}
	})
	switchMode(FiveReleaseCompatibleRestore)
	recovered := registered()
	if recovered.SourceVersion != hcoCompatibleRecoverySource {
		t.Fatal("wrong recovery source")
	}
	verify(bridge)
	verify(open(FiveReleaseCompatibleRestore))
	if _, err := normal(""); err == nil {
		t.Fatal("implicit image-only bridge admitted non-45 recovery")
	}
	if err := active.haCheck(t.Context()); err == nil {
		t.Fatal("old active pod survived registry cutoff")
	}
	// Re-open with the exact source and the unmodified #46 five-scope entry point.
	oldBuild := RuntimeSourceVersion
	func() {
		defer func() { RuntimeSourceVersion = oldBuild }()
		recovery := base
		ha := *base.HA
		ha.SourceVersion = hcoCompatibleRecoverySource
		recovery.HA = &ha
		RuntimeSourceVersion = ha.SourceVersion
		_, profile, err := SITFiveWorkspaceProfiles(recovery)
		if err != nil {
			t.Fatal(err)
		}
		app, err := NewSITFiveWorkspaceApp(recovery, profile, db, vault, FiveScopeActive, nil)
		if err != nil {
			t.Fatal("recovery runtime refused", err)
		}
		verify(app)
	}()
	switchMode(FiveReleaseActive)
	switchMode(FiveReleaseRestore)
	switchMode(FiveReleaseRestore)
	if registered() != previous {
		t.Fatal("exact #45 restore failed")
	}
	if db.Migrator().HasTable(&reviewSessionGrant{}) != (index == 1) {
		t.Fatal("release changed 0012")
	}
	verify(bridge)
	verify(open(FiveReleaseRestore))
}

func TestUnknownTablesBlockUpgradeAndRecovery(t *testing.T) {
	cfg := Config{Mode: "test", DatabaseDriver: "sqlite", DatabaseDSN: "file:" + newID() + "?mode=memory&cache=shared"}
	db, err := OpenDB(cfg, &MemoryVault{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { pool, _ := db.DB(); _ = pool.Close() })
	if err := db.AutoMigrate(&SchemaMigration{}); err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&SchemaMigration{Version: "0001_core_go"}).Error; err != nil {
		t.Fatal(err)
	}
	if tables, err := db.Migrator().GetTables(); err != nil || len(tables) != 1 || checkCoreTables(db, tables) != nil {
		t.Fatal("expected only a valid migration ledger", err)
	}
	if err := db.Exec("CREATE TABLE unrelated_fixture (id int PRIMARY KEY)").Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Exec("INSERT INTO unrelated_fixture (id) VALUES (73)").Error; err != nil {
		t.Fatal(err)
	}
	if err := Migrate(db); err == nil || err.Error() != "MIGRATION_UNKNOWN_TABLE" {
		t.Fatalf("unknown schema accepted on upgrade: %v", err)
	}
	if code, err := checkFiveLegacyRecovery(db); err == nil || code != "HCO_REVIEW_COMPATIBLE_IMAGE_REQUIRED" {
		t.Fatal("unknown schema accepted on rollback", code, err)
	}
	var ids []int
	if err := db.Table("unrelated_fixture").Pluck("id", &ids).Error; err != nil || len(ids) != 1 || ids[0] != 73 {
		t.Fatal("refused operation changed unknown data", err)
	}
}
