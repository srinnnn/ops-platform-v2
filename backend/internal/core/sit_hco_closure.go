package core

import (
	"encoding/json"
	"errors"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

// Release 1039500. Changing this source requires a new, verified predecessor.
const hcoClosurePredecessor = "698cace2d945d6bdd76af0178b405a01c9fb4de8"
const hcoCompatibleRecoverySource = "06817ccabb755bf69a52d25de3d9f68ee79c6d6e"
const HCOClosureBridge = "hco-closure-bridge"
const HCOClosureActive = "hco-closure-active"
const HCOClosureRestore = "hco-closure-restore"
const HCOClosureCompatibleRestore = "hco-closure-restore-compatible"
const hcoClosureApplication = "p4-anf-hco-review"
const hcoClosureShop = "HCO0S01"

var errHCORequiresSessions = errors.New("HCO_REVIEW_REQUIRES_EXISTING_SESSION_SCHEMA")

func HCOClosureStartupCode(err error) string {
	if errors.Is(err, errHCORequiresSessions) {
		return errHCORequiresSessions.Error()
	}
	return "HCO_REVIEW_REGISTRATION_REFUSED"
}

func SITHCOClosureProfiles(base Config) (Config, Config, error) {
	_, current, err := SITFiveWorkspaceProfiles(base)
	if err != nil {
		return Config{}, Config{}, err
	}
	next := current
	next.PortableReviewSessions = true
	next.PortableReviewClosureScopes = []ReviewPilotScope{{BrandID: hcoToolkitBrand, ApplicationID: hcoClosureApplication}}
	return current, next, next.Validate()
}

type hcoRollout struct {
	fiveScopeRollout
	compatible HAContract
	fiveActive [2]HAContract
}

// These fields were absent from the released #45 Config JSON and from its
// permissions. The independently built recovery image includes both.
func hcoRelease45Config(c Config) Config {
	c.AntaImageBrandID = ""
	c.BioreRuleOperators = nil
	return c
}

func hcoClosureRollout(base Config, vault SecretStore) (hcoRollout, Config, error) {
	old, next, err := SITHCOClosureProfiles(base)
	if err != nil {
		return hcoRollout{}, Config{}, err
	}
	release, err := fiveSourceContracts(base, old, vault)
	r := hcoRollout{fiveScopeRollout: release.fiveScopeRollout, compatible: release.compatible[1]}
	if err != nil {
		return r, next, err
	}
	for i, pair := range r.pairs {
		r.fiveActive[i] = pair.after
	}
	after, err := ExpectedHAContract(next, vault)
	if err != nil {
		return r, next, err
	}
	r.pairs[0].after = r.pairs[0].before
	r.pairs[1].after = after
	return r, next, nil
}

type rapidoRecoveryGate struct {
	active     HAContract
	compatible HAContract
	previous   *HAContract
}

// Hold the same registration row as restore until the private file commits.
func (gate *rapidoRecoveryGate) allow(tx *gorm.DB) error {
	var live HAContract
	if err := tx.Clauses(clause.Locking{Strength: "SHARE"}).Take(&live, "id = ?", "core").Error; err != nil {
		return err
	}
	if live != gate.active && live != gate.compatible && (gate.previous == nil || live != *gate.previous) {
		return fail("HCO_REVIEW_COMPATIBLE_IMAGE_REQUIRED", 503)
	}
	return nil
}

type hcoAdmission struct {
	contract  HAContract
	accepting bool
}

// Serialize new approvals with restore. A request can reach an old active pod
// after it has passed the ordinary HTTP readiness check.
func (g hcoAdmission) allow(tx *gorm.DB) error {
	var row HAContract
	if !g.accepting {
		return fail("HCO_REVIEW_DRAINING", 503)
	}
	if err := lock(tx).Take(&row, "id = ?", "core").Error; err != nil {
		return err
	}
	if row != g.contract {
		return fail("HCO_REVIEW_DRAINING", 503)
	}
	return nil
}

func isHCOClosureScope(brand, application string) bool {
	return brand == hcoToolkitBrand && application == hcoClosureApplication
}

func (a *App) hcoGateFor(brand, application string) *hcoAdmission {
	if isHCOClosureScope(brand, application) {
		return a.hcoAdmission
	}
	return nil
}

func (a *App) checkHCOReviewShop(tx *gorm.DB, ex Execution) error {
	if a.hcoGateFor(ex.BrandID, mapString(ex.Envelope, "application_id")) == nil {
		return nil
	}
	task := mapString(ex.Envelope, "task_id")
	scope := workspaceScope{service: a.Config.SharedWorkload.ServiceID, module: "P4", app: hcoClosureApplication, brand: hcoToolkitBrand}
	row, err := findWorkspace(lock(tx).Select("task_id", "employee_id", "summary"), scope, task)
	if err != nil {
		return err
	}
	var p struct {
		Brand       string `json:"brand_id"`
		Application string `json:"application_id"`
		Shop        string `json:"shop_id"`
		Employee    string `json:"employee_id"`
		Task        string `json:"task_id"`
		Execution   string `json:"execution_id"`
	}
	if json.Unmarshal([]byte(row.Summary), &p) != nil || row.EmployeeID != ex.EmployeeID || row.TaskID != task ||
		p.Brand != ex.BrandID || p.Application != scope.app || p.Shop != hcoClosureShop || p.Employee != ex.EmployeeID || p.Task != task || p.Execution != ex.ID {
		return fail("PERMISSION_DENIED", 403)
	}
	return nil
}

func hcoClosureRegistered(r hcoRollout, tx *gorm.DB, write bool) (fiveContractPair, HAContract, error) {
	live, err := readFiveRegistration(tx, write)
	if err != nil {
		return fiveContractPair{}, live, err
	}
	for i, active := range r.fiveActive {
		if live == active {
			r.pairs[i].before = live
		}
	}
	if live == r.compatible {
		r.pairs[1].before = live
	}
	pair, current, err := r.registrationFor(tx, live)
	if err == nil && !pair.portable {
		err = errHCORequiresSessions
	}
	return pair, current, err
}

func hcoClosureTransition(r hcoRollout, tx *gorm.DB, mode string) (string, error) {
	pair, current, err := hcoClosureRegistered(r, tx, true)
	if err != nil {
		return HCOClosureStartupCode(err), err
	}
	target, action, code := pair.after, "deployment.hco_review.activate", "HCO_REVIEW_ACTIVE"
	switch mode {
	case HCOClosureActive:
	case HCOClosureRestore:
		if code, err := checkFiveLegacyRecovery(tx); err != nil {
			return code, err
		}
		target, action, code = r.pairs[1].before, "deployment.hco_review.restore", "HCO_REVIEW_RESTORED"
	case HCOClosureCompatibleRestore:
		target, action, code = r.compatible, "deployment.hco_review.restore", "HCO_REVIEW_RESTORED"
	default:
		return "WORKSPACE_ROLLOUT_REQUEST_INVALID", errors.New("WORKSPACE_ROLLOUT_REQUEST_INVALID")
	}
	if current == target {
		return code, nil
	}
	if mode != HCOClosureActive {
		if current != pair.after {
			return "HCO_REVIEW_RESTORE_REQUIRED", errors.New("HCO_REVIEW_RESTORE_REQUIRED")
		}
		var count int64
		err = tx.Model(&reviewSessionGrant{}).Where("brand_id = ? AND application_id = ?", hcoToolkitBrand, hcoClosureApplication).
			Where(`EXISTS (SELECT 1 FROM account_locks l WHERE l.execution_id = p4_review_session_grants.execution_id)
				OR (EXISTS (SELECT 1 FROM executions e WHERE e.id = p4_review_session_grants.execution_id AND COALESCE(e.closure_state, '') <> 'RECEIVED')
				AND ((credential_hash IS NULL AND redeem_by > ?) OR (credential_hash IS NOT NULL AND expires_at > ?)))`, now(), now()).Count(&count).Error
		if err != nil {
			return "HCO_REVIEW_DRAIN_CHECK_FAILED", err
		}
		if count != 0 {
			return "HCO_REVIEW_DRAIN_REQUIRED", errors.New("HCO_REVIEW_DRAIN_REQUIRED")
		}
	}
	row := tx.Model(&HAContract{}).Where("id = ? AND source_version = ? AND config_digest = ?", current.ID, current.SourceVersion, current.ConfigDigest).
		Updates(map[string]any{"source_version": target.SourceVersion, "config_digest": target.ConfigDigest})
	if row.Error != nil || row.RowsAffected != 1 {
		return "HCO_REVIEW_UPDATE_FAILED", errors.New("HCO_REVIEW_UPDATE_FAILED")
	}
	if err := audit(tx, Principal{Kind: "service", Subject: "bee-sit-release"}, action, hcoToolkitBrand, hcoClosureApplication, "success",
		map[string]any{"prior_source": current.SourceVersion, "source": target.SourceVersion, "prior_config_digest": current.ConfigDigest, "config_digest": target.ConfigDigest}); err != nil {
		return "HCO_REVIEW_UPDATE_FAILED", err
	}
	return code, nil
}

func SwitchSITHCOClosure(base Config, db *gorm.DB, vault SecretStore, mode string) (string, error) {
	if db == nil || db.Dialector.Name() != "postgres" {
		return "WORKSPACE_ROLLOUT_TARGET_MISMATCH", errors.New("PostgreSQL required")
	}
	r, _, err := hcoClosureRollout(base, vault)
	if err != nil {
		return "HCO_REVIEW_CONFIG_INVALID", err
	}
	code, err := runSITWorkspaceActivation(db, func(tx *gorm.DB) (string, error) { return hcoClosureTransition(r, tx, mode) })
	if err != nil && (code == "HCO_REVIEW_ACTIVE" || code == "HCO_REVIEW_RESTORED") {
		code = "HCO_REVIEW_COMMIT_UNCONFIRMED"
	}
	return code, err
}

func NewSITHCOClosureApp(base Config, db *gorm.DB, vault SecretStore, mode string, identity IdentityProvider) (*App, error) {
	if db == nil || db.Dialector.Name() != "postgres" {
		return nil, errors.New("WORKSPACE_ROLLOUT_TARGET_MISMATCH")
	}
	var target bool
	if err := db.Raw("SELECT current_database() = ? AND current_schema() = 'public'", sitWorkspaceDB).Scan(&target).Error; err != nil || !target {
		return nil, errors.New("WORKSPACE_ROLLOUT_TARGET_MISMATCH")
	}
	r, hco, err := hcoClosureRollout(base, vault)
	if err != nil {
		return nil, err
	}
	pair, current, err := hcoClosureRegistered(r, db, false)
	if err != nil {
		return nil, err
	}
	profile := r.expanded
	bridge := haBridge{predecessor: &pair.before, successor: pair.after, requiredSuccessorSchema: reviewSessionSchema}
	switch mode {
	case HCOClosureBridge:
		bridge.compatibleRecovery = &r.compatible
	case HCOClosureActive:
		if current != pair.after {
			return nil, errors.New("HCO_REVIEW_ACTIVATION_REQUIRED")
		}
		bridge.predecessor = &pair.after
	case HCOClosureRestore, HCOClosureCompatibleRestore:
		target := r.pairs[1].before
		if mode == HCOClosureCompatibleRestore {
			target = r.compatible
		}
		if current != target {
			return nil, errors.New("HCO_REVIEW_RESTORE_REQUIRED")
		}
		bridge.successor = pair.before
	default:
		return nil, errors.New("WORKSPACE_ROLLOUT_REQUEST_INVALID")
	}
	if current == pair.after {
		profile = hco
	} else if current == r.pairs[1].before {
		profile = hcoRelease45Config(profile)
	}
	a, err := newApp(profile, db, vault, identity, &bridge)
	if err == nil {
		a.rapidoRecovery = &rapidoRecoveryGate{active: pair.after, compatible: r.compatible}
	}
	if err == nil && current == pair.after {
		a.hcoAdmission = &hcoAdmission{contract: pair.after, accepting: mode == HCOClosureActive}
	}
	return a, err
}
