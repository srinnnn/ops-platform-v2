package core

import (
	"errors"
	"reflect"

	"gorm.io/gorm"
)

const sitPortableReviewPredecessor = "84488f6ff6ef11d70a68fb7e62d789d5b065c1c2"

// SITPortableReviewProfiles derives the registered pilot runtime and the
// only successor allowed to enable portable review sessions.
func SITPortableReviewProfiles(bundled Config) (Config, Config, error) {
	_, active, err := SITPilotWorkspaceProfiles(bundled)
	if err != nil {
		return Config{}, Config{}, err
	}
	if active.HA.SourceVersion == sitPortableReviewPredecessor || active.PortableReviewSessions {
		return Config{}, Config{}, errors.New("WORKSPACE_ROLLOUT_PROFILE_INVALID")
	}
	next := active
	next.PortableReviewSessions = true
	for _, scope := range active.SharedWorkload.WorkspaceScopes {
		if scope.VerifierRef == "bee-pilot-anf" || scope.VerifierRef == "bee-pilot-bape" {
			next.PortableReviewClosureScopes = append(next.PortableReviewClosureScopes,
				ReviewPilotScope{BrandID: scope.BrandID, ApplicationID: scope.ApplicationID})
		}
	}
	if len(next.PortableReviewClosureScopes) != 2 {
		return Config{}, Config{}, errors.New("WORKSPACE_ROLLOUT_PROFILE_INVALID")
	}
	if err := next.Validate(); err != nil {
		return Config{}, Config{}, err
	}
	return active, next, nil
}

type sitPortableReviewTransition struct {
	active           Config
	prior, successor HAContract
	domainKeys       map[string][]byte
}

func sitPortableReviewContracts(bundled, next Config, activeVault, nextVault SecretStore) (sitPortableReviewTransition, error) {
	var rollout sitPortableReviewTransition
	active, derived, err := SITPortableReviewProfiles(bundled)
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
		contractAtSource(active, before, sitPortableReviewPredecessor, keys, auditKeys))
	if err != nil {
		return rollout, err
	}
	return sitPortableReviewTransition{active: active, prior: prior, successor: successor, domainKeys: keys}, nil
}

// NewSITPortableReviewBridge keeps pilot traffic and authorization unchanged.
// The bridge image may remain live across the exact, atomic registry transition.
func NewSITPortableReviewBridge(bundled, next Config, db *gorm.DB, activeVault, nextVault SecretStore, identity IdentityProvider) (*App, error) {
	if db == nil || db.Dialector.Name() != "postgres" {
		return nil, errors.New("WORKSPACE_ROLLOUT_TARGET_MISMATCH")
	}
	rollout, err := sitPortableReviewContracts(bundled, next, activeVault, nextVault)
	if err != nil {
		return nil, err
	}
	return newApp(rollout.active, db, activeVault, identity, &haBridge{
		predecessor: &rollout.prior, successor: rollout.successor, requiredSuccessorSchema: reviewSessionSchema,
	})
}

// StageSITPortableReviewToolkits publishes the two installer catalogues while
// the previous authorization policy still serves traffic. It performs no DDL
// or HA registry write and serializes with activation and other staging pods.
func StageSITPortableReviewToolkits(bundled, next Config, db *gorm.DB, activeVault, nextVault SecretStore, publish func() error) (string, error) {
	if db == nil || db.Dialector.Name() != "postgres" {
		return "WORKSPACE_ROLLOUT_TARGET_MISMATCH", errors.New("unexpected database engine")
	}
	rollout, err := sitPortableReviewContracts(bundled, next, activeVault, nextVault)
	if err != nil {
		return "WORKSPACE_ROLLOUT_CONFIG_INVALID", err
	}
	code, err := runSITWorkspaceActivation(db, func(tx *gorm.DB) (string, error) {
		return stageSITPortableReviewToolkits(tx, rollout, publish)
	})
	if err != nil && code == "PORTABLE_REVIEW_TOOLKITS_STAGED" {
		code = "WORKSPACE_ROLLOUT_TOOLKIT_STAGE_UNCONFIRMED"
	}
	return code, err
}

func stageSITPortableReviewToolkits(tx *gorm.DB, rollout sitPortableReviewTransition, publish func() error) (string, error) {
	var current HAContract
	if err := lock(tx).Take(&current, "id = ?", "core").Error; err != nil || current != rollout.prior {
		return "WORKSPACE_ROLLOUT_CONTRACT_MISMATCH", errors.New("unexpected portable review predecessor")
	}
	installed, err := taskWorkspaceMigrationStatus(tx, &reviewSessionGrant{}, reviewSessionSchema, validateReviewSessionSchema)
	if err != nil || installed {
		return "WORKSPACE_ROLLOUT_SCHEMA_REQUIRES_REVIEW", errors.New("unexpected portable review schema before toolkit staging")
	}
	if publish == nil {
		return "WORKSPACE_ROLLOUT_TOOLKIT_FAILED", errors.New("portable toolkit publisher is required")
	}
	if err := publish(); err != nil {
		return "WORKSPACE_ROLLOUT_TOOLKIT_FAILED", err
	}
	return "PORTABLE_REVIEW_TOOLKITS_STAGED", nil
}

