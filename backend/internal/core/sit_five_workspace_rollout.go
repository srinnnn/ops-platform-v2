package core

import (
	"errors"
	"maps"
	"reflect"
	"slices"

	"gorm.io/gorm"
)

const (
	FiveScopeBridge        = "five-scope-bridge"
	FiveScopeActive        = "five-scope-active"
	FiveScopeRestore       = "five-scope-restore"
	columbiaSITApplication = "p4-columbia-review"
	columbiaSITBrand       = "44fb5b8cf9f4700a8ca57bd06605377e"
	rapidoSITApplication   = "p4-rapido-review"
	rapidoSITBrand         = "842552234f8c9496f6c55ba2359ae221"
)

var sitFiveWorkspaceScopes = [...]struct {
	scope TaskWorkspaceScope
	env   string
}{
	{TaskWorkspaceScope{ModuleID: "P1", ApplicationID: anfHcoDailyWorkspaceApp, BrandID: anfToolkitBrand, VerifierRef: "bee-anf-p1-workspace"}, "OPS_CORE_TASK_WORKSPACE_ANF_P1_SECRET_SHA256"},
	{TaskWorkspaceScope{ModuleID: "P1", ApplicationID: anfHcoDailyWorkspaceApp, BrandID: hcoToolkitBrand, VerifierRef: "bee-hco-p1-workspace"}, "OPS_CORE_TASK_WORKSPACE_HCO_P1_SECRET_SHA256"},
	{TaskWorkspaceScope{ModuleID: "P4", ApplicationID: rapidoSITApplication, BrandID: rapidoSITBrand, VerifierRef: "bee-rapido-workspace"}, "OPS_CORE_TASK_WORKSPACE_RAPIDO_SECRET_SHA256"},
	{TaskWorkspaceScope{ModuleID: "P4", ApplicationID: columbiaSITApplication, BrandID: columbiaSITBrand, VerifierRef: "bee-columbia-workspace"}, "OPS_CORE_TASK_WORKSPACE_COLUMBIA_SECRET_SHA256"},
	{TaskWorkspaceScope{ModuleID: "P4", ApplicationID: ritualsPriceAuditApp, BrandID: ritualsPriceAuditBrand, VerifierRef: "bee-rituals-workspace"}, "OPS_CORE_TASK_WORKSPACE_RITUALS_SECRET_SHA256"},
}

func withFiveSITScopes(active Config) (Config, error) {
	next := active
	provider := *active.SecretProvider
	provider.Bindings = maps.Clone(provider.Bindings)
	workload := *active.SharedWorkload
	workload.WorkspaceScopes = slices.Clone(workload.WorkspaceScopes)
	if workload.RapidoCollection != nil {
		return Config{}, errors.New("WORKSPACE_ROLLOUT_PROFILE_INVALID")
	}
	for _, item := range sitFiveWorkspaceScopes {
		if _, exists := provider.Bindings[item.scope.VerifierRef]; exists {
			return Config{}, errors.New("WORKSPACE_ROLLOUT_PROFILE_INVALID")
		}
		provider.Bindings[item.scope.VerifierRef] = item.env
		workload.WorkspaceScopes = append(workload.WorkspaceScopes, item.scope)
		if item.scope.ApplicationID == rapidoSITApplication {
			workload.RapidoCollection = &ReviewPilotScope{BrandID: item.scope.BrandID, ApplicationID: item.scope.ApplicationID}
		}
	}
	next.SecretProvider = &provider
	next.SharedWorkload = &workload
	return next, next.Validate()
}

// The Shanghai portable bridge serves the pilot policy even after the registry
// has enrolled portable sessions. Preserve that runtime behavior on both paths.
func SITFiveWorkspaceProfiles(base Config) (Config, Config, error) {
	pilot, _, err := SITPortableReviewProfiles(base)
	if err != nil {
		return Config{}, Config{}, err
	}
	next, err := withFiveSITScopes(pilot)
	return pilot, next, err
}

var errFiveRegistrationMismatch = errors.New("WORKSPACE_ROLLOUT_CONTRACT_MISMATCH")

type fiveContractPair struct {
	before, after HAContract
	portable      bool
}
type fiveScopeRollout struct {
	pilot, expanded Config
	pairs           [2]fiveContractPair
	domainKeys      map[string][]byte
}

func fiveScopeContracts(base, expanded Config, vault SecretStore) (fiveScopeRollout, error) {
	var rollout fiveScopeRollout
	pilot, portable, err := SITPortableReviewProfiles(base)
	if err != nil {
		return rollout, err
	}
	next, err := withFiveSITScopes(pilot)
	if err != nil || !reflect.DeepEqual(expanded.withDefaults(), next.withDefaults()) {
		return rollout, errors.New("WORKSPACE_ROLLOUT_PROFILE_INVALID")
	}
	prior, err := sitPortableReviewContracts(base, portable, vault, vault)
	if err != nil {
		return rollout, err
	}
	pilotAfter, err := ExpectedHAContract(next, vault)
	if err != nil {
		return rollout, err
	}
	portableNext, err := withFiveSITScopes(portable)
	if err != nil {
		return rollout, err
	}
	portableAfter, err := ExpectedHAContract(portableNext, vault)
	if err != nil {
		return rollout, err
	}
	rollout.pilot, rollout.expanded = pilot, next
	rollout.domainKeys = prior.domainKeys
	rollout.pairs = [2]fiveContractPair{{prior.prior, pilotAfter, false}, {prior.successor, portableAfter, true}}
	return rollout, nil
}

