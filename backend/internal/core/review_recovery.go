package core

import (
	"encoding/json"
	"net/http"
	"reflect"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

const (
	recoveryBusy        = "REVIEW_RECOVERY_BUSY"
	recoveryScope       = "REVIEW_RECOVERY_SCOPE_CONFLICT"
	recoveryState       = "REVIEW_RECOVERY_STATE_CONFLICT"
	recoveryUnavailable = "REVIEW_RECOVERY_VERIFIER_REQUIRED"
	recoveryIncomplete  = "REVIEW_INCOMPLETE"
)

type reviewRecoveryInput struct {
	Action     string `json:"action,omitempty"`
	ObservedAt string `json:"observed_at,omitempty"`
	Signature  string `json:"stop_signature,omitempty"`
	Revision   int64  `json:"expected_revision"`
	Key        string `json:"idempotency_key"`
	Stop       string `json:"stop_evidence_ref"`
	Cleanup    string `json:"cleanup_evidence_ref"`
}

func (a *App) registerReviewRecovery() {
	a.managementReadAuth("GET /api/core/v1/admin/review-recovery/{execution_id}", a.getReviewRecovery)
	a.Auth("POST /api/core/v1/admin/review-recovery/{execution_id}", a.postReviewRecovery)
}

func (a *App) recoveryTarget(db *gorm.DB, r *http.Request, p Principal) (Execution, error) {
	var ex Execution
	authDB := db
	if r.Method == http.MethodPost {
		authDB = lock(db)
	}
	if err := requireAdmin(authDB, p); err != nil {
		return ex, err
	}
	ha := a.Config.HA
	id := r.PathValue("execution_id")
	if ha == nil || ha.DeploymentEnvironment != "sit" || ha.ClusterID != sitWorkspaceCluster || !validID(id) {
		return ex, fail("RESOURCE_NOT_FOUND", 404)
	}
	if err := authorizationLookup(db.Take(&ex, "id = ?", id).Error, "RESOURCE_NOT_FOUND", 404); err != nil {
		return ex, err
	}
	app := mapString(ex.Envelope, "application_id")
	if !primaryActivityScope(ex.BrandID, app) || !a.releasedReviewScope(ex.BrandID, app) || !a.portableReviewScope(ex.BrandID, app) || !a.reviewScopeEnabled(ex.BrandID, app) ||
		ex.Kind != "EMPLOYEE_AGENT" || ex.SourceApplication != "ops-p4-review" || mapString(ex.Envelope, "task_type") != "review" || !reviewDispatchEnvelope(ex.Envelope) ||
		mapString(ex.Envelope, "brand_id") != ex.BrandID || mapString(ex.Envelope, "source_application") != ex.SourceApplication ||
		!validID(ex.EmployeeID) || !validID(mapString(ex.Envelope, "task_id")) || ex.AccountRef != mapString(ex.Envelope, "target_account_ref") || ex.AccountRef != digest([]string{ex.BrandID, releasedReviewShop(ex.BrandID)}) {
		return ex, fail("RESOURCE_NOT_FOUND", 404)
	}
	return ex, nil
}

func (a *App) getReviewRecovery(db *gorm.DB, r *http.Request, p Principal) (any, error) {
	ex, err := a.recoveryTarget(db, r, p)
	if err != nil {
		return nil, err
	}
	var res Resource
	blocker, err := a.recoveryChecks(db, &ex, &res, nil)
	if err != nil {
		return nil, err
	}
	if r.URL.Query().Get("witness") == "stop" {
		return a.stopChallenge(db, p, ex, res, blocker)
	}
	return reviewCollectionResponse(map[string]any{"execution_id": ex.ID, "brand_id": ex.BrandID, "task_id": mapString(ex.Envelope, "task_id"), "revision": ex.Revision, "state": ex.State, "eligible": blocker == "", "blocker": blocker, "closure_state": ex.ClosureState, "released": (ex.State == "FAILED" || ex.State == "CANCELLED") && ex.ClosureState == "RECEIVED" && ex.ErrorCode == recoveryIncomplete && validSHA256(ex.RecoveryRef)}), nil
}

func (a *App) postReviewRecovery(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	ex, err := a.recoveryTarget(tx, r, p)
	if err != nil {
		return nil, err
	}
	var in reviewRecoveryInput
	r.Body = http.MaxBytesReader(nil, r.Body, 4096)
	if err := decode(r, &in); err != nil {
		return nil, err
	}
	if in.Action != "" {
		return a.incidentRecovery(tx, p, ex, in)
	}
	if in.Revision < 1 || !validID(in.Stop) || !validID(in.Cleanup) || in.Stop == in.Cleanup {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	return idem(tx, p, in.Key, "review.recovery:"+ex.ID, in, func() (any, error) {
		var res Resource
		var cutoff time.Time
		blocker, err := a.recoveryChecks(tx, &ex, &res, &cutoff)
		if err != nil {
			return nil, err
		}
		if err := revision(ex.Revision, in.Revision); err != nil {
			return nil, err
		}
		if blocker == recoveryUnavailable {
			return nil, fail(blocker, 503)
		}
		if blocker != "" {
			return nil, fail(blocker, 409)
		}
		// Only a trusted verifier may attest the old process and its outstanding writes.
		refs := map[string]any{"not_before": cutoff, "stop_evidence_ref": in.Stop, "cleanup_evidence_ref": in.Cleanup, "resource_generation": res.Generation, "fencing_token": ex.Fence, "lease_id": ex.LeaseID}
		proof := digest([]any{reviewClosureKey(ex, res), refs})
		snapshot := ex
		if !a.ReviewRecoveryVerifier.Verify(&snapshot, refs) {
			return nil, fail("REVIEW_RECOVERY_EVIDENCE_INVALID", 422)
		}
		return finishReviewRecovery(tx, p, ex, res, proof)
	})
}

func finishReviewRecovery(tx *gorm.DB, p Principal, ex Execution, res Resource, proof string) (any, error) {
	q := tx.Model(&AccountLock{}).Where("account_ref = ? AND execution_id = ? AND fence = ?", ex.AccountRef, ex.ID, ex.Fence).Update("execution_id", "")
	if q.Error != nil {
		return nil, q.Error
	}
	if q.RowsAffected != 1 {
		return nil, fail(recoveryScope, 409)
	}
	if ex.State == "CANCEL_REQUESTED" {
		ex.State = "CANCELLED"
	} else {
		ex.State = "FAILED"
	}
	ex.ErrorCode, ex.ClosureState, ex.RecoveryRef = recoveryIncomplete, "RECEIVED", proof
	ex.Revision++
	if err := saveRevision(tx, &ex); err != nil {
		return nil, err
	}
	// A stopped worker must not be advertised as ready for another assignment.
	res.State = "OFFLINE"
	res.Revision++
	if err := saveRevision(tx, &res); err != nil {
		return nil, err
	}
	q = tx.Model(&TaskNotification{}).Where(clause.Like{Column: clause.Column{Name: "trigger"}, Value: "RESULT:%"}).Where("execution_id = ? AND status IN ?", ex.ID, []string{"PENDING", "AWAITING"}).Updates(map[string]any{"status": "SUPPRESSED", "enabled": false, "updated_at": now(), "revision": gorm.Expr("revision + 1")})
	if q.Error != nil {
		return nil, q.Error
	}
	if err := audit(tx, p, "automation.review_recovery.release", ex.BrandID, reviewProfiles["primary"].ApplicationID, "success", map[string]any{"execution_id": ex.ID, "proof_sha256": proof, "suppressed": q.RowsAffected, "revision": ex.Revision}); err != nil {
		return nil, err
	}
	return map[string]any{"execution_id": ex.ID, "revision": ex.Revision, "state": ex.State, "closure_state": ex.ClosureState, "released": true}, nil
}

// The GET is advisory. POST repeats every check under the same transaction
// as the compare-and-set on the exact account fence.
func (a *App) recoveryChecks(tx *gorm.DB, ex *Execution, res *Resource, cutoff *time.Time) (string, error) {
	blocker, err := a.recoveryFacts(tx, ex, res, cutoff)
	if err != nil || blocker != "" {
		return blocker, err
	}
	if a.ReviewRecoveryVerifier == nil || a.ReviewRecoveryVerifier.Synthetic() && a.Config.Mode != "test" {
		return recoveryUnavailable, nil
	}
	return "", nil
}

func (a *App) recoveryFacts(tx *gorm.DB, ex *Execution, res *Resource, cutoff *time.Time) (string, error) {
	write := cutoff != nil
	db := func() *gorm.DB {
		if write {
			return lock(tx)
		}
		return tx
	}
	if !contains([]string{"RUNNING", "OUTCOME_UNKNOWN", "CLAIMED", "CANCEL_REQUESTED"}, ex.State) || ex.ClosureState != "" || ex.ResultRef != "" || ex.RecoveryRef != "" {
		return recoveryState, nil
	}
	if !validID(ex.ResourceID) || !validID(ex.LeaseID) || ex.Fence < 1 {
		return recoveryScope, nil
	}
	var grants []reviewSessionGrant
	if err := db().Where("execution_id = ? OR resource_id = ?", ex.ID, ex.ResourceID).Limit(2).Find(&grants).Error; err != nil {
		return "", err
	}
	if len(grants) != 1 {
		return recoveryScope, nil
	}
	g := grants[0]
	task := mapString(ex.Envelope, "task_id")
	if g.ExecutionID != ex.ID || g.ResourceID != ex.ResourceID || g.TaskID != task || g.BrandID != ex.BrandID || g.ApplicationID != reviewProfiles["primary"].ApplicationID || g.EmployeeID != ex.EmployeeID || g.CredentialHash == nil || !validSHA256(*g.CredentialHash) {
		return recoveryScope, nil
	}
	source, found, err := readReviewSourceReceipt(db(), g.ResourceID)
	if err != nil {
		return "", err
	}
	if !found || !source.matches(g) {
		return recoveryScope, nil
	}
	if err := db().Where("id = ?", ex.ResourceID).Find(res).Error; err != nil {
		return "", err
	}
	if res.ID != ex.ResourceID || res.Generation != 1 || res.OwnerSubject != ex.EmployeeID || res.EmployeeID != ex.EmployeeID || res.Kind != "EMPLOYEE_AGENT" || !reviewResourceEligible(*res, ex.BrandID, g.ApplicationID) {
		return recoveryScope, nil
	}
	if write {
		var current Execution
		if err := db().Where("id = ?", ex.ID).Find(&current).Error; err != nil {
			return "", err
		}
		if !reflect.DeepEqual(current, *ex) {
			return recoveryState, nil
		}
	}
	at := now()
	if !contains([]string{"BUSY", "QUARANTINED", "OFFLINE"}, res.State) || res.LastHeartbeat == nil || a.Config.HeartbeatSeconds <= 0 || res.LastHeartbeat.After(at.Add(-time.Duration(a.Config.HeartbeatSeconds)*time.Second)) ||
		ex.LeaseExpiresAt == nil || ex.LeaseExpiresAt.IsZero() || ex.LeaseExpiresAt.After(at) || ex.ExpiresAt.IsZero() || ex.ExpiresAt.After(at) || g.ExpiresAt.IsZero() || g.ExpiresAt.After(at) || g.RedeemBy.IsZero() || g.RedeemBy.After(at) {
		return recoveryBusy, nil
	}
	var account AccountLock
	if err := db().Where("account_ref = ?", ex.AccountRef).Find(&account).Error; err != nil {
		return "", err
	}
	if account.ExecutionID != ex.ID || account.Fence != ex.Fence {
		return recoveryScope, nil
	}
	var others []Execution
	if err := db().Where("resource_id = ? AND id <> ? AND (closure_state IS NULL OR closure_state <> ?)", res.ID, ex.ID, "RECEIVED").Limit(1).Find(&others).Error; err != nil {
		return "", err
	}
	if len(others) > 0 {
		return recoveryBusy, nil
	}
	service := a.Config.SharedWorkload.ServiceID
	var binding serviceTaskBinding
	if err := db().Where("id = ?", bindingID(service, task)).Find(&binding).Error; err != nil {
		return "", err
	}
	if binding.ServiceID != service || binding.Report != "" || !binding.matchesExecution(*ex) || binding.ExecutionID != ex.ID {
		return recoveryScope, nil
	}
	if binding.ExpiresAt == nil || binding.ExpiresAt.IsZero() || binding.ExpiresAt.After(at) {
		return recoveryBusy, nil
	}
	if write {
		*cutoff = ex.CreatedAt
		for _, stamp := range []time.Time{*res.LastHeartbeat, *ex.LeaseExpiresAt, ex.ExpiresAt, g.ExpiresAt, g.RedeemBy, *binding.ExpiresAt} {
			if stamp.After(*cutoff) {
				*cutoff = stamp
			}
		}
	}
	scope := workspaceScope{service: service, module: "P4", app: g.ApplicationID, brand: g.BrandID}
	var row serviceTaskWorkspace
	if err := db().Where("task_key = ?", scope.key("task", task)).Find(&row).Error; err != nil {
		return "", err
	}
	if row.EmployeeID != ex.EmployeeID || row.TaskID != task || row.EmployeeScope != scope.key("employee", ex.EmployeeID) || row.OwnerKey != scope.key("request", ex.EmployeeID, row.IdempotencyKey) || !releasedSummaryMatches(row.Summary, scope, task, ex.EmployeeID) || !releasedPayloadMatches(row.Payload, scope, task, ex.EmployeeID) {
		return recoveryScope, nil
	}
	if !recoveryNoResult(row, ex.ID) {
		return recoveryBusy, nil
	}
	var uploads []FileUploadIntent
	if err := db().Limit(1).Find(&uploads).Error; err != nil {
		return "", err
	}
	if len(uploads) > 0 {
		return recoveryBusy, nil
	}
	// Publishing the file and writing the Functions workspace are separate commits.
	// Check the reverse receipt even when the workspace still has no output.
	var fileIDs []string
	if err := db().Model(&FileRecord{}).Where("brand_id = ? AND module_id = ? AND application_id = ? AND task_id = ?", ex.BrandID, "P4", g.ApplicationID, task).Order("id").Pluck("id", &fileIDs).Error; err != nil {
		return "", err
	}
	access := serviceArchiveAccess{principal: Principal{Kind: "service", Subject: service}, receiptScope: reviewResultArchiveScope}
	for _, id := range fileIDs {
		receipt, err := lookupServiceArchive(db(), access, id)
		if err != nil {
			return "", err
		}
		if receipt != nil {
			return recoveryState, nil
		}
	}
	var receipts []IdempotencyRecord
	key := digest([]any{"service", service, reviewClosureScope, reviewClosureKey(*ex, *res)})
	if err := db().Where("key_hash = ?", key).Find(&receipts).Error; err != nil {
		return "", err
	}
	if len(receipts) > 0 {
		return recoveryState, nil
	}
	var notices []TaskNotification
	if err := db().Where("execution_id = ?", ex.ID).Order("id").Find(&notices).Error; err != nil {
		return "", err
	}
	for _, n := range notices {
		if n.EmployeeID != ex.EmployeeID {
			return recoveryScope, nil
		}
		if n.Status == "CLAIMED" {
			return recoveryBusy, nil
		}
	}
	return "", nil
}

func recoveryNoResult(row serviceTaskWorkspace, id string) bool {
	var summary map[string]any
	var payload struct {
		Task    map[string]any `json:"task"`
		Archive map[string]any `json:"archive"`
	}
	if json.Unmarshal([]byte(row.Summary), &summary) != nil || json.Unmarshal([]byte(row.Payload), &payload) != nil {
		return false
	}
	for _, obj := range []map[string]any{summary, payload.Task} {
		if mapString(obj, "execution_id") != id || obj["result"] != nil || obj["result_receipt"] != nil || obj["review_result"] != nil {
			return false
		}
	}
	archive, _ := summary["file_archive"].(map[string]any)
	output, _ := archive["output"].(map[string]any)
	files, ok := output["files"].([]any)
	return mapString(archive, "state") == "PENDING" && mapString(output, "state") == "NOT_STAGED" && ok && len(files) == 0 && payload.Archive != nil && payload.Archive["output"] == nil
}
