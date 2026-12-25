package core

import (
	"errors"
	"maps"
	"reflect"
	"strings"

	"gorm.io/gorm"
)

const (
	sitWorkspaceLegacyVersion = "bee-sit-nas-v1"
	sitWorkspaceActiveVersion = "bee-sit-nas-workspaces-v1"
	sitWorkspaceCluster       = "rsc-1zu-ops-core-sit"
	sitWorkspaceStorage       = "rsc-1zu-ops-core-sit-nas"
	sitWorkspaceNAS           = "/service/data/ops-core/files"
	sitWorkspaceDB            = "rsc-1zu"
	sitWorkspaceDBFingerprint = "4db16ad7d5ebac40a93cdf2d5bd6f3375d89e4baac585a4a6f91576cc33756cb"
)

// SITWorkspaceProfile derives a single permitted successor from the bundled
// Shanghai SIT configuration. The binary source and existing NAS/DB stay fixed.
func SITWorkspaceProfile(base Config) (Config, error) {
	h := base.HA
	if h == nil || h.DeploymentEnvironment != "sit" || h.Replicas != 1 || h.ClusterID != sitWorkspaceCluster ||
		h.ConfigVersion != sitWorkspaceLegacyVersion || h.SharedStorageID != sitWorkspaceStorage ||
		h.ExpectedDatabaseFingerprint != sitWorkspaceDBFingerprint || !fullGitSHA.MatchString(h.SourceVersion) ||
		base.Mode != "production" || base.EnableLocal || base.DatabaseDriver != "postgres" || base.SharedNASRoot != sitWorkspaceNAS ||
		base.StorageRoot != sitWorkspaceNAS || base.SharedWorkload != nil || base.SecretProvider == nil || base.SecretProvider.Type != "bee-env" {
		return Config{}, errors.New("WORKSPACE_ROLLOUT_PROFILE_INVALID")
	}
	fingerprint, err := DatabaseFingerprint(base)
	if err != nil || fingerprint != sitWorkspaceDBFingerprint {
		return Config{}, errors.New("WORKSPACE_ROLLOUT_PROFILE_INVALID")
	}
	if err := base.Validate(); err != nil {
		return Config{}, err
	}
	next := base
	ha := *h
	ha.Replicas, ha.ConfigVersion = 2, sitWorkspaceActiveVersion
	next.HA = &ha
	provider := *base.SecretProvider
	provider.Bindings = maps.Clone(provider.Bindings)
	legacy, ok := reviewProfiles["legacy"]
	if !ok {
		return Config{}, errors.New("WORKSPACE_ROLLOUT_PROFILE_INVALID")
	}
	prefix := "bee-" + strings.ToLower(legacy.Code) + "-"
	for ref, name := range map[string]string{
		prefix + "task-v1":               "OPS_CORE_SHARED_TASK_KEY_V1",
		prefix + "verifier-v1":           string(beeWorkloadVerifierRole),
		prefix + "workspace-verifier-v1": "OPS_CORE_P4_" + legacy.Code + "_WORKSPACE_SECRET_SHA256",
	} {
		if _, exists := provider.Bindings[ref]; exists {
			return Config{}, errors.New("WORKSPACE_ROLLOUT_PROFILE_INVALID")
		}
		provider.Bindings[ref] = name
	}
	next.SecretProvider = &provider
	next.SharedWorkload = &SharedWorkloadConfig{
		ServiceID: "ops-business-shared-sit", SigningKeyRef: prefix + "task-v1",
		VerifierRef: prefix + "verifier-v1", WorkspaceVerifierRef: prefix + "workspace-verifier-v1",
	}
	if err := next.Validate(); err != nil {
		return Config{}, err
	}
	return next, nil
}

