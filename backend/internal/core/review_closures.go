package core

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"time"

	"gorm.io/gorm"
)

const reviewClosureScope = "automation.portable-review-closure"
const reviewResultArchiveScope = "file.portable-review-result"

func (a *App) portableReviewScope(brand, application string) bool {
	return a.Config.PortableReviewSessions && slices.Contains(a.Config.PortableReviewClosureScopes,
		ReviewPilotScope{BrandID: brand, ApplicationID: application})
}

func (a *App) requirePortableReviewTrust(brand, application string) error {
	if isHCOClosureScope(brand, application) && a.hcoAdmission == nil && !a.releasedReviewScope(brand, application) {
		return fail("REVIEW_CLOSURE_TRUST_UNAVAILABLE", 503)
	}
	if !a.portableReviewScope(brand, application) {
		return fail("REVIEW_CLOSURE_TRUST_UNAVAILABLE", 503)
	}
	if _, _, err := a.sharedTrust(); err != nil {
		return fail("REVIEW_CLOSURE_TRUST_UNAVAILABLE", 503)
	}
	return nil
}

type reviewClosureProof struct {
	BrandID       string `json:"brand_id"`
	ApplicationID string `json:"application_id"`
	ExecutionID   string `json:"execution_id"`
	ResourceID    string `json:"resource_id"`
	Generation    int64  `json:"resource_generation"`
	LeaseID       string `json:"lease_id"`
	Fence         int64  `json:"fencing_token"`
	ResultID      string `json:"result_id"`
	ResultSHA256  string `json:"result_sha256"`
	OutputFileID  string `json:"output_file_id"`
	OutputSHA256  string `json:"output_sha256"`
	ProofSHA256   string `json:"proof_sha256"`
	Failure       string `json:"failure,omitempty"`
}

func (p reviewClosureProof) valid() bool {
	if p.Failure != "" {
		return bapeFailureCode(p.Failure) && bapeScope(p.BrandID, p.ApplicationID) &&
			p.ResultID == "" && p.ResultSHA256 == "" && p.OutputFileID == "" && p.OutputSHA256 == "" &&
			validID(p.ExecutionID) && validID(p.ResourceID) && p.Generation > 0 && validID(p.LeaseID) && p.Fence > 0 && validSHA256(p.ProofSHA256)
	}
	return validID(p.BrandID) && validID(p.ApplicationID) && validID(p.ExecutionID) &&
		validID(p.ResourceID) && p.Generation > 0 && validID(p.LeaseID) && p.Fence > 0 &&
		validID(p.ResultID) && validSHA256(p.ResultSHA256) && validID(p.OutputFileID) &&
		validSHA256(p.OutputSHA256) && validSHA256(p.ProofSHA256)
}

func (p reviewClosureProof) matches(ex Execution, res Resource) bool {
	return p.BrandID == ex.BrandID && p.ApplicationID == mapString(ex.Envelope, "application_id") &&
		p.ExecutionID == ex.ID && p.ResourceID == ex.ResourceID && p.ResourceID == res.ID &&
		p.Generation == res.Generation && p.LeaseID == ex.LeaseID && p.Fence == ex.Fence
}

func reviewClosureKey(ex Execution, res Resource) string {
	return digest([]any{ex.ID, res.ID, res.Generation, ex.LeaseID, ex.Fence})
}

// A reverse receipt ties the FileRecord to the role and service that committed
// its bytes. Generic file records alone do not distinguish originals and results.
func rememberReviewResultArchive(tx *gorm.DB, access serviceArchiveAccess, receipt serviceArchiveReceipt) error {
	if access.receiptScope != serviceArchiveScope || receipt.Role != "result" || !additionalReviewApplication(receipt.Scope.ApplicationID) {
		return nil
	}
	_, err := idem(tx, access.principal, receipt.FileID, reviewResultArchiveScope, receipt.serviceArchiveInput,
		func() (any, error) { return receipt, nil })
	return err
}

func (a *App) verifyReviewResultArchive(tx *gorm.DB, claim sharedCredential, proof reviewClosureProof) error {
	access := a.serviceArchiveAccess(claim)
	access.receiptScope = reviewResultArchiveScope
	receipt, err := lookupServiceArchive(tx, access, proof.OutputFileID)
	if err != nil {
		return err
	}
	if receipt == nil || receipt.Scope != claim.Scope || receipt.Role != "result" ||
		receipt.FileID != proof.OutputFileID || receipt.SHA256 != proof.OutputSHA256 {
		return fail("REVIEW_RESULT_ARCHIVE_MISMATCH", 409)
	}
	var row FileRecord
	if err := authorizationLookup(tx.Take(&row, "id = ? AND brand_id = ? AND module_id = ? AND application_id = ? AND task_id = ? AND created_by = ?",
		receipt.FileID, claim.Scope.BrandID, claim.Scope.ModuleID, claim.Scope.ApplicationID, claim.Scope.TaskID, claim.EmployeeID).Error,
		"REVIEW_RESULT_ARCHIVE_MISMATCH", 409); err != nil {
		return err
	}
	if row.SHA256 != receipt.SHA256 || row.Size != receipt.Size || row.OriginalName != receipt.Filename {
		return fail("REVIEW_RESULT_ARCHIVE_MISMATCH", 409)
	}
	return nil
}

