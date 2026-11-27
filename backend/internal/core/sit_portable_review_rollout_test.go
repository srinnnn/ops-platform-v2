package core

import (
	"context"
	"encoding/base64"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"gorm.io/gorm"
)

func TestSITPortableReviewPinsDeployedPilotProfile(t *testing.T) {
	base := bundledSITWorkspaceConfig(t)
	old, next, err := SITPortableReviewProfiles(base)
	if err != nil {
		t.Fatal(err)
	}
	if old.PortableReviewSessions || !next.PortableReviewSessions ||
		len(old.SharedWorkload.ReviewPilots) != 3 || len(old.SharedWorkload.WorkspaceScopes) != 4 {
		t.Fatal("changed the existing pilot profile")
	}
	if len(old.PortableReviewClosureScopes) != 0 || len(next.PortableReviewClosureScopes) != 2 ||
		next.PortableReviewClosureScopes[0].BrandID != "e4df136a99874a164cf5910e8f8921c9" ||
		next.PortableReviewClosureScopes[1].BrandID != "b3fcfcc319ba669fae2a92780cc62601" {
		t.Fatal("portable activation must be restricted to the ANF and BAPE pilot scopes")
	}
	vault := sitWorkspaceTestVault()
	for _, scope := range old.SharedWorkload.WorkspaceScopes {
		vault.values[scope.VerifierRef] = textHash(scope.VerifierRef)
	}
	rollout, err := sitPortableReviewContracts(base, next, vault, vault)
	if err != nil {
		t.Fatal(err)
	}
	targetSource := RuntimeSourceVersion
	legacyHA := *old.HA
	legacyHA.SourceVersion = sitPortableReviewPredecessor
	old.HA = &legacyHA
	RuntimeSourceVersion = sitPortableReviewPredecessor
	registered, err := ExpectedHAContract(old, vault)
	RuntimeSourceVersion = targetSource
	if err != nil || registered != rollout.prior {
		t.Fatalf("bridge does not reproduce the registered pilot contract: %v", err)
	}
	if rollout.successor.SourceVersion != targetSource || rollout.successor.ConfigDigest == registered.ConfigDigest {
		t.Fatal("successor does not identify the target source and feature flag")
	}
	altered := next
	altered.MaxFileBytes++
	if _, err := sitPortableReviewContracts(base, altered, vault, vault); err == nil {
		t.Fatal("approved an unrelated change")
	}
	altered = next
	altered.PortableReviewClosureScopes = next.PortableReviewClosureScopes[:1]
	alteredContract, err := ExpectedHAContract(altered, vault)
	if err != nil || alteredContract.ConfigDigest == rollout.successor.ConfigDigest {
		t.Fatalf("HA config digest does not bind the trusted scope list: %v", err)
	}
	if _, err := sitPortableReviewContracts(base, altered, vault, vault); err == nil {
		t.Fatal("accepted activation with a different trusted scope list")
	}
	altered.PortableReviewClosureScopes = []ReviewPilotScope{{BrandID: "unregistered", ApplicationID: "p4-anf-hco-review"}}
	if err := altered.Validate(); err == nil {
		t.Fatal("trusted an unconfigured pilot scope")
	}
	seed := testApp(t)
	if _, err := NewSITPortableReviewBridge(base, next, seed.DB, vault, vault, nil); err == nil {
		t.Fatal("non-PostgreSQL bridge accepted")
	}
	if code, err := ActivateSITPortableReview(base, next, seed.DB, vault, nil); code != "WORKSPACE_ROLLOUT_TARGET_MISMATCH" || err == nil {
		t.Fatalf("non-PostgreSQL activation accepted: %s %v", code, err)
	}
	if code, err := StageSITPortableReviewToolkits(base, next, seed.DB, vault, vault, nil); code != "WORKSPACE_ROLLOUT_TARGET_MISMATCH" || err == nil {
		t.Fatalf("non-PostgreSQL toolkit staging accepted: %s %v", code, err)
	}
}

