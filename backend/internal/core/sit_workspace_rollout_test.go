package core

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"gorm.io/gorm"
)

func bundledSITWorkspaceConfig(t *testing.T) Config {
	t.Helper()
	profile := os.Getenv("OPS_CORE_TEST_SIT_ROLLOUT_CONFIG")
	if profile == "" {
		t.Skip("NOT_RUN: controlled Shanghai SIT rollout profile not supplied")
	}
	if !filepath.IsAbs(profile) {
		t.Fatal("an absolute controlled profile path is required")
	}
	previousSource := RuntimeSourceVersion
	RuntimeSourceVersion = strings.Repeat("a", 40)
	t.Cleanup(func() { RuntimeSourceVersion = previousSource })
	t.Setenv("OPS_CORE_PUBLIC_ORIGIN", "https://portal.example.test")
	raw, err := os.ReadFile(profile)
	if err != nil {
		t.Fatal("could not read the controlled rollout profile")
	}
	path := filepath.Join(t.TempDir(), "config.json")
	if err := os.WriteFile(path, bytes.ReplaceAll(raw, []byte("@CORE_SOURCE_SHA@"), []byte(RuntimeSourceVersion)), 0600); err != nil {
		t.Fatal(err)
	}
	base, err := LoadConfig(path)
	if err != nil {
		t.Fatal(err)
	}
	return base
}

func TestSITWorkspaceProfileRejectsUnapprovedDatabase(t *testing.T) {
	t.Setenv(beePublicOriginVariable, "https://portal.example.invalid")
	c := syntheticBEERuntimeConfig(t)
	c.HA.ClusterID = sitWorkspaceCluster
	c.HA.ConfigVersion = sitWorkspaceLegacyVersion
	c.HA.SourceVersion = strings.Repeat("a", 40)
	c.HA.SharedStorageID = sitWorkspaceStorage
	c.HA.ExpectedDatabaseFingerprint = sitWorkspaceDBFingerprint
	c.StorageRoot = sitWorkspaceNAS
	c.SharedNASRoot = sitWorkspaceNAS

	// The supplied contract claims the approved database identity, but the
	// actual synthetic connection must fail the original pinned check.
	if _, err := SITWorkspaceProfile(c); err == nil || err.Error() != "WORKSPACE_ROLLOUT_PROFILE_INVALID" {
		t.Fatal("approved rollout accepted an unrelated connection")
	}
}

func TestSITWorkspaceProfilePinsBundledScopeAndKeepsLegacy(t *testing.T) {
	base := bundledSITWorkspaceConfig(t)
	next, err := SITWorkspaceProfile(base)
	if err != nil {
		t.Fatal(err)
	}
	if base.HA.Replicas != 1 || base.SharedWorkload != nil || len(base.SecretProvider.Bindings) != 6 || next.HA.Replicas != 2 ||
		next.HA.ConfigVersion != sitWorkspaceActiveVersion || next.HA.SourceVersion != base.HA.SourceVersion ||
		next.SecretProvider.Bindings[next.SharedWorkload.WorkspaceVerifierRef] != string(beeWorkspaceVerifierRole) {
		t.Fatal("profile mutation or wrong workspace settings")
	}
	for _, alter := range []func(*Config){
		func(c *Config) { c.DatabaseDSN = strings.Replace(c.DatabaseDSN, "/rsc-1zu?", "/other?", 1) },
		func(c *Config) { c.SharedNASRoot += "/other" },
		func(c *Config) { c.HA.ClusterID = "other" },
		func(c *Config) { c.HA.ConfigVersion = "other" },
	} {
		bad := base
		ha := *base.HA
		bad.HA = &ha
		alter(&bad)
		if _, err := SITWorkspaceProfile(bad); err == nil {
			t.Fatal("accepted unrelated profile")
		}
	}
	store := sitWorkspaceTestVault()
	prior, successor, err := sitWorkspaceContracts(base, next, store, store)
	if err != nil || prior.SourceVersion != successor.SourceVersion || prior.ConfigDigest == successor.ConfigDigest {
		t.Fatalf("exact contracts: %v", err)
	}
	bad := next
	bad.MaxFileBytes++
	if _, _, err := sitWorkspaceContracts(base, bad, store, store); err == nil {
		t.Fatal("authorized unrelated successor")
	}
	seed := testApp(t)
	if _, err := NewSITWorkspaceBridge(base, next, seed.DB, store, store, nil); err == nil {
		t.Fatal("SQLite accepted by production bridge")
	}
	code, err := ActivateSITWorkspace(base, next, seed.DB, store, func() error {
		t.Fatal("toolkit callback reached for SQLite")
		return nil
	})
	if err == nil || code != "WORKSPACE_ROLLOUT_TARGET_MISMATCH" {
		t.Fatalf("wrong activation target: %s %v", code, err)
	}
}

func sitWorkspaceTestVault() *beeEnvVault {
	values := map[string]string{}
	for i, ref := range []string{"bee-sign-v1", "bee-encrypt-v1", "bee-domain-v1", "bee-cursor-v1", "bee-biore-task-v1"} {
		values[ref] = base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{byte(i + 1)}, 32))
	}
	values["bee-biore-verifier-v1"] = textHash("archive-fixture")
	values["bee-biore-workspace-verifier-v1"] = textHash("workspace-fixture")
	return &beeEnvVault{values: values}
}

