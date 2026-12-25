package core

import (
	"encoding/json"
	"net/http"
	"strings"
	"time"

	"gorm.io/gorm"
)

type ReviewPilotScope struct {
	BrandID       string `json:"brand_id"`
	ApplicationID string `json:"application_id"`
}

func additionalReviewApplication(app string) bool {
	if app == "" {
		return false
	}
	return app == reviewProfiles["primary"].ApplicationID || app == reviewProfiles["export"].ApplicationID ||
		app == reviewProfiles["coupon"].ApplicationID || app == reviewProfiles["workbook"].ApplicationID || app == reviewProfiles["document"].ApplicationID
}

func (a *App) reviewScopeEnabled(brand, app string) bool {
	if !validID(brand) || !validID(app) {
		return false
	}
	if app == reviewProfiles["document"].ApplicationID {
		return a.registeredPilotScope(brand, app)
	}
	if a.needsPilotRegistration(brand, app) {
		return a.registeredPilot(brand, app) != nil
	}
	if app == reviewProfiles["legacy"].ApplicationID {
		return true
	}
	if c := a.Config.SharedWorkload; c != nil && c.VerifierRef != "" {
		for _, scope := range c.ReviewPilots {
			if scope.BrandID == brand && scope.ApplicationID == app {
				return true
			}
		}
	}
	return false
}

// Resource enrollment must attest both the review capability and its scope.
func reviewResourceEligible(res Resource, brand, app string) bool {
	capability := "p4-review." + textHash(brand+"\x00"+app)
	if app == reviewProfiles["legacy"].ApplicationID {
		capability = "legacy." + textHash(brand)
	}
	return contains(res.Capabilities, "review") && contains(res.Capabilities, capability) && versionAtLeast(res.RuntimeVersion, "1.0.0")
}

func reviewCapability(brand, app string) string {
	if app == reviewProfiles["legacy"].ApplicationID {
		return "legacy." + textHash(brand)
	}
	return "p4-review." + textHash(brand+"\x00"+app)
}

func (a *App) activeReviewBinding(tx *gorm.DB, scope SharedTaskScope) (serviceTaskBinding, error) {
	return readActiveReviewBinding(lock(tx), a.Config.SharedWorkload.ServiceID, scope)
}

func readActiveReviewBinding(db *gorm.DB, service string, scope SharedTaskScope) (serviceTaskBinding, error) {
	var row serviceTaskBinding
	id := bindingID(service, scope.TaskID)
	if err := authorizationLookup(db.First(&row, "id = ?", id).Error, "PERMISSION_DENIED", 403); err != nil {
		return row, err
	}
	if row.SharedTaskScope != scope || row.Revoked || row.ExpiresAt == nil || !row.ExpiresAt.After(now()) {
		return row, fail("PERMISSION_DENIED", 403)
	}
	return row, nil
}

func (a *App) reviewExecutionAuthorized(tx *gorm.DB, ex Execution) error {
	c := a.Config.SharedWorkload
	app := mapString(ex.Envelope, "application_id")
	if ex.SourceApplication != "ops-p4-review" || (app != reviewProfiles["legacy"].ApplicationID && !additionalReviewApplication(app)) {
		return nil
	}
	if c == nil || c.VerifierRef == "" {
		if additionalReviewApplication(app) {
			return fail("PERMISSION_DENIED", 403)
		}
		return nil
	}
	if !a.reviewScopeEnabled(ex.BrandID, app) || a.needsPilotRegistration(ex.BrandID, app) && !a.registeredExecutionAccount(ex) {
		return fail("PERMISSION_DENIED", 403)
	}
	row, err := a.activeReviewBinding(tx, SharedTaskScope{ModuleID: "P4", BrandID: ex.BrandID, ApplicationID: app, TaskID: mapString(ex.Envelope, "task_id")})
	if err != nil {
		return err
	}
	if row.ExecutionID != ex.ID || !row.matchesExecution(ex) {
		return fail("PERMISSION_DENIED", 403)
	}
	return a.checkRegisteredTask(tx, row.SharedTaskScope, ex.EmployeeID)
}