func readFiveRegistration(tx *gorm.DB, write bool) (HAContract, error) {
	var current HAContract
	if write {
		tx = lock(tx)
	}
	err := tx.Take(&current, "id = ?", "core").Error
	return current, err
}
func (r fiveScopeRollout) registered(tx *gorm.DB, write bool) (fiveContractPair, HAContract, error) {
	current, err := readFiveRegistration(tx, write)
	if err != nil {
		return fiveContractPair{}, current, err
	}
	return r.registrationFor(tx, current)
}
func (r fiveScopeRollout) registrationFor(tx *gorm.DB, current HAContract) (fiveContractPair, HAContract, error) {
	for _, pair := range r.pairs {
		if current != pair.before && current != pair.after {
			continue
		}
		if err := checkHARequiredSchema(tx, current.SchemaVersion == FieldDictionarySchemaVersion); err != nil {
			return fiveContractPair{}, current, err
		}
		if r.pilot.UACDomainAccountMapping {
			if err := validateStoredUACDomainAccountKeys(tx, r.domainKeys); err != nil {
				return fiveContractPair{}, current, err
			}
		}
		if err := checkBindingEnrollment(r.expanded, tx); err != nil {
			return fiveContractPair{}, current, err
		}
		installed, err := taskWorkspaceMigrationStatus(tx, &reviewSessionGrant{}, reviewSessionSchema, validateReviewSessionSchema)
		if err != nil || installed != pair.portable {
			return fiveContractPair{}, current, errors.New("WORKSPACE_ROLLOUT_SCHEMA_REQUIRES_REVIEW")
		}
		return pair, current, nil
	}
	return fiveContractPair{}, current, errFiveRegistrationMismatch
}

func (r fiveScopeRollout) transition(tx *gorm.DB, restore bool) (string, error) {
	pair, current, err := r.registered(tx, true)
	if err != nil {
		return "WORKSPACE_ROLLOUT_CONTRACT_MISMATCH", err
	}
	target, action, code := pair.after, "deployment.workspace_scopes.activate", "WORKSPACE_SCOPES_ACTIVE"
	if restore {
		target, action, code = pair.before, "deployment.workspace_scopes.restore", "WORKSPACE_SCOPES_RESTORED"
	}
	if current == target {
		return code, nil
	}
	upd := tx.Model(&HAContract{}).Where("id = ? AND source_version = ? AND config_digest = ?", current.ID, current.SourceVersion, current.ConfigDigest).
		Updates(map[string]any{"source_version": target.SourceVersion, "config_digest": target.ConfigDigest})
	if upd.Error != nil || upd.RowsAffected != 1 {
		return "WORKSPACE_ROLLOUT_TRANSACTION_FAILED", errors.New("workspace scope contract update failed")
	}
	if err := audit(tx, Principal{Kind: "service", Subject: "bee-sit-release"}, action, "", "", "success", map[string]any{
		"scope_count": len(sitFiveWorkspaceScopes), "prior_source_version": current.SourceVersion, "source_version": target.SourceVersion,
		"prior_config_digest": current.ConfigDigest, "config_digest": target.ConfigDigest,
	}); err != nil {
		return "WORKSPACE_ROLLOUT_TRANSACTION_FAILED", err
	}
	return code, nil
}

// BEE calls this only after checking the operator-supplied source, database and deadline marker.
func SwitchSITFiveWorkspaceScopes(base, next Config, db *gorm.DB, vault SecretStore, restore bool) (string, error) {
	if db == nil || db.Dialector.Name() != "postgres" {
		return "WORKSPACE_ROLLOUT_TARGET_MISMATCH", errors.New("PostgreSQL required")
	}
	r, err := fiveScopeContracts(base, next, vault)
	if err != nil {
		return "WORKSPACE_ROLLOUT_CONFIG_INVALID", err
	}
	code, err := runSITWorkspaceActivation(db, func(tx *gorm.DB) (string, error) { return r.transition(tx, restore) })
	if err != nil && (code == "WORKSPACE_SCOPES_ACTIVE" || code == "WORKSPACE_SCOPES_RESTORED") {
		code = "WORKSPACE_ROLLOUT_COMMIT_UNCONFIRMED"
	}
	return code, err
}

func NewSITFiveWorkspaceApp(base, next Config, db *gorm.DB, vault SecretStore, mode string, identity IdentityProvider) (*App, error) {
	if db == nil || db.Dialector.Name() != "postgres" {
		return nil, errors.New("WORKSPACE_ROLLOUT_TARGET_MISMATCH")
	}
	var target bool
	if err := db.Raw("SELECT current_database() = ? AND current_schema() = 'public'", sitWorkspaceDB).Scan(&target).Error; err != nil || !target {
		return nil, errors.New("WORKSPACE_ROLLOUT_TARGET_MISMATCH")
	}
	r, err := fiveScopeContracts(base, next, vault)
	if err != nil {
		return nil, err
	}
	pair, current, err := r.registered(db, false)
	if err != nil {
		return nil, err
	}
	profile := r.pilot
	bridge := haBridge{predecessor: &pair.before, successor: pair.after}
	if pair.portable {
		bridge.requiredSuccessorSchema = reviewSessionSchema
	}
	switch mode {
	case FiveScopeBridge:
	case FiveScopeActive:
		if current != pair.after {
			return nil, errors.New("WORKSPACE_ROLLOUT_ACTIVATION_REQUIRED")
		}
		profile = r.expanded
		bridge.predecessor = &pair.after
	case FiveScopeRestore:
		if current != pair.before {
			return nil, errors.New("WORKSPACE_ROLLOUT_RESTORE_REQUIRED")
		}
		bridge.successor = pair.before
	default:
		return nil, errors.New("WORKSPACE_ROLLOUT_REQUEST_INVALID")
	}
	return newApp(profile, db, vault, identity, &bridge)
}