func TestSITWorkspaceActivationTransactionRollsBackAndCommitsOnce(t *testing.T) {
	seed, base, vault := haFixture(t)
	if err := InitializeHAContract(base, seed.DB, vault); err != nil {
		t.Fatal(err)
	}
	prior, err := ExpectedHAContract(base, vault)
	if err != nil {
		t.Fatal(err)
	}
	successor := prior
	successor.ConfigDigest = textHash("fixture successor")
	next := base
	next.SharedWorkload = &SharedWorkloadConfig{ServiceID: "fixture-service", VerifierRef: "fixture-verifier", WorkspaceVerifierRef: "fixture-workspace-verifier"}
	checkPrior := func() {
		t.Helper()
		var current HAContract
		if err := seed.DB.Take(&current, "id = ?", "core").Error; err != nil || current != prior {
			t.Fatalf("prior contract: %+v %v", current, err)
		}
		if seed.DB.Migrator().HasTable(&serviceTaskBinding{}) || seed.DB.Migrator().HasTable(&serviceTaskWorkspace{}) {
			t.Fatal("partial migration survived rollback")
		}
	}
	published := 0
	publish := func() error { published++; return nil }
	run := func(old HAContract, callback func() error) (code string, err error) {
		err = coreTransaction(seed.DB, func(tx *gorm.DB) error {
			var failure error
			code, failure = activateSITWorkspaceTransaction(tx, old, successor, next, nil, callback)
			return failure
		})
		return code, err
	}
	wrong := prior
	wrong.ConfigDigest = textHash("unrelated")
	if code, err := run(wrong, publish); err == nil || code != "WORKSPACE_ROLLOUT_CONTRACT_MISMATCH" || published != 0 {
		t.Fatalf("wrong predecessor: %s %v", code, err)
	}
	checkPrior()
	rollback := errors.New("fixture rollback")
	if err := seed.DB.Transaction(func(tx *gorm.DB) error {
		if err := tx.Migrator().CreateTable(&serviceTaskWorkspace{}); err != nil {
			return err
		}
		code, err := activateSITWorkspaceTransaction(tx, prior, successor, next, nil, publish)
		if code != "WORKSPACE_ROLLOUT_SCHEMA_REQUIRES_REVIEW" || err == nil || published != 0 {
			t.Fatalf("unchecked partial migration: %s %v", code, err)
		}
		return rollback
	}); !errors.Is(err, rollback) {
		t.Fatal(err)
	}
	checkPrior()
	if code, err := run(prior, func() error { return errors.New("fixture publish error") }); err == nil || code != "WORKSPACE_ROLLOUT_TOOLKIT_FAILED" {
		t.Fatalf("publish failure: %s %v", code, err)
	}
	checkPrior()
	if err := seed.DB.Exec(`CREATE TRIGGER fixture_workspace_audit_failure BEFORE INSERT ON audit_events WHEN NEW.action = 'deployment.workspace.activate' BEGIN SELECT RAISE(ABORT, 'fixture'); END`).Error; err != nil {
		t.Fatal(err)
	}
	if code, err := run(prior, publish); err == nil || code != "WORKSPACE_ROLLOUT_TRANSACTION_FAILED" || published != 1 {
		t.Fatalf("audit failure: %s %v", code, err)
	}
	checkPrior()
	if err := seed.DB.Exec(`DROP TRIGGER fixture_workspace_audit_failure`).Error; err != nil {
		t.Fatal(err)
	}
	bridge, err := newApp(base, seed.DB, vault, seed.Identity, &haBridge{successor: successor})
	if err != nil {
		t.Fatal(err)
	}
	if code, err := run(prior, publish); err != nil || code != "WORKSPACE_ROLLOUT_ACTIVATED" || published != 2 {
		t.Fatalf("activation: %s %v", code, err)
	}
	if err := bridge.haCheck(context.Background()); err != nil {
		t.Fatalf("legacy bridge could not recognize successor: %v", err)
	}
	if _, err := NewApp(base, seed.DB, vault, seed.Identity); err == nil {
		t.Fatal("ordinary legacy app accepted successor")
	}
	if code, err := run(prior, nil); err != nil || code != "WORKSPACE_ROLLOUT_ALREADY_ACTIVE" || published != 2 {
		t.Fatalf("replay: %s %v", code, err)
	}
	if err := seed.DB.Transaction(func(tx *gorm.DB) error {
		if err := tx.Delete(&SchemaMigration{}, "version = ?", workspaceSchema).Error; err != nil {
			return err
		}
		code, err := activateSITWorkspaceTransaction(tx, prior, successor, next, nil, publish)
		if code != "WORKSPACE_ROLLOUT_SCHEMA_REQUIRES_REVIEW" || err == nil || published != 2 {
			t.Fatalf("replay without workspace ledger: %s %v", code, err)
		}
		return rollback
	}); !errors.Is(err, rollback) {
		t.Fatal(err)
	}
	var count int64
	if err := seed.DB.Model(&AuditEvent{}).Where("action = ?", "deployment.workspace.activate").Count(&count).Error; err != nil || count != 1 {
		t.Fatalf("activation audit count %d: %v", count, err)
	}
}