func sitWorkspaceContracts(base, next Config, legacyVault, nextVault SecretStore) (HAContract, HAContract, error) {
	derived, err := SITWorkspaceProfile(base)
	if err != nil {
		return HAContract{}, HAContract{}, err
	}
	if !reflect.DeepEqual(next.withDefaults(), derived.withDefaults()) || legacyVault == nil || nextVault == nil ||
		legacyVault.Synthetic() || nextVault.Synthetic() {
		return HAContract{}, HAContract{}, errors.New("WORKSPACE_ROLLOUT_PROFILE_INVALID")
	}
	prior, err := ExpectedHAContract(base, legacyVault)
	if err != nil {
		return HAContract{}, HAContract{}, err
	}
	nextLegacy, err := ExpectedHAContract(base, nextVault)
	if err != nil {
		return HAContract{}, HAContract{}, err
	}
	if nextLegacy != prior {
		return HAContract{}, HAContract{}, errors.New("WORKSPACE_ROLLOUT_PROFILE_INVALID")
	}
	successor, err := ExpectedHAContract(derived, nextVault)
	if err != nil {
		return HAContract{}, HAContract{}, err
	}
	priorIdentity, nextIdentity := prior, successor
	priorIdentity.ConfigDigest, nextIdentity.ConfigDigest = "", ""
	if priorIdentity != nextIdentity || prior.ConfigDigest == successor.ConfigDigest {
		return HAContract{}, HAContract{}, errors.New("WORKSPACE_ROLLOUT_PROFILE_INVALID")
	}
	return prior, successor, nil
}

// NewSITWorkspaceBridge keeps the legacy application profile serving while the
// approved Bee rolling deployment activates its exact same-source successor.
func NewSITWorkspaceBridge(base, next Config, db *gorm.DB, legacyVault, nextVault SecretStore, identity IdentityProvider) (*App, error) {
	if db == nil || db.Dialector.Name() != "postgres" {
		return nil, errors.New("WORKSPACE_ROLLOUT_TARGET_MISMATCH")
	}
	_, successor, err := sitWorkspaceContracts(base, next, legacyVault, nextVault)
	if err != nil {
		return nil, err
	}
	return newApp(base, db, legacyVault, identity, &haBridge{successor: successor})
}

// ActivateSITWorkspace enrolls the same image's approved successor. The
// callback publishes immutable toolkit bytes and must be safe to repeat after a
// failed database commit. It is skipped if this enrollment already succeeded.
func ActivateSITWorkspace(base, next Config, db *gorm.DB, nextVault SecretStore, publish func() error) (string, error) {
	if db == nil || db.Dialector.Name() != "postgres" {
		return "WORKSPACE_ROLLOUT_TARGET_MISMATCH", errors.New("unexpected database engine")
	}
	prior, successor, err := sitWorkspaceContracts(base, next, nextVault, nextVault)
	if err != nil {
		return "WORKSPACE_ROLLOUT_CONFIG_INVALID", err
	}
	keys, err := loadUACDomainAccountKeys(next, nextVault)
	if err != nil {
		return "WORKSPACE_ROLLOUT_CONFIG_INVALID", err
	}
	return runSITWorkspaceActivation(db, func(tx *gorm.DB) (string, error) {
		return activateSITWorkspaceTransaction(tx, prior, successor, next, keys, publish)
	})
}

func runSITWorkspaceActivation(db *gorm.DB, apply func(*gorm.DB) (string, error)) (string, error) {
	code := "WORKSPACE_ROLLOUT_TRANSACTION_FAILED"
	err := coreTransaction(db, func(tx *gorm.DB) error {
		var correctTarget bool
		if err := tx.Raw("SELECT current_database() = ? AND current_schema() = 'public'", sitWorkspaceDB).Scan(&correctTarget).Error; err != nil || !correctTarget {
			code = "WORKSPACE_ROLLOUT_TARGET_MISMATCH"
			return errors.New("unexpected database or schema")
		}
		if err := tx.Exec("SELECT pg_advisory_xact_lock(?)", postgresMigrationLock).Error; err != nil {
			return err
		}
		if err := tx.Exec("SET LOCAL search_path = public").Error; err != nil {
			return err
		}
		var applyErr error
		code, applyErr = apply(tx)
		return applyErr
	})
	if err != nil && (code == "WORKSPACE_ROLLOUT_ACTIVATED" || code == "WORKSPACE_ROLLOUT_ALREADY_ACTIVE") {
		code = "WORKSPACE_ROLLOUT_COMMIT_UNCONFIRMED"
	}
	return code, err
}