func (a *App) postReviewClosure(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	claim, err := a.readSharedCredential(r)
	if err != nil {
		a.error(w, err)
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 4096)
	var proof reviewClosureProof
	if err := decode(r, &proof); err != nil || !proof.valid() || !validID(r.PathValue("task_id")) || r.URL.RawQuery != "" {
		a.error(w, fail("VALIDATION_ERROR", 422))
		return
	}
	scope := claim.Scope
	if scope.ModuleID != "P4" || scope.TaskID != r.PathValue("task_id") ||
		scope.BrandID != proof.BrandID || scope.ApplicationID != proof.ApplicationID ||
		!additionalReviewApplication(scope.ApplicationID) || !a.reviewScopeEnabled(scope.BrandID, scope.ApplicationID) {
		a.error(w, fail("PERMISSION_DENIED", 403))
		return
	}
	if err := a.requirePortableReviewTrust(scope.BrandID, scope.ApplicationID); err != nil {
		a.error(w, err)
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), uploadDBTimeout)
	defer cancel()
	var result any
	err = coreTransaction(a.DB.WithContext(ctx), func(tx *gorm.DB) error {
		actor := Principal{Kind: "resource", Subject: proof.ResourceID, EmployeeID: claim.EmployeeID,
			ResourceID: proof.ResourceID, ResourceGeneration: proof.Generation}
		archive := bapeScope(scope.BrandID, scope.ApplicationID) && a.bapeArchiveIncident(scope.TaskID, proof.ExecutionID)
		ex, res, err := armResourceExecution(tx, actor, proof.ExecutionID, archive)
		if err != nil {
			return err
		}
		if !proof.matches(ex, res) || ex.EmployeeID != claim.EmployeeID || mapString(ex.Envelope, "task_id") != scope.TaskID ||
			ex.SourceApplication != "ops-p4-review" || ex.Kind != "EMPLOYEE_AGENT" || !contains(res.Capabilities, "p4-session") {
			return fail("PERMISSION_DENIED", 403)
		}
		if archive && res.State == "QUARANTINED" {
			x, err := a.loadBapeArchive(tx, ex.ID)
			if err != nil {
				return err
			}
			if err := a.authorizeSharedTask(tx, claim); err != nil {
				return err
			}
			if err := a.verifyBapeArchiveResult(tx, x, proof); err != nil {
				return err
			}
		} else if err := a.checkPortableClosure(tx, claim, ex, res, proof); err != nil {
			return err
		}
		p := archivePrincipal(claim)
		_, err = idem(tx, p, reviewClosureKey(ex, res), reviewClosureScope, proof, func() (any, error) {
			if err := audit(tx, p, "automation.review_closure.register", scope.BrandID, scope.ApplicationID, "success",
				map[string]any{"task_id": scope.TaskID, "execution_id": ex.ID, "proof_sha256": proof.ProofSHA256}); err != nil {
				return nil, err
			}
			return proof, nil
		})
		if err != nil {
			return err
		}
		result = map[string]any{"task_id": scope.TaskID, "execution_id": ex.ID, "proof_sha256": proof.ProofSHA256}
		return nil
	})
	if err != nil {
		a.error(w, err)
		return
	}
	a.respond(w, result)
}

func (a *App) checkPortableClosure(tx *gorm.DB, claim sharedCredential, ex Execution, res Resource, proof reviewClosureProof) error {
	if err := a.authorizeSharedTask(tx, claim); err != nil {
		return err
	}
	if err := a.authorizePortableReviewClosure(tx, ex, res); err != nil {
		return err
	}
	if !contains([]string{"RUNNING", "UPLOAD_PENDING", "VALIDATING"}, ex.State) {
		return fail("LEASE_CONFLICT", 409)
	}
	account, err := reviewClosureAccount(tx, ex)
	if err != nil {
		return err
	}
	if account.ExecutionID != ex.ID || account.Fence != ex.Fence {
		return fail("LEASE_CONFLICT", 409)
	}
	if proof.Failure != "" {
		if ex.State != "RUNNING" || ex.ResultRef != "" {
			return fail("REVIEW_CLOSURE_RESULT_MISMATCH", 409)
		}
	} else if err := a.verifyReviewResultArchive(tx, claim, proof); err != nil {
		return err
	}
	if err := a.verifyChromeStop(tx, ex, proof); err != nil {
		return err
	}
	if !a.portableReviewAssignmentCurrent(ex, res) {
		return fail("LEASE_CONFLICT", 409)
	}
	return nil
}