// ActivateSITPortableReview is run by the marker-bound Bee startup after all
// legacy replicas have been replaced by ready bridge replicas.
func ActivateSITPortableReview(bundled, next Config, db *gorm.DB, vault SecretStore, publish func() error) (string, error) {
	if db == nil || db.Dialector.Name() != "postgres" {
		return "WORKSPACE_ROLLOUT_TARGET_MISMATCH", errors.New("unexpected database engine")
	}
	rollout, err := sitPortableReviewContracts(bundled, next, vault, vault)
	if err != nil {
		return "WORKSPACE_ROLLOUT_CONFIG_INVALID", err
	}
	return runSITWorkspaceActivation(db, func(tx *gorm.DB) (string, error) {
		return activateSITPortableReviewTransaction(tx, rollout, next, publish)
	})
}

func activateSITPortableReviewTransaction(tx *gorm.DB, rollout sitPortableReviewTransition, next Config, publish func() error) (string, error) {
	if publish == nil {
		return "WORKSPACE_ROLLOUT_TOOLKIT_FAILED", errors.New("portable toolkit publisher is required")
	}
	confirmToolkits := func(code string) (string, error) {
		if err := publish(); err != nil {
			return "WORKSPACE_ROLLOUT_TOOLKIT_FAILED", err
		}
		return code, nil
	}
	if err := checkHARequiredSchema(tx, rollout.prior.SchemaVersion == FieldDictionarySchemaVersion); err != nil {
		return "WORKSPACE_ROLLOUT_SCHEMA_REQUIRES_REVIEW", err
	}
	var current HAContract
	if err := lock(tx).Take(&current, "id = ?", "core").Error; err != nil {
		return "WORKSPACE_ROLLOUT_CONTRACT_MISMATCH", err
	}
	if current != rollout.prior && current != rollout.successor {
		return "WORKSPACE_ROLLOUT_CONTRACT_MISMATCH", errors.New("unexpected portable review predecessor")
	}
	if err := checkBindingEnrollment(next, tx); err != nil {
		return "WORKSPACE_ROLLOUT_SCHEMA_REQUIRES_REVIEW", err
	}
	if next.UACDomainAccountMapping {
		if err := validateStoredUACDomainAccountKeys(tx, rollout.domainKeys); err != nil {
			return "WORKSPACE_ROLLOUT_CONFIG_INVALID", err
		}
	}
	installed, err := taskWorkspaceMigrationStatus(tx, &reviewSessionGrant{}, reviewSessionSchema, validateReviewSessionSchema)
	if err != nil {
		return "WORKSPACE_ROLLOUT_SCHEMA_REQUIRES_REVIEW", err
	}
	if current == rollout.successor {
		if !installed {
			return "WORKSPACE_ROLLOUT_SCHEMA_REQUIRES_REVIEW", errors.New("portable review schema missing after activation")
		}
		return confirmToolkits("WORKSPACE_ROLLOUT_ALREADY_ACTIVE")
	}
	if installed {
		return "WORKSPACE_ROLLOUT_SCHEMA_REQUIRES_REVIEW", errors.New("portable review schema installed before registry transition")
	}
	if err := installTaskWorkspaceSchema(tx, &reviewSessionGrant{}, reviewSessionSchema, validateReviewSessionSchema); err != nil {
		return "WORKSPACE_ROLLOUT_MIGRATION_FAILED", err
	}
	updated := tx.Model(&HAContract{}).Where("id = ? AND source_version = ? AND config_digest = ?", current.ID, current.SourceVersion, current.ConfigDigest).
		Updates(map[string]any{"source_version": rollout.successor.SourceVersion, "config_digest": rollout.successor.ConfigDigest})
	if updated.Error != nil || updated.RowsAffected != 1 {
		return "WORKSPACE_ROLLOUT_TRANSACTION_FAILED", errors.New("portable review contract update failed")
	}
	if err := audit(tx, Principal{Kind: "service", Subject: "bee-sit-release"}, "deployment.review_session.activate", "", "", "success",
		map[string]any{"prior_source_version": rollout.prior.SourceVersion, "source_version": rollout.successor.SourceVersion, "schema_version": reviewSessionSchema}); err != nil {
		return "WORKSPACE_ROLLOUT_TRANSACTION_FAILED", err
	}
	return confirmToolkits("WORKSPACE_ROLLOUT_ACTIVATED")
}