func (a *App) submitMyReview(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	if p.Kind != "employee" {
		return nil, fail("PERMISSION_DENIED", 403)
	}
	r.Body = http.MaxBytesReader(nil, r.Body, 16384)
	return a.submitExecution(tx, r, p, true)
}

func (a *App) myReviewResources(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	brand, app := r.URL.Query().Get("brand_id"), r.URL.Query().Get("application_id")
	taskType := r.URL.Query().Get("task_type")
	if taskType != "" && taskType != "review" && (taskType != primaryActivityList || !primaryActivityScope(brand, app)) {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	if p.Kind != "employee" || !a.reviewScopeEnabled(brand, app) || !validID(brand) {
		return nil, fail("PERMISSION_DENIED", 403)
	}
	if err := authorize(tx, p, brand, "P4", app, "execute"); err != nil {
		return nil, err
	}
	var rows []Resource
	cutoff := now().Add(-time.Duration(a.Config.HeartbeatSeconds) * time.Second)
	if err := tx.Where("employee_id = ? AND kind = ? AND state IN ? AND last_heartbeat >= ?", p.EmployeeID, "EMPLOYEE_AGENT", []string{"READY", "BUSY"}, cutoff).Order("id").Find(&rows).Error; err != nil {
		return nil, err
	}
	resources := make([]map[string]any, 0, len(rows))
	for _, row := range rows {
		if !reviewResourceEligible(row, brand, app) || (taskType == primaryActivityList &&
			(!versionAtLeast(row.RuntimeVersion, primaryActivityAgent) || !contains(row.Capabilities, primaryActivityList))) {
			continue
		}
		resources = append(resources, map[string]any{"resource_id": row.ID, "resource_generation": row.Generation, "runtime_version": row.RuntimeVersion, "state": row.State, "last_heartbeat": row.LastHeartbeat})
	}
	gate := a.partnerGateFor(brand, app)
	return map[string]any{
		"resources": resources, "portable_review_available": (gate == nil || gate.accepting) && a.requirePortableReviewTrust(brand, app) == nil,
	}, nil
}

func (a *App) checkReviewLease(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	if p.Kind != "resource" {
		return nil, fail("PERMISSION_DENIED", 403)
	}
	var b struct {
		ResourceID    string `json:"resource_id"`
		Generation    int64  `json:"resource_generation"`
		LeaseID       string `json:"lease_id"`
		Fence         int64  `json:"fencing_token"`
		TaskID        string `json:"task_id"`
		BrandID       string `json:"brand_id"`
		ApplicationID string `json:"application_id"`
	}
	r.Body = http.MaxBytesReader(nil, r.Body, 4096)
	if err := decode(r, &b); err != nil {
		return nil, err
	}
	if !a.reviewScopeEnabled(b.BrandID, b.ApplicationID) || !validID(b.BrandID) || !validID(b.TaskID) || !validID(b.LeaseID) || !validID(b.ResourceID) || b.Fence <= 0 || b.Generation <= 0 {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	ex, res, err := armLeased(tx, p, r.PathValue("execution_id"), armLease{ResourceID: b.ResourceID, Generation: b.Generation, LeaseID: b.LeaseID, Fence: b.Fence}, false)
	if err != nil {
		return nil, err
	}
	if ex.SourceApplication != "ops-p4-review" || !reviewResourceEligible(res, b.BrandID, b.ApplicationID) || res.Kind != "EMPLOYEE_AGENT" || ex.Kind != res.Kind || res.EmployeeID != ex.EmployeeID || ex.BrandID != b.BrandID || mapString(ex.Envelope, "application_id") != b.ApplicationID || mapString(ex.Envelope, "task_id") != b.TaskID {
		return nil, fail("PERMISSION_DENIED", 403)
	}
	if res.State != "BUSY" || res.LastHeartbeat == nil || now().Sub(*res.LastHeartbeat) > time.Duration(a.Config.HeartbeatSeconds)*time.Second || ex.ClosureState != "" || !contains([]string{"CLAIMED", "RUNNING", "WAITING_FOR_USER", "AUTH_EXPIRED", "UPLOAD_PENDING", "VALIDATING"}, ex.State) || ex.LeaseExpiresAt == nil || !ex.LeaseExpiresAt.After(now()) || !ex.ExpiresAt.After(now()) {
		return nil, fail("LEASE_CONFLICT", 409)
	}
	if err = armReauthorize(tx, ex); err != nil {
		return nil, err
	}
	if err = a.reviewExecutionAuthorized(tx, ex); err != nil {
		return nil, err
	}
	var account AccountLock
	if err = authorizationLookup(lock(tx).First(&account, "account_ref = ?", ex.AccountRef).Error, "LEASE_CONFLICT", 409); err != nil {
		return nil, err
	}
	if account.ExecutionID != ex.ID || account.Fence != b.Fence {
		return nil, fail("LEASE_CONFLICT", 409)
	}
	result := map[string]any{"employee_id": ex.EmployeeID, "task_id": b.TaskID, "execution_id": ex.ID, "execution_revision": ex.Revision, "resource_id": res.ID, "resource_generation": res.Generation, "lease_id": ex.LeaseID, "fencing_token": ex.Fence, "brand_id": ex.BrandID, "application_id": b.ApplicationID, "execution_target": res.Kind, "lease_expires_at": ex.LeaseExpiresAt}
	if capability := chromeCapability(ex.BrandID, b.ApplicationID); p.ReviewExecutionID == ex.ID && capability != "" && p.Scopes[capability] && strings.HasPrefix(res.ID, reviewStartPrefix) {
		binding, err := a.chromeReviewLease(tx, ex, res)
		if err != nil {
			return nil, err
		}
		result[capability] = true
		result["binding_id"] = binding.ID
		result["binding_generation"] = binding.Generation
	}
	return result, nil
}
func dedicatedReviewResource(res Resource) bool {
	for _, c := range res.Capabilities {
		if f, ok := strings.CutPrefix(c, "legacy."); ok && validSHA256(f) {
			return true
		}
		if f, ok := strings.CutPrefix(c, "p4-review."); ok && validSHA256(f) {
			return true
		}
	}
	return false
}
func (a *App) myReviewReceipt(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	brand, app, task := r.URL.Query().Get("brand_id"), r.URL.Query().Get("application_id"), r.PathValue("task_id")
	if p.Kind != "employee" || !a.reviewScopeEnabled(brand, app) || !validID(brand) || !validID(task) {
		return nil, fail("PERMISSION_DENIED", 403)
	}
	if err := authorize(tx, p, brand, "P4", app, "execute"); err != nil {
		return nil, err
	}
	if chromeCapability(brand, app) != "" && a.registeredPilotScope(brand, app) {
		row, ok := a.registeredPilotWorkspace(tx, brand, app, task, p.EmployeeID)
		var summary reviewCollectionPublic
		if !ok || json.Unmarshal([]byte(row.Summary), &summary) != nil {
			return nil, fail("PERMISSION_DENIED", 403)
		}
		if summary.ExportConfirmed || summary.ChromeCoupon {
			return a.scopedReviewReceipt(tx, p, brand, app, task)
		}
	}
	if app == reviewProfiles["document"].ApplicationID {
		return a.scopedReviewReceipt(tx, p, brand, app, task)
	}
	row, err := a.activeReviewBinding(tx, SharedTaskScope{ModuleID: "P4", BrandID: brand, ApplicationID: app, TaskID: task})
	if err != nil {
		return nil, err
	}
	if row.EmployeeID != p.EmployeeID {
		return nil, fail("PERMISSION_DENIED", 403)
	}
	if row.ExecutionID == "" {
		return nil, fail("RESOURCE_NOT_FOUND", 404)
	}
	var ex Execution
	if err := tx.First(&ex, "id = ?", row.ExecutionID).Error; err != nil {
		return nil, err
	}
	if !row.matchesExecution(ex) || a.needsPilotRegistration(brand, app) && !a.registeredExecutionAccount(ex) {
		return nil, fail("PERMISSION_DENIED", 403)
	}
	if err := a.checkRegisteredTask(tx, row.SharedTaskScope, p.EmployeeID); err != nil {
		return nil, err
	}
	return armReceipt(ex), nil
}