func TestSITPortableReviewMigrationAndRegistrySwitch(t *testing.T) {
	seed, base, vault := haFixture(t)
	vault.Values["portable-sign"] = base64.StdEncoding.EncodeToString([]byte(strings.Repeat("P", 32)))
	vault.Values["portable-verifier"] = textHash("portable-verifier-fixture")
	vault.Values["portable-workspace"] = textHash("portable-workspace-fixture")
	base.SharedWorkload = &SharedWorkloadConfig{
		ServiceID: "fixture-service", SigningKeyRef: "portable-sign", VerifierRef: "portable-verifier",
		WorkspaceVerifierRef: "portable-workspace",
		ReviewPilots:         []ReviewPilotScope{{BrandID: "fixture-brand", ApplicationID: "p4-anf-hco-review"}},
	}
	next := base
	next.PortableReviewSessions = true
	active, err := ExpectedHAContract(base, vault)
	if err != nil {
		t.Fatal(err)
	}
	prior, err := withWorkloadConfigDigest(base, vault, contractAtSource(base, active, sitPortableReviewPredecessor, nil, nil))
	if err != nil {
		t.Fatal(err)
	}
	successor, err := ExpectedHAContract(next, vault)
	if err != nil {
		t.Fatal(err)
	}
	if err := seed.DB.Create(&prior).Error; err != nil {
		t.Fatal(err)
	}
	rollout := sitPortableReviewTransition{active: base, prior: prior, successor: successor}
	var published int
	var publisherFailure error
	publish := func() error {
		published++
		return publisherFailure
	}
	run := func(profile sitPortableReviewTransition) (code string, err error) {
		err = coreTransaction(seed.DB, func(tx *gorm.DB) error {
			var failure error
			code, failure = activateSITPortableReviewTransaction(tx, profile, next, publish)
			return failure
		})
		return code, err
	}
	checkRegistration := func(want HAContract, schemaInstalled bool) {
		t.Helper()
		var current HAContract
		if err := seed.DB.Take(&current, "id = ?", "core").Error; err != nil || current != want {
			t.Fatalf("unexpected registration: %+v %v", current, err)
		}
		ready, err := taskWorkspaceMigrationStatus(seed.DB, &reviewSessionGrant{}, reviewSessionSchema, validateReviewSessionSchema)
		if err != nil || ready != schemaInstalled {
			t.Fatalf("0012 expected installed=%t, got %t %v", schemaInstalled, ready, err)
		}
	}
	if code, err := run(rollout); code != "WORKSPACE_ROLLOUT_SCHEMA_REQUIRES_REVIEW" || err == nil {
		t.Fatalf("activation accepted missing prerequisites: %s %v", code, err)
	}
	checkRegistration(prior, false)
	if err := MigrateTaskBindings(seed.DB); err != nil {
		t.Fatal(err)
	}
	if err := MigrateTaskWorkspaces(seed.DB); err != nil {
		t.Fatal(err)
	}
	stageCalls := 0
	stagePublisher := func() error { stageCalls++; return nil }
	for range 2 {
		code, err := stageSITPortableReviewToolkits(seed.DB, rollout, stagePublisher)
		if err != nil || code != "PORTABLE_REVIEW_TOOLKITS_STAGED" {
			t.Fatalf("toolkit staging did not complete: %s %v", code, err)
		}
		checkRegistration(prior, false)
	}
	if code, err := stageSITPortableReviewToolkits(seed.DB, rollout, func() error { return errors.New("fixture failure") }); code != "WORKSPACE_ROLLOUT_TOOLKIT_FAILED" || err == nil {
		t.Fatalf("toolkit staging hid publication failure: %s %v", code, err)
	}
	checkRegistration(prior, false)
	settings := &haBridge{predecessor: &prior, successor: successor, requiredSuccessorSchema: reviewSessionSchema}
	bridge, err := newApp(base, seed.DB, vault, seed.Identity, settings)
	if err != nil {
		t.Fatal(err)
	}
	ready := func(app *App) {
		t.Helper()
		recorder := httptest.NewRecorder()
		app.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/health/ready", nil))
		if recorder.Code != http.StatusOK {
			t.Fatalf("readiness returned %d: %s", recorder.Code, recorder.Body.String())
		}
	}
	ready(bridge)
	if bridge.Config.PortableReviewSessions {
		t.Fatal("bridge enabled portable sessions")
	}
	if _, err := NewApp(next, seed.DB, vault, seed.Identity); err == nil {
		t.Fatal("ordinary portable startup succeeded before activation")
	}
	wrong := rollout
	wrong.prior.ConfigDigest = textHash("wrong prior")
	if code, err := run(wrong); code != "WORKSPACE_ROLLOUT_CONTRACT_MISMATCH" || err == nil {
		t.Fatalf("unexpected prior registration accepted: %s %v", code, err)
	}
	if err := seed.DB.Exec(`CREATE TRIGGER fixture_review_audit_failure BEFORE INSERT ON audit_events WHEN NEW.action = 'deployment.review_session.activate' BEGIN SELECT RAISE(ABORT, 'fixture'); END`).Error; err != nil {
		t.Fatal(err)
	}
	if code, err := run(rollout); code != "WORKSPACE_ROLLOUT_TRANSACTION_FAILED" || err == nil {
		t.Fatalf("activation ignored audit failure: %s %v", code, err)
	}
	if published != 0 {
		t.Fatal("rejected activation attempted to publish toolkits")
	}
	checkRegistration(prior, false)
	ready(bridge)
	if err := seed.DB.Exec(`DROP TRIGGER fixture_review_audit_failure`).Error; err != nil {
		t.Fatal(err)
	}
	publisherFailure = errors.New("fixture toolkit failure")
	if code, err := run(rollout); code != "WORKSPACE_ROLLOUT_TOOLKIT_FAILED" || err == nil {
		t.Fatalf("activation ignored toolkit failure: %s %v", code, err)
	}
	checkRegistration(prior, false)
	ready(bridge)
	publisherFailure = nil
	if code, err := run(rollout); code != "WORKSPACE_ROLLOUT_ACTIVATED" || err != nil {
		t.Fatalf("activation failed: %s %v", code, err)
	}
	checkRegistration(successor, true)
	if code, err := stageSITPortableReviewToolkits(seed.DB, rollout, stagePublisher); code != "WORKSPACE_ROLLOUT_CONTRACT_MISMATCH" || err == nil || stageCalls != 2 {
		t.Fatalf("staging ran after authorization activation: %s %v (%d writes)", code, err, stageCalls)
	}
	ready(bridge)
	restartBridge, err := newApp(base, seed.DB, vault, seed.Identity, settings)
	if err != nil {
		t.Fatalf("bridge restart after migration failed: %v", err)
	}
	ready(restartBridge)
	restartActive, err := NewApp(next, seed.DB, vault, seed.Identity)
	if err != nil || !restartActive.Config.PortableReviewSessions {
		t.Fatalf("active restart without marker failed: %v", err)
	}
	ready(restartActive)
	if code, err := run(rollout); code != "WORKSPACE_ROLLOUT_ALREADY_ACTIVE" || err != nil {
		t.Fatalf("activation replay failed: %s %v", code, err)
	}
	if published != 3 {
		t.Fatalf("expected failed publication, successful publication and readback replay, got %d", published)
	}
	var count int64
	if err := seed.DB.Model(&AuditEvent{}).Where("action = ?", "deployment.review_session.activate").Count(&count).Error; err != nil || count != 1 {
		t.Fatalf("expected exactly one activation audit, got %d: %v", count, err)
	}
	rollback := errors.New("restore fixture review ledger")
	if err := seed.DB.Transaction(func(tx *gorm.DB) error {
		if err := tx.Delete(&SchemaMigration{}, "version = ?", reviewSessionSchema).Error; err != nil {
			return err
		}
		copyBridge := *bridge
		copyBridge.DB = tx
		if err := setupHAWithBridge(&copyBridge, settings); err == nil {
			t.Fatal("bridge accepted successor without 0012 ledger")
		}
		if code, err := activateSITPortableReviewTransaction(tx, rollout, next, publish); code != "WORKSPACE_ROLLOUT_SCHEMA_REQUIRES_REVIEW" || err == nil {
			t.Fatalf("replay accepted successor without 0012 ledger: %s %v", code, err)
		}
		return rollback
	}); !errors.Is(err, rollback) {
		t.Fatal(err)
	}
	if err := bridge.haCheck(context.Background()); err != nil {
		t.Fatal(err)
	}
}