func (a *App) portableReviewAssignmentCurrent(ex Execution, res Resource) bool {
	at := now()
	return res.State == "BUSY" && res.LastHeartbeat != nil &&
		res.LastHeartbeat.After(at.Add(-time.Duration(a.Config.HeartbeatSeconds)*time.Second)) &&
		ex.ClosureState == "" && ex.LeaseExpiresAt != nil && ex.LeaseExpiresAt.After(at) && ex.ExpiresAt.After(at)
}

func (a *App) authorizePortableReviewClosure(tx *gorm.DB, ex Execution, res Resource) error {
	if !a.portableReviewAssignmentCurrent(ex, res) {
		return fail("LEASE_CONFLICT", 409)
	}
	if err := armReauthorize(tx, ex); err != nil {
		return err
	}
	if err := a.reviewExecutionAuthorized(tx, ex); err != nil {
		return err
	}
	if err := a.checkHCOReviewShop(tx, ex); err != nil {
		return err
	}
	var grant reviewSessionGrant
	if err := authorizationLookup(tx.Take(&grant, "execution_id = ? AND resource_id = ? AND credential_hash IS NOT NULL",
		ex.ID, res.ID).Error, "PERMISSION_DENIED", 403); err != nil {
		return err
	}
	if grant.EmployeeID != ex.EmployeeID || grant.BrandID != ex.BrandID ||
		grant.ApplicationID != mapString(ex.Envelope, "application_id") || grant.TaskID != mapString(ex.Envelope, "task_id") {
		return fail("PERMISSION_DENIED", 403)
	}
	// Serialize release with a logout mutation of the same browser session.
	return checkReviewSessionLogin(lock(tx).Session(&gorm.Session{}), grant)
}

func reviewClosureAccount(tx *gorm.DB, ex Execution) (AccountLock, error) {
	var account AccountLock
	err := authorizationLookup(lock(tx).Take(&account, "account_ref = ?", ex.AccountRef).Error, "LEASE_CONFLICT", 409)
	return account, err
}

func (a *App) releasePortableReview(tx *gorm.DB, p Principal, ex *Execution, res *Resource, resultID, failure string) (bool, error) {
	if err := a.requirePortableReviewTrust(ex.BrandID, mapString(ex.Envelope, "application_id")); err != nil {
		return false, err
	}
	key := a.registeredClosureKey(*ex, *res)
	var row IdempotencyRecord
	if err := tx.Take(&row, "key_hash = ?", key).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return false, nil
		}
		return false, err
	}
	var proof reviewClosureProof
	if json.Unmarshal([]byte(row.Response), &proof) != nil || !proof.valid() || row.RequestHash != digest(proof) {
		return false, fail("DEPENDENCY_UNAVAILABLE", 503)
	}
	if !proof.matches(*ex, *res) || proof.ResultID != resultID || proof.Failure != failure {
		return false, fail("REVIEW_CLOSURE_RESULT_MISMATCH", 409)
	}
	if err := a.authorizePortableReviewClosure(tx, *ex, *res); err != nil {
		return false, err
	}
	if err := a.verifyChromeStop(tx, *ex, proof); err != nil {
		return false, err
	}
	account, err := reviewClosureAccount(tx, *ex)
	if err != nil {
		return false, err
	}
	if account.ExecutionID != ex.ID || account.Fence != ex.Fence || !a.portableReviewAssignmentCurrent(*ex, *res) {
		return false, fail("LEASE_CONFLICT", 409)
	}
	err = releaseReviewAccount(tx, p, ex, res, account, proof, row.CreatedAt, "READY")
	return err == nil, err
}

func releaseReviewAccount(tx *gorm.DB, p Principal, ex *Execution, res *Resource, account AccountLock, proof reviewClosureProof, at time.Time, state string) error {
	account.ExecutionID = ""
	if err := tx.Save(&account).Error; err != nil {
		return err
	}
	ex.ClosureState = "RECEIVED"
	res.State = state
	res.Revision++
	if err := saveRevision(tx, res); err != nil {
		return err
	}
	if err := recordReviewRelease(tx, *ex, at); err != nil {
		return err
	}
	return audit(tx, p, "automation.review_closure.release", ex.BrandID, proof.ApplicationID, "success",
		map[string]any{"execution_id": ex.ID, "result_id": proof.ResultID, "failure": proof.Failure, "proof_sha256": proof.ProofSHA256})
}
