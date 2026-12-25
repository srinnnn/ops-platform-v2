package core

import (
	"encoding/json"

	"gorm.io/gorm"
)

const reviewGrantApprovalScope = "core.review-session-grant-approval.v1"
const reviewSourceProtocol = "paired-synthetic-v1"

func requireReviewSourceProtocol(source map[string]any, protocol string) error {
	if source != nil && mapString(source, "mode") == reviewAcceptanceMode && protocol != reviewSourceProtocol {
		return fail("REVIEW_SOURCE_PROTOCOL_REQUIRED", 409)
	}
	return nil
}

func rememberReviewSourceReceipt(tx *gorm.DB, g reviewSessionGrant, source map[string]any) error {
	return rememberReviewSourceRecord(tx, g, source, reviewSourceReceiptScope)
}

func reviewSourceProof(g reviewSessionGrant, source map[string]any) reviewSourceReceipt {
	proof := reviewSourceReceipt{Version: 1, EmployeeID: g.EmployeeID, BrandID: g.BrandID,
		ApplicationID: g.ApplicationID, TaskID: g.TaskID, ExecutionID: g.ExecutionID, ResourceID: g.ResourceID}
	if source != nil {
		proof.Mode, proof.DatasetID, proof.StandardSHA256 = mapString(source, "mode"), mapString(source, "dataset_id"), mapString(source, "standard_sha256")
	}
	return proof
}

func rememberReviewSourceRecord(tx *gorm.DB, g reviewSessionGrant, source map[string]any, scope string) error {
	key := g.ResourceID
	if scope == reviewSourceApprovalScope {
		key = g.ExecutionID
		g.ResourceID = ""
	}
	proof := reviewSourceProof(g, source)
	_, err := idem(tx, reviewSourceReceiptPrincipal, key, scope, proof, func() (any, error) { return proof, nil })
	return err
}

func (a *App) confirmReviewSourceApproval(tx *gorm.DB, g reviewSessionGrant, source map[string]any) error {
	p, found, err := readReviewSourceRecord(tx, reviewSourceApprovalScope, g.ExecutionID)
	if err != nil {
		return err
	}
	if !found && !a.reviewSourceReceiptRequired(g) {
		return nil
	}
	reservation := g
	reservation.ResourceID = ""
	if !found || p != reviewSourceProof(reservation, source) {
		return fail("REVIEW_SESSION_SOURCE_UNCONFIRMED", 409)
	}
	// The execution reservation fixes the source across challenges. Each
	// challenge also needs its own approval before it can issue a credential.
	approval, found, err := readReviewSourceRecord(tx, reviewGrantApprovalScope, g.ResourceID)
	if err != nil {
		return err
	}
	if !found || approval != reviewSourceProof(g, source) {
		return fail("REVIEW_SESSION_SOURCE_UNCONFIRMED", 409)
	}
	return nil
}

func (a *App) reviewSourceReceiptRequired(g reviewSessionGrant) bool {
	return g.ApplicationID == reviewProfiles["primary"].ApplicationID && a.Config.PublicOrigin == reviewAcceptanceOrigin &&
		a.Config.HA != nil && a.Config.HA.DeploymentEnvironment == "sit"
}

func (a *App) frozenReviewSource(tx *gorm.DB, g reviewSessionGrant) (map[string]any, error) {
	p, found, err := readReviewSourceReceipt(tx, g.ResourceID)
	if err != nil {
		return nil, err
	}
	// A legacy credential has no reliable issued-source record. Never guess its
	// source from current configuration or change its historical authority.
	if !found && !a.reviewSourceReceiptRequired(g) {
		return nil, nil
	}
	if !found || !p.matches(g) {
		return nil, fail("REVIEW_SESSION_SOURCE_UNCONFIRMED", 409)
	}
	if p.Mode == "" {
		return nil, nil
	}
	row, ok := a.releasedReviewWorkspace(tx, g.BrandID, g.ApplicationID, g.TaskID, g.EmployeeID)
	var summary map[string]any
	var payload struct {
		Task map[string]any `json:"task"`
	}
	if !ok || json.Unmarshal([]byte(row.Summary), &summary) != nil || json.Unmarshal([]byte(row.Payload), &payload) != nil ||
		mapString(summary, "standard_sha256") != p.StandardSHA256 || mapString(payload.Task, "standard_sha256") != p.StandardSHA256 {
		return nil, fail("REVIEW_ACCEPTANCE_INPUT_MISMATCH", 409)
	}
	return map[string]any{"mode": p.Mode, "dataset_id": p.DatasetID, "task_id": p.TaskID, "execution_id": p.ExecutionID,
		"brand_id": p.BrandID, "application_id": p.ApplicationID, "standard_sha256": p.StandardSHA256}, nil
}
