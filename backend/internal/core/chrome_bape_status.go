package core

import (
	"encoding/json"
	"strings"

	"gorm.io/gorm"
)

// This is a receipt lookup on the original browser, never an offer or a
// renewal. Expiry of the grant alone says nothing about the outcome.
func (a *App) chromeReviewStatus(tx *gorm.DB, p Principal, fields map[string]any) (any, error) {
	task, execution, challenge := mapString(fields, "task_id"), mapString(fields, "execution_id"), mapString(fields, "code_challenge")
	if len(fields) != 4 || !ritualsTaskID.MatchString(task) || !validID(execution) || !validReviewSessionProof(challenge) {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	brand, app := bapeToolkitBrand, bapeToolkitApp
	if fields["chrome_rapido_coupon_status"] == true {
		brand, app = rapidoSITBrand, rapidoSITApplication
	} else if fields["chrome_bape_status"] != true {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	denied := fail("PERMISSION_DENIED", 403)
	conflict := fail("REVIEW_SESSION_APPROVAL_CONFLICT", 409)
	if !p.Scopes["device.chrome"] || !a.registeredPilotScope(brand, app) {
		return nil, denied
	}
	var g reviewSessionGrant
	if err := authorizationLookup(tx.Take(&g, "challenge = ? AND execution_id = ? AND task_id = ? AND employee_id = ? AND brand_id = ? AND application_id = ?", challenge, execution, task, p.EmployeeID, brand, app).Error, "PERMISSION_DENIED", 403); err != nil {
		return nil, err
	}
	if g.CredentialHash == nil || !validSHA256(*g.CredentialHash) || !strings.HasPrefix(g.ResourceID, reviewStartPrefix) {
		return nil, conflict
	}
	in, err := reviewAssignment(tx, g)
	if err != nil {
		return nil, err
	}
	if !in.validChromeScope() || in.BrandID != brand || in.ApplicationID != app {
		return nil, denied
	}
	device, err := readAssignedDevice(tx, g, in)
	if err != nil {
		return nil, err
	}
	if device.ResourceID != p.ResourceID || device.Generation != p.ResourceGeneration {
		return nil, denied
	}

	var ex Execution
	if err := authorizationLookup(tx.Take(&ex, "id = ?", execution).Error, "REVIEW_SESSION_APPROVAL_CONFLICT", 409); err != nil {
		return nil, err
	}
	shop, _ := registeredPilotShop(brand, app)
	if ex.EmployeeID != g.EmployeeID || ex.BrandID != g.BrandID || mapString(ex.Envelope, "application_id") != g.ApplicationID || mapString(ex.Envelope, "task_id") != task ||
		!reviewDispatchEnvelope(ex.Envelope) || mapString(ex.Envelope, "task_type") != "review" || mapString(ex.Envelope, "target_account_ref") != ex.AccountRef ||
		ex.Kind != "EMPLOYEE_AGENT" || ex.SourceApplication != "ops-p4-review" || ex.ResourceID != g.ResourceID || ex.AccountRef != digest([]string{g.BrandID, shop}) ||
		ex.ClosureState != "RECEIVED" || ex.EventRevision < 1 || ex.Fence < 1 || !validID(ex.LeaseID) ||
		ex.LeaseExpiresAt == nil || ex.LeaseExpiresAt.IsZero() || ex.LeaseExpiresAt.After(now()) {
		return nil, conflict
	}
	completed := ex.State == "EXECUTION_COMPLETED" && ex.ErrorCode == "" && ex.ResultRef == task
	failed := in.ChromeBapePrice && ex.State == "FAILED" && bapeFailureCode(ex.ErrorCode) && ex.ResultRef == ""
	if !completed && !failed {
		return nil, conflict
	}
	var res Resource
	if err := authorizationLookup(tx.Take(&res, "id = ?", ex.ResourceID).Error, "REVIEW_SESSION_APPROVAL_CONFLICT", 409); err != nil {
		return nil, err
	}
	if !reviewResourceMatches(res, g) || res.State == "REGISTERED" || !contains(res.Capabilities, "p4-session") || !reviewResourceEligible(res, g.BrandID, g.ApplicationID) {
		return nil, conflict
	}
	var account AccountLock
	if err := authorizationLookup(lock(tx).Take(&account, "account_ref = ?", ex.AccountRef).Error, "REVIEW_SESSION_APPROVAL_CONFLICT", 409); err != nil {
		return nil, err
	}
	if account.ExecutionID != "" || account.Fence < ex.Fence {
		return nil, conflict
	}
	var other int64
	if err := tx.Model(&AccountLock{}).Where("execution_id = ?", execution).Count(&other).Error; err != nil {
		return nil, err
	}
	if other != 0 {
		return nil, conflict
	}
	if err := tx.Model(&reviewSessionGrant{}).Where("execution_id = ? AND challenge <> ?", execution, challenge).Count(&other).Error; err != nil {
		return nil, err
	}
	if other != 0 {
		return nil, conflict
	}

	service := a.Config.SharedWorkload.ServiceID
	var binding serviceTaskBinding
	if err := authorizationLookup(tx.Take(&binding, "id = ?", bindingID(service, task)).Error, "REVIEW_SESSION_APPROVAL_CONFLICT", 409); err != nil {
		return nil, err
	}
	if !binding.matchesExecution(ex) || binding.ExecutionID != execution || binding.ServiceID != service || binding.Report != "" || binding.Revoked || binding.Revision < 1 || binding.ExpiresAt == nil {
		return nil, conflict
	}
	if ex.RecoveryRef != "" {
		if !failed || ex.ErrorCode != "BAPE_NO_EXPORT" || res.State != "OFFLINE" || account.Fence != ex.Fence ||
			!a.verifyExpiredBapeRelease(tx, ex, res, binding) {
			return nil, conflict
		}
		return chromeReleaseStatus(g, device, ex), nil
	}
	var row IdempotencyRecord
	if err := authorizationLookup(tx.Take(&row, "key_hash = ?", a.registeredClosureKey(ex, res)).Error, "REVIEW_SESSION_APPROVAL_CONFLICT", 409); err != nil {
		return nil, err
	}
	var proof reviewClosureProof
	if json.Unmarshal([]byte(row.Response), &proof) != nil || !proof.valid() || row.RequestHash != digest(proof) || !proof.matches(ex, res) || proof.ResultID != ex.ResultRef || proof.Failure != ex.ErrorCode {
		return nil, conflict
	}
	// Revalidate the live enrollment, workspace stop and exact device binding.
	if err := a.verifyChromeStop(tx, ex, proof); err != nil {
		return nil, err
	}
	if completed {
		claim := sharedCredential{Scope: binding.SharedTaskScope, ServiceID: service, EmployeeID: g.EmployeeID}
		if err := a.verifyReviewResultArchive(tx, claim, proof); err != nil {
			return nil, err
		}
		receipt, err := a.scopedReviewReceipt(tx, Principal{Kind: "employee", EmployeeID: g.EmployeeID}, g.BrandID, g.ApplicationID, task)
		if err != nil {
			return nil, err
		}
		view, ok := receipt.(map[string]any)
		if !ok || view["closure_state"] != "RECEIVED" || view["result_ref"] != task || view["execution_id"] != execution || view["result_sha256"] != proof.ResultSHA256 || view["output_file_id"] != proof.OutputFileID || view["output_sha256"] != proof.OutputSHA256 {
			return nil, conflict
		}
	}
	if err := checkChromeTerminalEvent(tx, ex, app); err != nil {
		return nil, err
	}
	if account.Fence > ex.Fence {
		if err := a.checkLaterChromeReleases(tx, ex, app, account.Fence); err != nil {
			return nil, err
		}
	}
	return chromeReleaseStatus(g, device, ex), nil
}

func chromeReleaseStatus(g reviewSessionGrant, device employeeDeviceBinding, ex Execution) any {
	return reviewStartResponse(map[string]any{
		chromeCapability(g.BrandID, g.ApplicationID): true, "brand_id": g.BrandID, "application_id": g.ApplicationID, "task_id": g.TaskID, "execution_id": ex.ID,
		"binding_id": device.ID, "resource_generation": device.Generation, "closure_state": "RECEIVED", "lease_current": false,
		"status": ex.State, "error_code": nullable(ex.ErrorCode),
	})
}

// Require the exact terminal event and its original release receipt. A
// manually changed execution or a service stop proof on its own is not enough.
func checkBapeTerminalEvent(tx *gorm.DB, ex Execution) error {
	return checkChromeTerminalEvent(tx, ex, bapeToolkitApp)
}

func checkChromeTerminalEvent(tx *gorm.DB, ex Execution, app string) error {
	var events []ResourceEvent
	if err := tx.Where("sender = ? AND execution_id = ?", digest([]any{ex.ResourceID, int64(1)}), ex.ID).Find(&events).Error; err != nil {
		return err
	}
	found := false
	conflict := fail("REVIEW_SESSION_APPROVAL_CONFLICT", 409)
	for _, event := range events {
		report := event.Report
		revision := mapInt(report, "event_revision")
		if revision < ex.EventRevision {
			continue
		}
		if found || revision != ex.EventRevision || !chromeReleaseReceipt(ex, event) || event.ContentHash != digest(report) ||
			event.EventID != mapString(report, "event_id") ||
			report["execution_id"] != ex.ID || report["status"] != ex.State || report["task_id"] != mapString(ex.Envelope, "task_id") ||
			report["brand_id"] != ex.BrandID || report["application_id"] != app || report["lease_id"] != ex.LeaseID || mapInt(report, "fencing_token") != ex.Fence ||
			mapString(report, "error_code") != ex.ErrorCode || mapString(report, "result_ref") != ex.ResultRef {
			return conflict
		}
		found = true
	}
	if !found {
		return conflict
	}
	return nil
}

func chromeReleaseReceipt(ex Execution, event ResourceEvent) bool {
	r := event.Receipt
	return event.Sender == digest([]any{ex.ResourceID, int64(1)}) && event.ExecutionID == ex.ID && validID(event.EventID) &&
		r["event_id"] == event.EventID && mapInt(r, "execution_revision") == ex.Revision && r["dispatch_state"] == ex.State &&
		r["closure_state"] == "RECEIVED" && r["lease_current"] == false && r["business_validation_required"] == false
}

// A new claim advances the store's fence permanently. With the store locked
// and idle, account for every later fence using only local execution metadata,
// signed-off service receipts and release acknowledgements. Do not load a
// later employee's workspace, report body, enrollment or business archive.
func (a *App) checkLaterChromeReleases(tx *gorm.DB, original Execution, app string, through int64) error {
	conflict := fail("REVIEW_SESSION_APPROVAL_CONFLICT", 409)
	seen := map[int64]bool{}
	var batch []Execution
	q := tx.Select("id, source_application, brand_id, kind, state, revision, event_revision, resource_id, lease_id, fence, result_ref, error_code, closure_state, recovery_ref").
		Where("account_ref = ? AND fence > ?", original.AccountRef, original.Fence)
	err := q.FindInBatches(&batch, 128, func(_ *gorm.DB, _ int) error {
		keys, senders := make([]string, 0, len(batch)), make([]string, 0, len(batch))
		claims := make(map[string]Execution, len(batch))
		pending := make(map[string]Execution, len(batch))
		for _, ex := range batch {
			if ex.Fence > through || seen[ex.Fence] || ex.BrandID != original.BrandID || ex.SourceApplication != "ops-p4-review" || ex.Kind != "EMPLOYEE_AGENT" ||
				ex.RecoveryRef != "" || ex.ClosureState != "RECEIVED" || !validID(ex.LeaseID) || !validID(ex.ResourceID) || ex.EventRevision < 1 ||
				!(ex.State == "EXECUTION_COMPLETED" && ex.ErrorCode == "" && validID(ex.ResultRef) || app == bapeToolkitApp && ex.State == "FAILED" && bapeFailureCode(ex.ErrorCode) && ex.ResultRef == "") {
				return conflict
			}
			seen[ex.Fence] = true
			key := a.registeredClosureKey(ex, Resource{ID: ex.ResourceID, Generation: 1})
			keys = append(keys, key)
			senders = append(senders, digest([]any{ex.ResourceID, int64(1)}))
			claims[key], pending[ex.ID] = ex, ex
		}
		var records []IdempotencyRecord
		if err := tx.Select("key_hash, request_hash, response").Where("key_hash IN ?", keys).Find(&records).Error; err != nil {
			return err
		}
		for _, record := range records {
			ex, ok := claims[record.KeyHash]
			var proof reviewClosureProof
			if !ok || json.Unmarshal([]byte(record.Response), &proof) != nil || !proof.valid() || record.RequestHash != digest(proof) ||
				proof.BrandID != ex.BrandID || proof.ApplicationID != app || proof.ExecutionID != ex.ID || proof.ResourceID != ex.ResourceID ||
				proof.Generation != 1 || proof.LeaseID != ex.LeaseID || proof.Fence != ex.Fence || proof.ResultID != ex.ResultRef || proof.Failure != ex.ErrorCode {
				return conflict
			}
			delete(claims, record.KeyHash)
		}
		if len(claims) != 0 {
			return conflict
		}
		var events []ResourceEvent
		if err := tx.Select("sender, execution_id, event_id, receipt").Where("sender IN ?", senders).Find(&events).Error; err != nil {
			return err
		}
		for _, event := range events {
			if event.Receipt["closure_state"] != "RECEIVED" {
				continue
			}
			ex, ok := pending[event.ExecutionID]
			if !ok || !chromeReleaseReceipt(ex, event) {
				return conflict
			}
			delete(pending, event.ExecutionID)
		}
		if len(pending) != 0 {
			return conflict
		}
		return nil
	}).Error
	if err != nil {
		return err
	}
	if int64(len(seen)) != through-original.Fence {
		return conflict
	}
	return nil
}
