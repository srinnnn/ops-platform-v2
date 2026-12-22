package core

import (
	"encoding/json"
	"errors"

	"gorm.io/gorm"
)

// An expired execution binding is never renewed by this read. Only a previously
// closed, still attributable result can be read after its active window ends.
func (a *App) scopedReviewReceipt(tx *gorm.DB, p Principal, brand, app, task string) (any, error) {
	service := a.Config.SharedWorkload.ServiceID
	scope := workspaceScope{service: service, module: "P4", brand: brand, app: app}
	denied := fail("PERMISSION_DENIED", 403)
	if !ritualsTaskID.MatchString(task) {
		return nil, denied
	}
	if err := releasedReviewOwner(tx, scope, p.EmployeeID); err != nil {
		return nil, err
	}
	var binding serviceTaskBinding
	if err := authorizationLookup(tx.Take(&binding, "id = ?", bindingID(service, task)).Error, "PERMISSION_DENIED", 403); err != nil {
		return nil, err
	}
	expected := SharedTaskScope{ModuleID: "P4", BrandID: scope.brand, ApplicationID: scope.app, TaskID: task}
	if binding.ServiceID != service || binding.EmployeeID != p.EmployeeID || binding.SharedTaskScope != expected || binding.Revoked || binding.ExpiresAt == nil || binding.Revision < 1 {
		return nil, denied
	}
	active := binding.ExpiresAt.After(now())
	if binding.ExecutionID == "" {
		if !active {
			return nil, denied
		}
		return nil, fail("RESOURCE_NOT_FOUND", 404)
	}
	var ex Execution
	if err := tx.Take(&ex, "id = ?", binding.ExecutionID).Error; err != nil {
		return nil, err
	}
	if !binding.matchesExecution(ex) {
		return nil, denied
	}
	var row serviceTaskWorkspace
	if err := tx.Select("task_id, employee_id, employee_scope, revision, summary").Take(&row, "task_key = ?", scope.key("task", task)).Error; err != nil {
		return nil, err
	}
	if row.TaskID != task || row.EmployeeID != p.EmployeeID || row.EmployeeScope != scope.key("employee", p.EmployeeID) {
		return nil, denied
	}
	item := projectReviewCollection(row, scope, &binding)
	if item.chromeBape {
		if err := projectBapePickupExpiry(tx, &ex); err != nil {
			return nil, err
		}
	}
	if err := verifyReviewArchive(tx, scope, &item); err != nil {
		return nil, err
	}
	proof, err := a.reconcileRitualsReview(tx, ex, &item)
	if err != nil {
		return nil, err
	}
	receipt := armReceipt(ex)
	if proof != nil {
		receipt["closure_state"], receipt["result_ref"] = ex.ClosureState, proof.ResultID
		receipt["result_sha256"], receipt["output_file_id"], receipt["output_sha256"] = proof.ResultSHA256, proof.OutputFileID, proof.OutputSHA256
	} else if item.chromeBape && ex.ErrorCode == bapeExportRejected && ex.ClosureState == "RECEIVED" {
		reason, err := a.verifiedBapeRejection(tx, ex, scope)
		if err != nil {
			return nil, err
		}
		receipt["closure_state"], receipt["error_code"], receipt["result_ref"] = ex.ClosureState, ex.ErrorCode, nil
		receipt["bape_rejection_reason"] = reason
	} else if !active {
		return nil, denied
	}
	return receipt, nil
}

// Employee and administrator reads require the same result, execution, output
// and stop proof. No live lease or current device session is needed for history.
func (a *App) reconcileRitualsReview(db *gorm.DB, ex Execution, item *reviewCollectionItem) (*reviewClosureProof, error) {
	if ex.State != "EXECUTION_COMPLETED" {
		if ex.State == "OUTCOME_UNKNOWN" || !validID(ex.State) {
			item.State = "UNKNOWN"
		} else {
			item.State = ex.State
		}
		return nil, nil
	}
	item.State = "UNKNOWN"
	if ex.ClosureState != "RECEIVED" || ex.ResultRef != item.TaskID || ex.Kind != "EMPLOYEE_AGENT" {
		return nil, nil
	}
	archive, result := item.FileArchive, item.ritualsCandidate
	if archive == nil || archive.State != "VERIFIED" {
		item.State = "ARCHIVE_PENDING"
		return nil, nil
	}
	if result == nil || len(archive.Inputs.Files) != 1 || len(archive.Output.Files) != 1 || archive.Inputs.Files[0].SHA256 != result.StandardSHA256 {
		return nil, nil
	}
	// One-use review session resources are always issued at generation 1.
	res := Resource{ID: ex.ResourceID, Generation: 1}
	key := digest([]any{"service", a.Config.SharedWorkload.ServiceID, reviewClosureScope, reviewClosureKey(ex, res)})
	var saved IdempotencyRecord
	if err := db.Take(&saved, "key_hash = ?", key).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, nil
		}
		return nil, err
	}
	var proof reviewClosureProof
	output := archive.Output.Files[0]
	if json.Unmarshal([]byte(saved.Response), &proof) != nil || !proof.valid() || saved.RequestHash != digest(proof) ||
		!proof.matches(ex, res) || proof.ResultID != ex.ResultRef || proof.ResultSHA256 != result.ResultSHA256 ||
		proof.OutputFileID != output.FileID || proof.OutputSHA256 != output.SHA256 {
		return nil, nil
	}
	item.ReviewResult, item.Outcome = result, result.Outcome
	item.State = "COMPLETED"
	if !result.Complete {
		item.State = "INCOMPLETE"
	}
	return &proof, nil
}
