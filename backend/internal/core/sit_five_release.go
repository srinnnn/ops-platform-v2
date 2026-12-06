package core

import (
	"errors"
	"gorm.io/gorm"
)

const (
	FiveReleaseBridge            = "five-release-bridge"
	FiveReleaseActive            = "five-release-active"
	FiveReleaseRestore           = "five-release-restore"
	FiveReleaseCompatibleRestore = "five-release-restore-compatible"
	FiveReleasePreviousRestore   = "five-release-restore-previous"
	fivePreviousActiveSource     = "36230f2889a82a1cccbd3d5802d978cbc1911441"
)

func IsFiveReleaseMode(mode string) bool {
	switch mode {
	case FiveReleaseBridge, FiveReleaseActive, FiveReleaseRestore, FiveReleaseCompatibleRestore, FiveReleasePreviousRestore, ANFReviewActive, ANFReviewBridge:
		return true
	}
	return false
}

type fiveSourceRollout struct {
	fiveScopeRollout
	compatible [2]HAContract
	previous   [2]HAContract
}

func fiveSourceContracts(base, expanded Config, vault SecretStore) (fiveSourceRollout, error) {
	five, err := fiveScopeContracts(base, expanded, vault)
	r := fiveSourceRollout{fiveScopeRollout: five}
	if err != nil {
		return r, err
	}
	_, portable, err := SITPortableReviewProfiles(base)
	if err != nil {
		return r, err
	}
	portableExpanded, err := withFiveSITScopes(portable)
	if err != nil {
		return r, err
	}
	keys, err := configuredAuditCursorKeys(expanded, vault, r.domainKeys)
	if err != nil {
		return r, err
	}
	for i, c := range []Config{expanded, portableExpanded} {
		contract := r.pairs[i].after
		at := func(cfg Config, source string) (HAContract, error) {
			return withWorkloadConfigDigest(cfg, vault, contractAtSource(cfg, contract, source, r.domainKeys, keys))
		}
		if r.pairs[i].before, err = at(hcoRelease45Config(c), hcoClosurePredecessor); err != nil {
			return r, err
		}
		if r.compatible[i], err = at(c, hcoCompatibleRecoverySource); err != nil {
			return r, err
		}
		if r.previous[i], err = at(c, fivePreviousActiveSource); err != nil {
			return r, err
		}
	}
	return r, nil
}

func checkFiveLegacyRecovery(tx *gorm.DB) (string, error) {
	for _, table := range []any{&bioreRuleVersion{}, &bioreRulePointer{}, &antaImage{}, &antaImageBinding{}} {
		if tx.Migrator().HasTable(table) {
			return "HCO_REVIEW_COMPATIBLE_IMAGE_REQUIRED", errors.New("HCO_REVIEW_COMPATIBLE_IMAGE_REQUIRED")
		}
	}
	var protected bool
	if err := tx.Raw("SELECT EXISTS (SELECT 1 FROM file_records WHERE starts_with(lineage_id, ?))", rapidoTaskFileLineage).Scan(&protected).Error; err != nil {
		return "HCO_REVIEW_RECOVERY_CHECK_FAILED", err
	}
	if protected {
		return "HCO_REVIEW_COMPATIBLE_IMAGE_REQUIRED", errors.New("HCO_REVIEW_COMPATIBLE_IMAGE_REQUIRED")
	}

	return "", nil
}

func (r fiveSourceRollout) registration(tx *gorm.DB, write bool) (fiveContractPair, HAContract, HAContract, error) {
	current, err := readFiveRegistration(tx, write)
	if err != nil {
		return fiveContractPair{}, current, HAContract{}, err
	}
	matcher := r.fiveScopeRollout
	for i, compat := range r.compatible {
		if current == compat {
			matcher.pairs[i].before = compat
		} else if current == r.previous[i] {
			matcher.pairs[i].before = r.previous[i]
		}
	}
	pair, live, err := matcher.registrationFor(tx, current)
	if err != nil {
		return pair, live, HAContract{}, err
	}
	index := 0
	if pair.portable {
		index = 1
	}
	return r.pairs[index], live, r.compatible[index], nil
}

func (r fiveSourceRollout) previousFor(pair fiveContractPair) HAContract {
	if pair.portable {
		return r.previous[1]
	}
	return r.previous[0]
}

