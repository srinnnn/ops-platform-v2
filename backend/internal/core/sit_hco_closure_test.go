package core

import (
	"bytes"
	"encoding/base64"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"

	"gorm.io/gorm"
)

// The existing five-scope suite installs both predecessors on an isolated PG.
// Construct the old rows independently, using the unmodified #45 five-scope algorithm.
func testSITHCOReceiptSuccessor(t *testing.T, base Config, db *gorm.DB, vault SecretStore, original fiveContractPair, idx int, creds map[string]string) {
	t.Helper()
	bapeBearer := creds["bee-pilot-bape"]
	oldBase := hcoRelease45Config(base)
	ha := *base.HA
	ha.SourceVersion = hcoClosurePredecessor
	oldBase.HA = &ha
	build := RuntimeSourceVersion
	RuntimeSourceVersion = hcoClosurePredecessor
	_, oldConfig, err := SITFiveWorkspaceProfiles(oldBase)
	if err != nil {
		t.Fatal(err)
	}
	old, err := fiveScopeContracts(oldBase, oldConfig, vault)
	RuntimeSourceVersion = build
	if err != nil {
		t.Fatal(err)
	}
	previous := old.pairs[idx].after
	if err := db.Save(&previous).Error; err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := db.Save(&original.after).Error; err != nil {
			t.Fatal(err)
		}
	}()
	get := func() HAContract {
		var h HAContract
		if err := db.Take(&h, "id = ?", "core").Error; err != nil {
			t.Fatal(err)
		}
		return h
	}
	r, next, err := hcoClosureRollout(base, vault)
	if err != nil {
		t.Fatal(err)
	}
	if previous != r.pairs[idx].before {
		t.Fatal("rollout predecessor differs from release 1039500")
	}
	t.Run(fmt.Sprintf("five_source_release_0012_%t", idx == 1), func(t *testing.T) { testFiveSourceRelease(t, base, db, vault, previous, idx, creds) })
	if idx == 0 {
		if _, err := NewSITHCOClosureApp(base, db, vault, HCOClosureBridge, nil); err == nil || err.Error() != "HCO_REVIEW_REQUIRES_EXISTING_SESSION_SCHEMA" {
			t.Fatal("uninstalled predecessor admitted", err)
		}
		if _, err := SwitchSITHCOClosure(base, db, vault, HCOClosureActive); err == nil {
			t.Fatal("unexpected migration")
		}
		if get() != previous || db.Migrator().HasTable(&reviewSessionGrant{}) {
			t.Fatal("ineligible predecessor changed")
		}
		return
	}
	checkBAPE := func(a *App) {
		t.Helper()
		tid := fmt.Sprintf("bape-legacy-%d", idx)
		path := "/service-task-workspaces/P4/" + bapeToolkitApp + "/" + bapeToolkitBrand + "/tasks/" + tid
		v := archiveTestRequest(t, a, "GET", path, bapeBearer, nil, nil, 200)
		if v["revision"] != float64(1) || v["payload"].(map[string]any)["status"] != "RUNNING" {
			t.Fatal("old BAPE execution changed")
		}
	}
	bridge, err := NewSITHCOClosureApp(base, db, vault, HCOClosureBridge, nil)
	if err != nil {
		t.Fatal(err)
	}
	if bridge.requirePortableReviewTrust(hcoToolkitBrand, hcoClosureApplication) == nil {
		t.Fatal("bridge admitted HCO before registration")
	}
	checkBAPE(bridge)
	if _, err := NewSITHCOClosureApp(base, db, vault, HCOClosureActive, nil); err == nil {
		t.Fatal("silently activated")
	}
	for range 2 {
		if code, err := SwitchSITHCOClosure(base, db, vault, HCOClosureActive); err != nil || code != "HCO_REVIEW_ACTIVE" {
			t.Fatal(code, err)
		}
	}
	checkBAPE(bridge)
	active, err := NewSITHCOClosureApp(base, db, vault, HCOClosureActive, nil)
	if err != nil {
		t.Fatal(err)
	}
	if !active.hcoAdmission.accepting || !active.portableReviewScope(hcoToolkitBrand, hcoClosureApplication) ||
		active.portableReviewScope(anfToolkitBrand, hcoClosureApplication) || active.portableReviewScope(bapeToolkitBrand, bapeToolkitApp) {
		t.Fatal("wrong closure scope")
	}
	if !next.BioreReportRuleScopeEnabled() || len(active.taskWorkspaceGrants) != len(bridge.taskWorkspaceGrants) {
		t.Fatal("lost existing functions")
	}
	checkBAPE(active)
	drain, err := NewSITHCOClosureApp(base, db, vault, HCOClosureBridge, nil)
	if err != nil {
		t.Fatal(err)
	}
	if drain.hcoAdmission.accepting || drain.hcoAdmission.allow(db) == nil || drain.requirePortableReviewTrust(hcoToolkitBrand, hcoClosureApplication) != nil {
		t.Fatal("drain must finish receipts while refusing new approvals")
	}
	ex := Execution{ID: "hco-held", BrandID: hcoToolkitBrand, EmployeeID: "user", State: "QUEUED"}
	g := reviewSessionGrant{Challenge: "hco-pending", BrandID: hcoToolkitBrand, ApplicationID: hcoClosureApplication, ExecutionID: ex.ID, RedeemBy: now().Add(time.Minute), ExpiresAt: now().Add(time.Hour)}
	if err := db.Create(&ex).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&g).Error; err != nil {
		t.Fatal(err)
	}
	reject := func() {
		t.Helper()
		if code, err := SwitchSITHCOClosure(base, db, vault, HCOClosureRestore); err == nil || code != "HCO_REVIEW_DRAIN_REQUIRED" || get() != r.pairs[1].after {
			t.Fatal("in-flight rollback accepted", code, err)
		}
	}
	reject()
	if err := db.Model(&g).Update("redeem_by", now().Add(-time.Minute)).Error; err != nil {
		t.Fatal(err)
	}
	key := textHash("fixture-only")
	if err := db.Model(&g).Update("credential_hash", key).Error; err != nil {
		t.Fatal(err)
	}
	reject()
	if err := db.Model(&g).Update("expires_at", now().Add(-time.Minute)).Error; err != nil {
		t.Fatal(err)
	}
	held := AccountLock{AccountRef: "hco", ExecutionID: ex.ID, Fence: 1}
	if err := db.Create(&held).Error; err != nil {
		t.Fatal(err)
	}
	reject()
	if err := db.Model(&held).Update("execution_id", "").Error; err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if code, err := SwitchSITHCOClosure(base, db, vault, HCOClosureRestore); err != nil || code != "HCO_REVIEW_RESTORED" {
			t.Fatal(code, err)
		}
	}
	if get() != previous || active.hcoAdmission.allow(db) == nil {
		t.Fatal("restore failed to fence old active pod")
	}
	if _, err := NewSITHCOClosureApp(base, db, vault, HCOClosureActive, nil); err == nil {
		t.Fatal("active mode allowed after restore")
	}
	restored, err := NewSITHCOClosureApp(base, db, vault, HCOClosureRestore, nil)
	if err != nil {
		t.Fatal(err)
	}
	checkBAPE(restored)
	RuntimeSourceVersion = hcoClosurePredecessor
	oldApp, err := NewSITFiveWorkspaceApp(oldBase, oldConfig, db, vault, FiveScopeActive, nil)
	RuntimeSourceVersion = build
	if err != nil {
		t.Fatal("old release rejected exact restored state", err)
	}
	checkBAPE(oldApp)
	var audits int64
	if err := db.Model(&AuditEvent{}).Where("action IN ?", []string{"deployment.hco_review.activate", "deployment.hco_review.restore"}).Count(&audits).Error; err != nil || audits != 2 {
		t.Fatal("non-idempotent audit", audits, err)
	}
	t.Run("Rapido private files require compatible recovery even without optional tables", func(t *testing.T) {
		tx := db.Begin()
		if tx.Error != nil {
			t.Fatal(tx.Error)
		}
		defer tx.Rollback()
		if err := active.rapidoRecovery.allow(tx); err == nil {
			t.Fatal("late upload from an active pod admitted after #45 restore")
		}
		if _, err := hcoClosureTransition(r, tx, HCOClosureActive); err != nil {
			t.Fatal(err)
		}
		if err := bridge.rapidoRecovery.allow(tx); err != nil {
			t.Fatal("active registration refused upload", err)
		}
		for _, file := range []FileRecord{
			{ID: "ordinary-file", StorageKey: "ordinary", OriginalName: "rapido-standard.json", LineageID: "ordinary", Version: 1},
			{ID: "other-prefix", StorageKey: "other", LineageID: "rapido-privateish", Version: 1},
		} {
			if err := tx.Create(&file).Error; err != nil {
				t.Fatal(err)
			}
		}
		if _, err := hcoClosureTransition(r, tx, HCOClosureRestore); err != nil {
			t.Fatal("ordinary files prevented restore", err)
		}
		if _, err := hcoClosureTransition(r, tx, HCOClosureActive); err != nil {
			t.Fatal(err)
		}
		file := FileRecord{ID: "private-file", StorageKey: "private", LineageID: rapidoTaskFileLineage + "fixture", Version: 1, BrandID: rapidoSITBrand, ApplicationID: rapidoSITApplication, ModuleID: "P4", TaskID: "owned-task", CreatedBy: "owner"}
		if err := tx.Create(&file).Error; err != nil {
			t.Fatal(err)
		}
		if code, err := hcoClosureTransition(r, tx, HCOClosureRestore); err == nil || code != "HCO_REVIEW_COMPATIBLE_IMAGE_REQUIRED" {
			t.Fatal("unsafe #45 accepted", code, err)
		}
		var registration HAContract
		if err := tx.Take(&registration, "id = ?", "core").Error; err != nil || registration != r.pairs[1].after {
			t.Fatal("failed recovery changed registration", err)
		}
		if _, err := hcoClosureTransition(r, tx, HCOClosureCompatibleRestore); err != nil {
			t.Fatal(err)
		}
		if err := active.rapidoRecovery.allow(tx); err != nil {
			t.Fatal("compatible recovery refused private upload", err)
		}
		var reread FileRecord
		if err := tx.Take(&reread, "id = ?", file.ID).Error; err != nil || reread.LineageID != file.LineageID || reread.CreatedBy != file.CreatedBy || reread.TaskID != file.TaskID {
			t.Fatal("protected file altered", err)
		}
	})
	// Keep both new services live. A #45 rollback can no longer provide them.
	base.AntaImageBrandID = "aaaa0000000000000000000000000093"
	anta := base.AntaImageBrandID
	for _, row := range []any{&Brand{ID: anta, Name: "synthetic", Status: "ACTIVE", Epoch: 1, Revision: 1},
		&Application{ID: antaImageApp, Name: "synthetic", ModuleID: "P2", Actions: []string{"view", "workbench.post"}, Active: true, Revision: 1},
		&BrandApplication{BrandID: anta, ApplicationID: antaImageApp, Active: true, Revision: 1}} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	if err := MigrateAntaImages(db, anta); err != nil {
		t.Fatal(err)
	}
	if _, err := SwitchSITHCOClosure(base, db, vault, HCOClosureActive); err != nil {
		t.Fatal(err)
	}
	rules, err := BioreRuleMaintenanceProfile(base, HCOClosureActive, sitWorkspaceDBFingerprint)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := rules.ManageBioreReportRules(db, vault, nil); err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	for _, file := range bioreRuleNames {
		if err := os.WriteFile(filepath.Join(dir, file), []byte("synthetic: true\n"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	sha, err := rules.ManageBioreReportRules(db, vault, &BioreRuleChange{Directory: dir, Version: "V1", Reason: "synthetic"})
	if err != nil || !validSHA256(sha) {
		t.Fatal("synthetic rule publication", err)
	}
	for _, row := range []any{&Brand{ID: bioreToolkitBrand, Name: "fixture", Status: "ACTIVE", Epoch: 1, Revision: 1},
		&Application{ID: bioreDailyApp, Name: "biore", ModuleID: "P1", Actions: []string{"execute"}, Active: true, Revision: 1},
		&BrandApplication{BrandID: bioreToolkitBrand, ApplicationID: bioreDailyApp, Active: true, Revision: 1},
		&antaImage{Key: antaImageKey(anta, "admin", "11111111111111111111111111111119"), Name: "expired-fixture.png"}} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	active, err = NewSITHCOClosureApp(base, db, vault, HCOClosureActive, nil)
	if err != nil {
		t.Fatal(err)
	}
	tid := "hco-recovery-biore"
	route := "/service-task-workspaces/P1/" + bioreDailyApp + "/" + bioreToolkitBrand + "/tasks"
	var bioreBearer string
	for i, s := range active.Config.SharedWorkload.WorkspaceScopes {
		if s.BrandID == bioreToolkitBrand && s.ApplicationID == bioreDailyApp {
			bioreBearer = base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{byte(32 + i)}, 32))
		}
	}
	obj := createWorkspaceRequest{TaskID: tid, EmployeeID: "admin", IdempotencyKey: tid, RequestSHA256: textHash(tid), Payload: mustJSON(map[string]any{"state": "queued"}), Summary: mustJSON(map[string]any{"state": "queued"})}
	archiveTestRequest(t, active, "POST", route, bioreBearer, bytes.NewReader(mustJSON(obj)), nil, 201)
	if code, err := SwitchSITHCOClosure(base, db, vault, HCOClosureRestore); err == nil || code != "HCO_REVIEW_COMPATIBLE_IMAGE_REQUIRED" {
		t.Fatal("claimed #45 could restore registered services", code, err)
	}
	drain, err = NewSITHCOClosureApp(base, db, vault, HCOClosureBridge, nil)
	if err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if _, err := SwitchSITHCOClosure(base, db, vault, HCOClosureCompatibleRestore); err != nil {
			t.Fatal(err)
		}
	}
	checkBAPE(drain)
	checkCompat, err := NewSITHCOClosureApp(base, db, vault, HCOClosureCompatibleRestore, nil)
	if err != nil {
		t.Fatal(err)
	}
	if checkCompat.antaImages == nil || checkCompat.Config.AntaImageBrandID != anta {
		t.Fatal("compatible mode lost Anta")
	}
	checkBAPE(checkCompat)
	compatRules, err := BioreRuleMaintenanceProfile(base, HCOClosureCompatibleRestore, sitWorkspaceDBFingerprint)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := compatRules.ManageBioreReportRules(db, vault, nil); err != nil {
		t.Fatal(err)
	}
	restoreBase := base
	recoveryHA := *base.HA
	recoveryHA.SourceVersion = hcoCompatibleRecoverySource
	restoreBase.HA = &recoveryHA
	RuntimeSourceVersion = hcoCompatibleRecoverySource
	_, recoverConfig, err := SITFiveWorkspaceProfiles(restoreBase)
	if err != nil {
		t.Fatal(err)
	}
	restored, err = NewSITFiveWorkspaceApp(restoreBase, recoverConfig, db, vault, FiveScopeActive, nil)
	if err != nil {
		t.Fatal("separate recovery candidate refused compatible registration", err)
	}
	checkBAPE(restored)
	verified := archiveTestRequest(t, restored, "GET", route+"/"+tid+"/report-rules", bioreBearer, nil, nil, 200)
	if verified["version"] != "V1" || verified["sha256"] != sha {
		t.Fatal("restored task-bound V1 differs")
	}
	if restored.antaImages == nil || restored.Config.AntaImageBrandID != anta {
		t.Fatal("recovery binary lost Anta")
	}
	restoreRules, err := BioreRuleMaintenanceProfile(restoreBase, FiveScopeActive, sitWorkspaceDBFingerprint)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := restoreRules.ManageBioreReportRules(db, vault, nil); err != nil {
		t.Fatal("recovery binary lost Biore", err)
	}
	RuntimeSourceVersion = build
	if _, err := SwitchSITHCOClosure(base, db, vault, HCOClosureActive); err != nil {
		t.Fatal("re-activation after compatible recovery", err)
	}
}
