package core

import (
	"context"
	"errors"
	"maps"
	"testing"

	"gorm.io/gorm"
)

func TestSITPilotWorkspaceProfilesPreserveDeployedContract(t *testing.T) {
	base := bundledSITWorkspaceConfig(t)
	current, pilots, err := SITPilotWorkspaceProfiles(base)
	if err != nil {
		t.Fatal(err)
	}
	if current.HA.ConfigVersion != pilots.HA.ConfigVersion || len(current.SharedWorkload.WorkspaceScopes) != 0 ||
		len(pilots.SharedWorkload.WorkspaceScopes) != 4 || len(pilots.SharedWorkload.ReviewPilots) != 3 {
		t.Fatal("new scopes changed legacy task credentials or legacy scope")
	}
	store := sitWorkspaceTestVault()
	pilotStore := &beeEnvVault{values: maps.Clone(store.values)}
	for _, scope := range pilots.SharedWorkload.WorkspaceScopes {
		pilotStore.values[scope.VerifierRef] = textHash(scope.VerifierRef)
	}
	rollout, err := sitPilotWorkspaceContracts(base, pilots, store, pilotStore)
	if err != nil {
		t.Fatal(err)
	}
	targetSource := RuntimeSourceVersion
	RuntimeSourceVersion = sitPilotWorkspacePredecessor
	originalHA := *current.HA
	originalHA.SourceVersion = sitPilotWorkspacePredecessor
	current.HA = &originalHA
	registered, err := ExpectedHAContract(current, store)
	RuntimeSourceVersion = targetSource
	if err != nil || registered != rollout.prior {
		t.Fatalf("bridge does not derive the exact deployed contract: %v", err)
	}
	if rollout.successor.SourceVersion != targetSource || rollout.successor.ConfigDigest == registered.ConfigDigest {
		t.Fatal("successor does not identify the new source and scopes")
	}
	bad := pilots
	bad.MaxFileBytes++
	if _, err := sitPilotWorkspaceContracts(base, bad, store, pilotStore); err == nil {
		t.Fatal("approved an unrelated change")
	}
	pilotStore.values["bee-pilot-primary"] = store.values["bee-legacy-workspace-verifier-v1"]
	if _, err := sitPilotWorkspaceContracts(base, pilots, store, pilotStore); err == nil {
		t.Fatal("approved a verifier shared with the legacy workspace")
	}

	seed := testApp(t)
	if _, err := NewSITPilotWorkspaceBridge(base, pilots, seed.DB, store, pilotStore, nil); err == nil {
		t.Fatal("SQLite accepted by production pilot bridge")
	}
	code, err := ActivateSITPilotWorkspace(base, pilots, seed.DB, pilotStore, func() error {
		t.Fatal("toolkit publication reached on non-PostgreSQL")
		return nil
	})
	if err == nil || code != "WORKSPACE_ROLLOUT_TARGET_MISMATCH" {
		t.Fatalf("wrong pilot activation target: %s %v", code, err)
	}
}

func TestSITPilotWorkspaceActivationKeepsExistingBridgeAvailable(t *testing.T) {
	seed, base, vault := haFixture(t)
	if err := InitializeHAContract(base, seed.DB, vault); err != nil {
		t.Fatal(err)
	}
	prior, err := ExpectedHAContract(base, vault)
	if err != nil {
		t.Fatal(err)
	}
	successor := prior
	successor.SourceVersion = "pilot-fixture-source"
	successor.ConfigDigest = textHash("pilot fixture scope grants")
	next := base
	next.SharedWorkload = &SharedWorkloadConfig{ServiceID: "fixture-service", VerifierRef: "fixture-verifier", WorkspaceVerifierRef: "fixture-workspace-verifier"}
	published := 0
	publish := func() error { published++; return nil }
	run := func(old HAContract, callback func() error) (code string, err error) {
		err = coreTransaction(seed.DB, func(tx *gorm.DB) error {
			var failure error
			code, failure = activateSITWorkspaceTransition(tx, old, successor, next, nil, callback, false)
			return failure
		})
		return code, err
	}
	if code, err := run(prior, publish); code != "WORKSPACE_ROLLOUT_SCHEMA_REQUIRES_REVIEW" || err == nil || published != 0 {
		t.Fatalf("pilot cannot install missing schemas: %s %v", code, err)
	}
	if err := MigrateTaskBindings(seed.DB); err != nil {
		t.Fatal(err)
	}
	if err := MigrateTaskWorkspaces(seed.DB); err != nil {
		t.Fatal(err)
	}
	bridge, err := newApp(base, seed.DB, vault, seed.Identity, &haBridge{predecessor: &prior, successor: successor})
	if err != nil {
		t.Fatal(err)
	}
	checkRegistration := func(want HAContract) {
		t.Helper()
		var current HAContract
		if err := seed.DB.Take(&current, "id = ?", "core").Error; err != nil || current != want {
			t.Fatalf("unexpected registration: %+v %v", current, err)
		}
		if err := bridge.haCheck(context.Background()); err != nil {
			t.Fatalf("bridge readiness: %v", err)
		}
	}
	wrong := prior
	wrong.SourceVersion = "unrelated-source"
	if code, err := run(wrong, publish); code != "WORKSPACE_ROLLOUT_CONTRACT_MISMATCH" || err == nil || published != 0 {
		t.Fatalf("unexpected predecessor accepted: %s %v", code, err)
	}
	if code, err := run(prior, func() error { return errors.New("fixture publication failed") }); code != "WORKSPACE_ROLLOUT_TOOLKIT_FAILED" || err == nil {
		t.Fatalf("publication failure: %s %v", code, err)
	}
	checkRegistration(prior)
	if code, err := run(prior, publish); code != "WORKSPACE_ROLLOUT_ACTIVATED" || err != nil || published != 1 {
		t.Fatalf("pilot activation: %s %v, publication count %d", code, err, published)
	}
	checkRegistration(successor)
	if _, err := newApp(base, seed.DB, vault, seed.Identity, &haBridge{predecessor: &prior, successor: successor}); err != nil {
		t.Fatalf("bridge restart after activation: %v", err)
	}
	if code, err := run(prior, nil); code != "WORKSPACE_ROLLOUT_ALREADY_ACTIVE" || err != nil || published != 1 {
		t.Fatalf("pilot activation replay: %s %v, publication count %d", code, err, published)
	}
	var records int64
	if err := seed.DB.Model(&AuditEvent{}).Where("action = ?", "deployment.workspace.activate").Count(&records).Error; err != nil || records != 1 {
		t.Fatalf("pilot activation audit count %d: %v", records, err)
	}
}