func SwitchSITFiveRelease(base, next Config, db *gorm.DB, vault SecretStore, mode string) (string, error) {
	if db == nil || db.Dialector.Name() != "postgres" {
		return "WORKSPACE_ROLLOUT_TARGET_MISMATCH", errors.New("PostgreSQL required")
	}
	r, err := fiveSourceContracts(base, next, vault)
	if err != nil {
		return "WORKSPACE_ROLLOUT_CONFIG_INVALID", err
	}
	if mode == ANFReviewActive {
		rollout, err := anfReviewProfiles(r, vault)
		if err != nil {
			return "ANF_REVIEW_CONFIG_INVALID", err
		}
		return runSITWorkspaceActivation(db, rollout.activate)
	}
	code, err := runSITWorkspaceActivation(db, func(tx *gorm.DB) (string, error) { return r.transition(tx, mode) })
	if err != nil && (code == "FIVE_RELEASE_ACTIVE" || code == "FIVE_RELEASE_RESTORED") {
		code = "WORKSPACE_ROLLOUT_COMMIT_UNCONFIRMED"
	}
	return code, err
}

func (r fiveSourceRollout) transition(tx *gorm.DB, mode string) (string, error) {
	pair, current, compat, err := r.registration(tx, true)
	if err != nil {
		return "WORKSPACE_ROLLOUT_CONTRACT_MISMATCH", err
	}
	target, action, code := pair.after, "deployment.five_release.activate", "FIVE_RELEASE_ACTIVE"
	switch mode {
	case FiveReleaseActive:
	case FiveReleaseRestore, FiveReleaseCompatibleRestore, FiveReleasePreviousRestore:
		target, action, code = compat, "deployment.five_release.restore", "FIVE_RELEASE_RESTORED"
		if mode == FiveReleasePreviousRestore {
			target = r.previousFor(pair)
		}
		if mode == FiveReleaseRestore {
			if code, err := checkFiveLegacyRecovery(tx); err != nil {
				return code, err
			}
			target = pair.before
		}
		if current != target && current != pair.after {
			return "WORKSPACE_ROLLOUT_RESTORE_REQUIRED", errors.New("release not active")
		}
	default:
		return "WORKSPACE_ROLLOUT_REQUEST_INVALID", errors.New("unsupported release mode")
	}
	if current == target {
		return code, nil
	}
	if mode != FiveReleaseActive {
		// Activity dispatch holds a share lock on the same registration until
		// commit. After the update lock above, this read sees every prior dispatch.
		var pending bool
		err := tx.Raw(`SELECT EXISTS (
			SELECT 1 FROM executions
			WHERE source_application = 'ops-p4-review' AND kind = 'EMPLOYEE_AGENT'
			  AND brand_id IN (?, ?) AND envelope::jsonb ->> 'application_id' = ?
			  AND envelope::jsonb ->> 'task_type' = ?
			  AND ((state = 'QUEUED' AND expires_at > ?)
			       OR (resource_id <> '' AND COALESCE(closure_state, '') <> 'RECEIVED'))
		)`, anfToolkitBrand, hcoToolkitBrand, hcoClosureApplication, anfActivityList, now()).Scan(&pending).Error
		if err != nil {
			return "ANF_ACTIVITY_DRAIN_CHECK_FAILED", err
		}
		if pending {
			return "ANF_ACTIVITY_DRAIN_REQUIRED", errors.New("queued or unclosed activity collection remains")
		}
	}
	update := tx.Model(&HAContract{}).Where("id = ? AND source_version = ? AND config_digest = ?", current.ID, current.SourceVersion, current.ConfigDigest).Updates(map[string]any{"source_version": target.SourceVersion, "config_digest": target.ConfigDigest})
	if update.Error != nil || update.RowsAffected != 1 {
		return "WORKSPACE_ROLLOUT_TRANSACTION_FAILED", errors.New("registration update failed")
	}
	err = audit(tx, Principal{Kind: "service", Subject: "bee-sit-release"}, action, "", "", "success", map[string]any{"prior_source": current.SourceVersion, "source": target.SourceVersion, "prior_config_digest": current.ConfigDigest, "config_digest": target.ConfigDigest})
	if err != nil {
		return "WORKSPACE_ROLLOUT_TRANSACTION_FAILED", err
	}
	return code, nil
}

