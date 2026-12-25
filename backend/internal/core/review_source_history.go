package core

import (
	"encoding/json"
	"errors"

	"gorm.io/gorm"
)

const reviewSourceReceiptScope = "core.review-session-source.v1"
const reviewSourceApprovalScope = "core.review-session-source-approval.v1"

// This principal cannot be supplied by an authenticated external caller.
var reviewSourceReceiptPrincipal = Principal{Kind: "core-internal", Subject: "review-session-source"}

type reviewSourceReceipt struct {
	Version        int    `json:"version"`
	EmployeeID     string `json:"employee_id"`
	BrandID        string `json:"brand_id"`
	ApplicationID  string `json:"application_id"`
	TaskID         string `json:"task_id"`
	ExecutionID    string `json:"execution_id"`
	ResourceID     string `json:"resource_id"`
	Mode           string `json:"mode"`
	DatasetID      string `json:"dataset_id"`
	StandardSHA256 string `json:"standard_sha256"`
}

func reviewSourceKey(resource string) string {
	return reviewSourceKeyFor(reviewSourceReceiptScope, resource)
}

func reviewSourceKeyFor(scope, resource string) string {
	p := reviewSourceReceiptPrincipal
	return digest([]any{p.Kind, p.Subject, scope, resource})
}

func readReviewSourceReceipt(db *gorm.DB, resource string) (reviewSourceReceipt, bool, error) {
	return readReviewSourceRecord(db, reviewSourceReceiptScope, resource)
}

func readReviewSourceRecord(db *gorm.DB, scope, resource string) (reviewSourceReceipt, bool, error) {
	var proof reviewSourceReceipt
	var record IdempotencyRecord
	err := db.Take(&record, "key_hash = ?", reviewSourceKeyFor(scope, resource)).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return proof, false, nil
	}
	if err != nil {
		return proof, false, err
	}
	if json.Unmarshal([]byte(record.Response), &proof) != nil || record.RequestHash != digest(proof) ||
		proof.Version != 1 || (scope == reviewSourceReceiptScope && proof.ResourceID != resource) ||
		(scope == reviewSourceApprovalScope && proof.ResourceID != "") || !validID(proof.EmployeeID) ||
		!validID(proof.BrandID) || !validID(proof.ApplicationID) || !validID(proof.TaskID) || !validID(proof.ExecutionID) ||
		(proof.Mode == "" && (proof.DatasetID != "" || proof.StandardSHA256 != "")) ||
		(proof.Mode != "" && (proof.Mode != reviewAcceptanceMode || proof.DatasetID != reviewAcceptanceDataset ||
			proof.ApplicationID != reviewProfiles["primary"].ApplicationID || !validSHA256(proof.StandardSHA256))) {
		return proof, false, fail("REVIEW_SESSION_SOURCE_UNCONFIRMED", 409)
	}
	return proof, true, nil
}

func (p reviewSourceReceipt) matches(g reviewSessionGrant) bool {
	return p.EmployeeID == g.EmployeeID && p.BrandID == g.BrandID && p.ApplicationID == g.ApplicationID &&
		p.TaskID == g.TaskID && p.ExecutionID == g.ExecutionID && p.ResourceID == g.ResourceID
}

// Historical classification ignores the current acceptance configuration and
// its deadline. It never changes task access or invents proof for old records.
func projectReviewSourceMode(db *gorm.DB, result map[string]any, binding serviceTaskBinding, row serviceTaskWorkspace, scope workspaceScope) error {
	// The caller just resolved this source from the trusted execution/resource
	// path. Reuse that result rather than issuing the same two queries again.
	source, ok := result["execution_source"].(map[string]any)
	if !ok || source["source_state"] != "AVAILABLE" || !validID(mapString(source, "resource_id")) {
		return nil
	}
	resource := mapString(source, "resource_id")
	p, found, err := readReviewSourceReceipt(db, resource)
	if err != nil {
		return err
	}
	if !found {
		return nil
	}
	g := reviewSessionGrant{EmployeeID: row.EmployeeID, BrandID: scope.brand, ApplicationID: scope.app,
		TaskID: row.TaskID, ExecutionID: binding.ExecutionID, ResourceID: resource}
	if !p.matches(g) {
		return fail("REVIEW_SESSION_SOURCE_UNCONFIRMED", 409)
	}
	if p.Mode != reviewAcceptanceMode {
		return nil
	}
	if p.StandardSHA256 != mapString(result, "standard_sha256") {
		return fail("REVIEW_SESSION_SOURCE_UNCONFIRMED", 409)
	}
	result["collection_source_mode"] = p.Mode
	return nil
}
