package core

import (
	"errors"
	"gorm.io/gorm"
)

const ANFReviewBridge = "anf-review-bridge"
const ANFReviewActive = "anf-review-active"

type anfReviewRollout struct {
	base, enabled    Config
	previous, target HAContract
}

func anfReviewProfiles(r fiveSourceRollout, vault SecretStore) (anfReviewRollout, error) {
	cfg := r.expanded
	cfg.PortableReviewSessions = true
	cfg.PortableReviewClosureScopes = []ReviewPilotScope{{BrandID: anfToolkitBrand, ApplicationID: anfHcoToolkitApp}}
	target, err := ExpectedHAContract(cfg, vault)
	return anfReviewRollout{r.expanded, cfg, r.previous[0], target}, err
}
func (r anfReviewRollout) state(tx *gorm.DB, write bool) (bool, error) {
	row, err := readFiveRegistration(tx, write)
	if err != nil {
		return false, err
	}
	if row != r.previous && row != r.target {
		return false, errFiveRegistrationMismatch
	}
	if err := checkHARequiredSchema(tx, row.SchemaVersion == FieldDictionarySchemaVersion); err != nil {
		return false, err
	}
	if err := checkBindingEnrollment(r.base, tx); err != nil {
		return false, err
	}
	installed, err := taskWorkspaceMigrationStatus(tx, &reviewSessionGrant{}, reviewSessionSchema, validateReviewSessionSchema)
	if err != nil || installed != (row == r.target) {
		return false, errors.New("ANF_REVIEW_SCHEMA_MISMATCH")
	}
	return installed, nil
}
func (r anfReviewRollout) activate(tx *gorm.DB) (string, error) {
	active, err := r.state(tx, true)
	if err != nil {
		return "ANF_REVIEW_REGISTRATION_MISMATCH", err
	}
	if active {
		return "ANF_REVIEW_ALREADY_REGISTERED", nil
	}
	if err := installTaskWorkspaceSchema(tx, &reviewSessionGrant{}, reviewSessionSchema, validateReviewSessionSchema); err != nil {
		return "ANF_REVIEW_SCHEMA_INSTALL_FAILED", err
	}
	q := tx.Model(&HAContract{}).Where("id = ? AND source_version = ? AND config_digest = ?", r.previous.ID, r.previous.SourceVersion, r.previous.ConfigDigest).Updates(map[string]any{"source_version": r.target.SourceVersion, "config_digest": r.target.ConfigDigest})
	if q.Error != nil || q.RowsAffected != 1 {
		return "ANF_REVIEW_REGISTRATION_FAILED", errors.New("registration update failed")
	}
	if err := audit(tx, Principal{Kind: "service", Subject: "bee-sit-release"}, "deployment.anf_review.activate", anfToolkitBrand, "", "success", map[string]any{"application": anfHcoToolkitApp, "schema": reviewSessionSchema, "source": r.target.SourceVersion}); err != nil {
		return "ANF_REVIEW_AUDIT_FAILED", err
	}
	return "ANF_REVIEW_REGISTERED", nil
}
func (r anfReviewRollout) start(db *gorm.DB, vault SecretStore, identity IdentityProvider, enable bool) (*App, error) {
	registered, err := r.state(db, false)
	if err != nil {
		return nil, err
	}
	cfg := r.base
	bridge := haBridge{predecessor: &r.previous, successor: r.target, requiredSuccessorSchema: reviewSessionSchema}
	if enable {
		if !registered {
			return nil, errors.New("ANF_REVIEW_ENROLLMENT_REQUIRED")
		}
		cfg = r.enabled
		bridge.predecessor = &r.target
	}
	a, err := newApp(cfg, db, vault, identity, &bridge)
	if err != nil {
		return nil, err
	}
	a.anfOnlyActivity = true
	a.rapidoRecovery = &rapidoRecoveryGate{active: r.target, compatible: r.previous}
	a.anfToolkits = &anfToolkitRelease{predecessors: [3]HAContract{r.previous, r.target}, directory: ANFEmployeeToolkitDirectory}
	return a, nil
}