// The deployed #45 image accepts five-scope-active. Keep that setting during a
// rolling image change and serve the same five scopes without writing the registry.
func NewSITFiveActiveOrReleaseBridge(base, next Config, db *gorm.DB, vault SecretStore, identity IdentityProvider) (*App, string, error) {
	return newSITFiveReleaseApp(base, next, db, vault, FiveScopeActive, identity, false)
}

func NewSITFiveReleaseApp(base, next Config, db *gorm.DB, vault SecretStore, mode string, identity IdentityProvider) (*App, error) {
	app, _, err := newSITFiveReleaseApp(base, next, db, vault, mode, identity, false)
	return app, err
}

// Image-only rollout while the previous active registration serves both replicas.
func NewSITFiveReleaseActiveOrBridge(base, next Config, db *gorm.DB, vault SecretStore, identity IdentityProvider) (*App, string, error) {
	return newSITFiveReleaseApp(base, next, db, vault, FiveReleaseActive, identity, true)
}

func newSITFiveReleaseApp(base, next Config, db *gorm.DB, vault SecretStore, mode string, identity IdentityProvider, allowPreviousActive bool) (*App, string, error) {
	var target bool
	if db == nil || db.Dialector.Name() != "postgres" || db.Raw("SELECT current_database() = ? AND current_schema() = 'public'", sitWorkspaceDB).Scan(&target).Error != nil || !target {
		return nil, "", errors.New("WORKSPACE_ROLLOUT_TARGET_MISMATCH")
	}
	r, err := fiveSourceContracts(base, next, vault)
	if err != nil {
		return nil, "", err
	}
	if mode == ANFReviewBridge || mode == ANFReviewActive {
		rollout, err := anfReviewProfiles(r, vault)
		if err != nil {
			return nil, "", err
		}
		app, err := rollout.start(db, vault, identity, mode == ANFReviewActive)
		return app, mode, err
	}
	pair, live, compat, err := r.registration(db, false)
	if err != nil {
		return nil, "", err
	}
	reported := mode
	previous := r.previousFor(pair)
	if allowPreviousActive && mode == FiveReleaseActive && live == previous && live != pair.after {
		mode, reported = FiveReleaseBridge, FiveReleaseBridge
	}
	if mode == FiveScopeActive {
		switch live {
		case pair.after:
			mode = FiveReleaseActive
		case pair.before:
			mode = FiveReleaseBridge
			reported = FiveReleaseBridge
		default:
			return nil, "", errFiveRegistrationMismatch
		}
	}
	bridge := haBridge{predecessor: &pair.before, successor: pair.after, compatibleRecovery: &compat}
	if pair.portable {
		bridge.requiredSuccessorSchema = reviewSessionSchema
	}
	switch mode {
	case FiveReleaseBridge:
		bridge.previousRelease = &previous
	case FiveReleaseActive, FiveReleaseRestore, FiveReleaseCompatibleRestore, FiveReleasePreviousRestore:
		required := pair.after
		if mode == FiveReleaseRestore {
			required = pair.before
		}
		if mode == FiveReleaseCompatibleRestore {
			required = compat
		}
		if mode == FiveReleasePreviousRestore {
			required = previous
		}
		if live != required {
			return nil, "", errors.New("WORKSPACE_ROLLOUT_REGISTRATION_REQUIRED")
		}
		bridge = haBridge{predecessor: &required, successor: required}
	default:
		return nil, "", errors.New("WORKSPACE_ROLLOUT_REQUEST_INVALID")
	}
	cfg := r.expanded
	if live == pair.before {
		cfg = hcoRelease45Config(cfg)
	}
	app, err := newApp(cfg, db, vault, identity, &bridge)
	if err == nil {
		app.rapidoRecovery = &rapidoRecoveryGate{active: pair.after, compatible: compat, previous: &previous}
		app.anfToolkits = &anfToolkitRelease{active: pair.after, predecessors: [3]HAContract{pair.before, compat, previous}, directory: ANFEmployeeToolkitDirectory}
	}
	return app, reported, err
}
