package core

import (
	"errors"
	"maps"
	"reflect"
	"strings"

	"gorm.io/gorm"
)

const sitPilotWorkspacePredecessor = "3281b3aba7bc5d248d36a7108f0409e958c86fc6"

// SITPilotWorkspaceProfiles derives the existing dedicated runtime and its one
// approved successor from the same bundled Core image configuration.
func SITPilotWorkspaceProfiles(bundled Config) (Config, Config, error) {
	active, err := SITWorkspaceProfile(bundled)
	if err != nil {
		return Config{}, Config{}, err
	}
	if active.HA.SourceVersion == sitPilotWorkspacePredecessor {
		return Config{}, Config{}, errors.New("WORKSPACE_ROLLOUT_PROFILE_INVALID")
	}
	pilots := active
	provider := *pilots.SecretProvider
	provider.Bindings = maps.Clone(provider.Bindings)
	workload := *pilots.SharedWorkload
	var scopes []struct {
		config TaskWorkspaceScope
		env    string
	}
	for _, role := range []string{"primary", "partner", "export"} {
		profile, ok := reviewProfiles[role]
		if !ok {
			return Config{}, Config{}, errors.New("WORKSPACE_ROLLOUT_PROFILE_INVALID")
		}
		scope := profile.workspace()
		if role == "export" {
			scope.VerifierRef = "bee-pilot-" + strings.ToLower(profile.Code)
		}
		scopes = append(scopes, struct {
			config TaskWorkspaceScope
			env    string
		}{scope, profile.Environment})
	}
	legacy, ok := reviewProfiles["legacy"]
	if !ok {
		return Config{}, Config{}, errors.New("WORKSPACE_ROLLOUT_PROFILE_INVALID")
	}
	scopes = append(scopes, struct {
		config TaskWorkspaceScope
		env    string
	}{
		TaskWorkspaceScope{ModuleID: "P1", BrandID: legacy.BrandID, ApplicationID: legacyDailyApp, VerifierRef: "bee-pilot-" + strings.ToLower(legacy.Code) + "-p1"},
		"OPS_CORE_TASK_WORKSPACE_" + legacy.Code + "_P1_SECRET_SHA256"})
	for _, scope := range scopes {
		if _, exists := provider.Bindings[scope.config.VerifierRef]; exists {
			return Config{}, Config{}, errors.New("WORKSPACE_ROLLOUT_PROFILE_INVALID")
		}
		provider.Bindings[scope.config.VerifierRef] = scope.env
		workload.WorkspaceScopes = append(workload.WorkspaceScopes, scope.config)
		if scope.config.ModuleID == "P4" {
			workload.ReviewPilots = append(workload.ReviewPilots, ReviewPilotScope{
				BrandID: scope.config.BrandID, ApplicationID: scope.config.ApplicationID,
			})
		}
	}
	pilots.SecretProvider = &provider
	pilots.SharedWorkload = &workload
	// The version is part of existing task credentials. The additional
	// scopes and verifier hashes change the HA digest without revoking them.
	if err := pilots.Validate(); err != nil {
		return Config{}, Config{}, err
	}
	return active, pilots, nil
}

type sitPilotWorkspaceTransition struct {
	active           Config
	prior, successor HAContract
	domainKeys       map[string][]byte
}

func sitPilotWorkspaceContracts(bundled, next Config, activeVault, nextVault SecretStore) (sitPilotWorkspaceTransition, error) {
	var rollout sitPilotWorkspaceTransition
	active, derived, err := SITPilotWorkspaceProfiles(bundled)
	if err != nil {
		return rollout, err
	}
	if !reflect.DeepEqual(next.withDefaults(), derived.withDefaults()) || activeVault == nil || nextVault == nil ||
		activeVault.Synthetic() || nextVault.Synthetic() {
		return rollout, errors.New("WORKSPACE_ROLLOUT_PROFILE_INVALID")
	}
	active = active.withDefaults()
	keys, err := loadUACDomainAccountKeys(active, activeVault)
	if err != nil {
		return rollout, err
	}
	auditKeys, err := configuredAuditCursorKeys(active, activeVault, keys)
	if err != nil {
		return rollout, err
	}
	before, err := expectedHAContract(active, activeVault, keys, auditKeys)
	if err != nil {
		return rollout, err
	}
	sameActive, err := ExpectedHAContract(active, nextVault)
	if err != nil {
		return rollout, err
	}
	if before != sameActive {
		return rollout, errors.New("WORKSPACE_ROLLOUT_PROFILE_INVALID")
	}
	successor, err := ExpectedHAContract(derived, nextVault)
	if err != nil {
		return rollout, err
	}
	beforeIdentity, successorIdentity := before, successor
	beforeIdentity.ConfigDigest, successorIdentity.ConfigDigest = "", ""
	if beforeIdentity != successorIdentity || before.ConfigDigest == successor.ConfigDigest {
		return rollout, errors.New("WORKSPACE_ROLLOUT_PROFILE_INVALID")
	}
	prior, err := withWorkloadConfigDigest(active, activeVault,
		contractAtSource(active, before, sitPilotWorkspacePredecessor, keys, auditKeys))
	if err != nil {
		return rollout, err
	}
	return sitPilotWorkspaceTransition{active: active, prior: prior, successor: successor, domainKeys: keys}, nil
}

// NewSITPilotWorkspaceBridge runs the previously enabled runtime while accepting
// the exact registered old-source row and the exact pilot successor.
func NewSITPilotWorkspaceBridge(bundled, next Config, db *gorm.DB, activeVault, nextVault SecretStore, identity IdentityProvider) (*App, error) {
	if db == nil || db.Dialector.Name() != "postgres" {
		return nil, errors.New("WORKSPACE_ROLLOUT_TARGET_MISMATCH")
	}
	rollout, err := sitPilotWorkspaceContracts(bundled, next, activeVault, nextVault)
	if err != nil {
		return nil, err
	}
	return newApp(rollout.active, db, activeVault, identity,
		&haBridge{predecessor: &rollout.prior, successor: rollout.successor})
}

// ActivateSITPilotWorkspace advances the source and scope in one renewal.
// The dedicated workspace and its prerequisites must already be installed.
func ActivateSITPilotWorkspace(bundled, next Config, db *gorm.DB, vault SecretStore, publish func() error) (string, error) {
	if db == nil || db.Dialector.Name() != "postgres" {
		return "WORKSPACE_ROLLOUT_TARGET_MISMATCH", errors.New("unexpected database engine")
	}
	rollout, err := sitPilotWorkspaceContracts(bundled, next, vault, vault)
	if err != nil {
		return "WORKSPACE_ROLLOUT_CONFIG_INVALID", err
	}
	return runSITWorkspaceActivation(db, func(tx *gorm.DB) (string, error) {
		return activateSITWorkspaceTransition(tx, rollout.prior, rollout.successor, next, rollout.domainKeys, publish, false)
	})
}