func activateSITWorkspaceTransaction(tx *gorm.DB, prior, successor HAContract, next Config, keys map[string][]byte, publish func() error) (string, error) {
	return activateSITWorkspaceTransition(tx, prior, successor, next, keys, publish, true)
}

func activateSITWorkspaceTransition(tx *gorm.DB, prior, successor HAContract, next Config, keys map[string][]byte, publish func() error, installWorkspace bool) (string, error) {
	if err := checkHARequiredSchema(tx, prior.SchemaVersion == FieldDictionarySchemaVersion); err != nil {
		return "WORKSPACE_ROLLOUT_SCHEMA_REQUIRES_REVIEW", err
	}
	var current HAContract
	if err := lock(tx).Take(&current, "id = ?", "core").Error; err != nil {
		return "WORKSPACE_ROLLOUT_CONTRACT_MISMATCH", err
	}
	if current != prior && current != successor {
		return "WORKSPACE_ROLLOUT_CONTRACT_MISMATCH", errors.New("unexpected workspace predecessor")
	}
	if next.UACDomainAccountMapping {
		if err := validateStoredUACDomainAccountKeys(tx, keys); err != nil {
			return "WORKSPACE_ROLLOUT_CONFIG_INVALID", err
		}
	}
	if current == successor {
		if err := checkBindingEnrollment(next, tx); err != nil {
			return "WORKSPACE_ROLLOUT_SCHEMA_REQUIRES_REVIEW", err
		}
		return "WORKSPACE_ROLLOUT_ALREADY_ACTIVE", nil
	}
	if installWorkspace {
		if _, err := taskWorkspaceMigrationStatus(tx, &serviceTaskBinding{}, bindingSchema, validateTaskBindingSchema); err != nil {
			return "WORKSPACE_ROLLOUT_SCHEMA_REQUIRES_REVIEW", err
		}
		if _, err := taskWorkspaceMigrationStatus(tx, &serviceTaskWorkspace{}, workspaceSchema, validateTaskWorkspaceSchema); err != nil {
			return "WORKSPACE_ROLLOUT_SCHEMA_REQUIRES_REVIEW", err
		}
	} else if err := checkBindingEnrollment(next, tx); err != nil {
		return "WORKSPACE_ROLLOUT_SCHEMA_REQUIRES_REVIEW", err
	}
	if publish == nil {
		return "WORKSPACE_ROLLOUT_TOOLKIT_FAILED", errors.New("workspace toolkit publication missing")
	}
	if err := publish(); err != nil {
		return "WORKSPACE_ROLLOUT_TOOLKIT_FAILED", err
	}
	if installWorkspace {
		if err := migrateTaskBindings(tx); err != nil {
			return "WORKSPACE_ROLLOUT_MIGRATION_FAILED", err
		}
		if err := migrateTaskWorkspaces(tx); err != nil {
			return "WORKSPACE_ROLLOUT_MIGRATION_FAILED", err
		}
	}
	updated := tx.Model(&HAContract{}).Where("id = ? AND source_version = ? AND config_digest = ?", current.ID, current.SourceVersion, current.ConfigDigest).
		Updates(map[string]any{"source_version": successor.SourceVersion, "config_digest": successor.ConfigDigest})
	if updated.Error != nil || updated.RowsAffected != 1 {
		return "WORKSPACE_ROLLOUT_TRANSACTION_FAILED", errors.New("workspace contract update failed")
	}
	if err := audit(tx, Principal{Kind: "service", Subject: "bee-sit-release"}, "deployment.workspace.activate", "", "", "success",
		map[string]any{"prior_source_version": prior.SourceVersion, "source_version": successor.SourceVersion, "config_version": next.HA.ConfigVersion}); err != nil {
		return "WORKSPACE_ROLLOUT_TRANSACTION_FAILED", err
	}
	return "WORKSPACE_ROLLOUT_ACTIVATED", nil
}
