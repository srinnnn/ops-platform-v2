package core

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"time"

	"gorm.io/gorm"
)

func (a *App) allowChromeReview(tx *gorm.DB, employee, brand, app string) error {
	if !a.Config.EmployeeDeviceBindings || chromeCapability(brand, app) == "" {
		return fail("PERMISSION_DENIED", 403)
	}
	return a.allowRegisteredChromeScope(tx, employee, brand, app)
}

func (a *App) allowRegisteredChromeScope(tx *gorm.DB, employee, brand, app string) error {
	if !a.Config.PortableReviewSessions || !a.registeredPilotScope(brand, app) {
		return fail("PERMISSION_DENIED", 403)
	}
	actor := Principal{Kind: "employee", Subject: employee, EmployeeID: employee}
	for _, action := range []string{"view", "execute", "file.upload"} {
		if err := authorizeAccess(tx, actor, brand, "P4", app, action, false); err != nil {
			return err
		}
	}
	return a.requirePortableReviewTrust(brand, app)
}

type chromeSites struct {
	export, coupon bool
}

func (sites chromeSites) has(capability string) bool {
	return capability == chromeExportScope && sites.export || capability == chromeCouponScope && sites.coupon
}

// Use the original EXPORT fingerprint for single-site devices. Each complete
// browser poll replaces the set, so losing a site grant also removes readiness.
func (sites chromeSites) hash() string {
	if sites.export && sites.coupon {
		return digest([]string{chromeExportScope, chromeCouponScope})
	}
	if sites.coupon {
		return digest(chromeCouponScope)
	}
	return digest(chromeExportScope)
}

func chromePresence(hash string) chromeSites {
	for _, sites := range []chromeSites{{export: true}, {coupon: true}, {export: true, coupon: true}} {
		if hash == sites.hash() {
			return sites
		}
	}
	return chromeSites{}
}

func (a *App) pollChromeReview(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	raw, err := io.ReadAll(http.MaxBytesReader(nil, r.Body, 4096))
	var fields map[string]any
	if err != nil || !strictReceiptJSON(raw) || json.Unmarshal(raw, &fields) != nil {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	_, exportStatus := fields["chrome_export_status"]
	_, couponStatus := fields["chrome_coupon_status"]
	if exportStatus || couponStatus {
		if r.URL.RawQuery != "" {
			return nil, fail("VALIDATION_ERROR", 422)
		}
		return a.chromeReviewStatus(tx, p, fields)
	}
	if len(fields) == 1 && fields["enabled"] == false {
		return reviewStartResponse(map[string]any{"available": false}), setReviewPresence(tx, p.ResourceID, false, false, false, chromeSites{})
	}
	challenge, _ := fields["code_challenge"].(string)
	delete(fields, "code_challenge")
	sites := chromeSites{export: fields[chromeExportScope] == true, coupon: fields[chromeCouponScope] == true}
	if sites.export {
		delete(fields, chromeExportScope)
	}
	if sites.coupon {
		delete(fields, chromeCouponScope)
	}
	pickup := sites
	if mode, ok := fields["pickup_only"]; ok {
		capability, _ := mode.(string)
		if !sites.has(capability) {
			return nil, fail("REVIEW_DEVICE_OFFLINE", 409)
		}
		pickup = chromeSites{export: capability == chromeExportScope, coupon: capability == chromeCouponScope}
		delete(fields, "pickup_only")
	}
	if len(fields) != 0 || !validReviewSessionProof(challenge) || sites == (chromeSites{}) || r.URL.RawQuery != "" {
		return nil, fail("REVIEW_DEVICE_OFFLINE", 409)
	}
	// An installation that only enrolled EXPORT must still ignore the extension's
	// companion poll without refreshing the EXPORT presence or rotating an offer.
	if sites.coupon && !a.registeredPilotScope(reviewProfiles["coupon"].BrandID, reviewProfiles["coupon"].ApplicationID) {
		if !sites.export {
			return nil, fail("REVIEW_DEVICE_OFFLINE", 409)
		}
		if !pickup.export {
			return reviewStartResponse(map[string]any{"available": false}), nil
		}
		sites.coupon, pickup.coupon = false, false
	}
	for _, site := range []struct {
		ready, selected *bool
		brand, app      string
	}{
		{&sites.export, &pickup.export, reviewProfiles["export"].BrandID, reviewProfiles["export"].ApplicationID},
		{&sites.coupon, &pickup.coupon, reviewProfiles["coupon"].BrandID, reviewProfiles["coupon"].ApplicationID},
	} {
		if !*site.ready {
			continue
		}
		if err := a.allowChromeReview(tx, p.EmployeeID, site.brand, site.app); err != nil {
			var api *APIError
			if !errors.As(err, &api) || api.Status >= 500 || *site.selected && !(pickup.export && pickup.coupon) {
				return nil, err
			}
			*site.ready, *site.selected = false, false
		}
	}
	if err := setReviewPresence(tx, p.ResourceID, true, false, false, sites); err != nil {
		return nil, err
	}
	return a.offerReviewStart(tx, p, challenge, false, false, pickup, serverRequestID(r))
}

func (a *App) unclaimedChromeOffer(tx *gorm.DB, p Principal, challenge string, pickup chromeSites, requestID string) (any, error) {
	var g reviewSessionGrant
	// Lock in the same order as reviewQueue, redemption and claim.
	if err := lock(tx).Where("challenge = ? AND employee_id = ? AND resource_id LIKE ?", challenge, p.EmployeeID, reviewStartPrefix+"%").Limit(1).Find(&g).Error; err != nil {
		return nil, err
	}
	if g.Challenge == "" || !pickup.has(chromeCapability(g.BrandID, g.ApplicationID)) {
		return nil, nil
	}
	in, err := reviewAssignment(tx, g)
	if err != nil {
		return nil, err
	}
	if !in.isChrome() {
		return nil, nil
	}
	var ex Execution
	if err := lock(tx).Take(&ex, "id = ?", g.ExecutionID).Error; err != nil {
		return nil, err
	}
	terminal := ex.State == "CANCELLED" || ex.State == "EXPIRED" || ex.State == "QUEUED" && !ex.ExpiresAt.IsZero() && !ex.ExpiresAt.After(now())
	conflict := fail("REVIEW_SESSION_APPROVAL_CONFLICT", 409)
	if in.ScheduledReviews {
		var plan reviewSchedule
		if err := tx.Take(&plan, "execution_id = ? AND employee_id = ? AND task_id = ? AND brand_id = ? AND application_id = ?", ex.ID, g.EmployeeID, g.TaskID, g.BrandID, g.ApplicationID).Error; err != nil {
			return nil, err
		}
		if !matchingChromeDue(in, plan.DueAt) || plan.Status != "DISPATCHED" && !(ex.State == "CANCELLED" && contains([]string{"BLOCKED", "CANCELLED"}, plan.Status)) {
			return nil, nil
		}
		if plan.Status == "DISPATCHED" && ex.State == "QUEUED" && scheduledPickupExpired(plan, ex, now()) {
			terminal = true
		}
	}
	if !terminal {
		return nil, nil
	}
	device, err := a.reviewStartDevice(tx, g)
	if err != nil {
		return nil, err
	}
	if device.ResourceID != p.ResourceID || device.Generation != p.ResourceGeneration || ex.EmployeeID != g.EmployeeID ||
		ex.SourceApplication != "ops-p4-review" || ex.Kind != "EMPLOYEE_AGENT" || ex.BrandID != g.BrandID ||
		mapString(ex.Envelope, "application_id") != g.ApplicationID || mapString(ex.Envelope, "task_id") != g.TaskID ||
		ex.ResourceID != "" || ex.LeaseID != "" || ex.LeaseExpiresAt != nil || ex.Fence != 0 || ex.EventRevision != 0 ||
		ex.ResultRef != "" || ex.RecoveryRef != "" || ex.ClosureState != "" {
		return nil, conflict
	}
	var binding serviceTaskBinding
	if err := tx.Take(&binding, "id = ?", bindingID(a.Config.SharedWorkload.ServiceID, g.TaskID)).Error; err != nil {
		return nil, err
	}
	if !binding.matchesExecution(ex) || binding.ExecutionID != ex.ID || binding.Revoked {
		return nil, conflict
	}
	// Redeeming an offer registers a temporary resource, but does not lease a
	// shop. A missing resource, a stale rotation or any claim trace is ambiguous.
	var resource Resource
	if err := lock(tx).Where("id = ?", g.ResourceID).Limit(1).Find(&resource).Error; err != nil {
		return nil, err
	}
	if g.CredentialHash == nil && resource.ID != "" || g.CredentialHash != nil && (!validSHA256(*g.CredentialHash) || resource.ID != g.ResourceID || !reviewResourceMatches(resource, g)) {
		return nil, conflict
	}
	var traces int64
	for _, query := range []*gorm.DB{
		tx.Model(&Execution{}).Where("resource_id = ?", g.ResourceID),
		tx.Model(&ResourceEvent{}).Where("execution_id = ? OR sender = ?", ex.ID, digest([]any{g.ResourceID, int64(1)})),
		tx.Model(&AccountLock{}).Where("execution_id = ?", ex.ID),
		tx.Model(&reviewSessionGrant{}).Where("execution_id = ? AND challenge <> ?", ex.ID, challenge),
	} {
		if err := query.Count(&traces).Error; err != nil {
			return nil, err
		}
		if traces != 0 {
			return nil, conflict
		}
	}
	const code = "REVIEW_SESSION_APPROVAL_EXPIRED"
	body := map[string]any{
		"error":     map[string]any{"code": code, "message": code, "outcome": "NOT_APPLIED", "retryable": false, "request_id": requestID},
		"available": false, "unclaimed": true, "brand_id": g.BrandID, "application_id": g.ApplicationID, "task_id": g.TaskID, "execution_id": ex.ID,
		"binding_id": device.ID, "resource_generation": device.Generation,
	}
	if g.CredentialHash != nil {
		body["review_resource_id"] = resource.ID
		body["review_resource_generation"] = resource.Generation
	}
	return Result{Status: http.StatusGone, Headers: map[string]string{"Cache-Control": "no-store"}, Body: body}, nil
}

func (a *App) checkChromeStart(tx *gorm.DB, b employeeDeviceBinding, in reviewStart) error {
	chrome, err := chromeDevice(tx, b)
	if err != nil {
		return err
	}
	if !chrome && !in.isChrome() && !in.ScheduledReviews && in.DueAt == "" {
		return a.denyLegacyExportPickup(tx, in.BrandID, in.ApplicationID, in.TaskID, b.EmployeeID)
	}
	if !chrome || !in.validChromeScope() {
		return fail("PERMISSION_DENIED", 403)
	}
	if err := a.checkChromeDispatch(tx, b.EmployeeID, in.BrandID, in.ApplicationID, in.TaskID, in.ExecutionID, &in); err != nil {
		return err
	}
	if !in.ScheduledReviews {
		var scheduled int64
		if err := tx.Model(&reviewSchedule{}).Where("execution_id = ?", in.ExecutionID).Count(&scheduled).Error; err != nil {
			return err
		}
		if scheduled != 0 || in.DueAt != "" {
			return fail("REVIEW_SCHEDULE_CONFLICT", 409)
		}
	}
	return nil
}

func matchingChromeDue(in reviewStart, due time.Time) bool {
	confirmed, err := time.Parse(time.RFC3339Nano, in.DueAt)
	return err == nil && confirmed.Equal(due)
}

// The Functions lease check receives the original device only for an explicitly
// approved Chrome job. A manual grant is never upgraded to a Chrome grant.
func (a *App) chromeReviewLease(tx *gorm.DB, ex Execution, res Resource) (employeeDeviceBinding, error) {
	var b employeeDeviceBinding
	var g reviewSessionGrant
	err := tx.Take(&g, "execution_id = ? AND resource_id = ? AND credential_hash IS NOT NULL", ex.ID, res.ID).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return b, fail("PERMISSION_DENIED", 403)
	}
	if err != nil {
		return b, err
	}
	if g.EmployeeID != ex.EmployeeID || g.BrandID != ex.BrandID || g.ApplicationID != mapString(ex.Envelope, "application_id") || g.TaskID != mapString(ex.Envelope, "task_id") {
		return b, fail("PERMISSION_DENIED", 403)
	}
	return a.reviewStartDevice(tx, g)
}

type chromeBinding struct {
	TaskID             string `json:"task_id"`
	EmployeeID         string `json:"employee_id"`
	ExecutionID        string `json:"execution_id"`
	BrandID            string `json:"brand_id"`
	App                string `json:"application_id"`
	Device             string `json:"binding_id"`
	Generation         int64  `json:"binding_generation"`
	Resource           string `json:"resource_id"`
	ResourceGeneration int64  `json:"resource_generation"`
	Lease              string `json:"lease_id"`
	Fence              int64  `json:"fencing_token"`
}

func (a *App) checkChromeDispatch(tx *gorm.DB, employee, brand, app, task, execution string, in *reviewStart) error {
	if err := a.allowChromeReview(tx, employee, brand, app); err != nil {
		return err
	}
	row, ok := a.registeredPilotWorkspace(tx, brand, app, task, employee)
	if !ok {
		return fail("PERMISSION_DENIED", 403)
	}
	var ex Execution
	if err := authorizationLookup(tx.Take(&ex, "id = ? AND employee_id = ?", execution, employee).Error, "PERMISSION_DENIED", 403); err != nil {
		return err
	}
	return a.validateChromeDispatch(row.Payload, ex, in)
}

// Serialize an owner's Chrome approval with the legacy manual capture path.
// Whichever locks the workspace first establishes who may record the capture.
func (a *App) guardChromeWrite(tx *gorm.DB, scope workspaceScope, row serviceTaskWorkspace, payload workspaceJSON) error {
	if _, err := findWorkspace(lock(tx).Select("sequence_id"), scope, row.TaskID); err != nil {
		return err
	}
	var g reviewSessionGrant
	err := tx.Take(&g, "task_id = ? AND employee_id = ? AND brand_id = ? AND application_id = ? AND resource_id LIKE ?", row.TaskID, row.EmployeeID, scope.brand, scope.app, reviewStartPrefix+"%").Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil
	}
	if err != nil {
		return err
	}
	in, err := reviewAssignment(tx, g)
	if err != nil {
		return err
	}
	var ex Execution
	if err := tx.Take(&ex, "id = ? AND employee_id = ?", g.ExecutionID, g.EmployeeID).Error; err != nil {
		return err
	}
	if !in.isChrome() {
		return nil
	}
	if in.ChromeCoupon {
		if err := guardCouponTransition(row.Payload, payload); err != nil {
			return err
		}
	}
	return a.validateChromeDispatch(payload, ex, &in)
}

func (a *App) readChromeAssignment(tx *gorm.DB, r *http.Request, expected reviewSessionGrant) (any, error) {
	q, err := url.ParseQuery(r.URL.RawQuery)
	generation, parseErr := strconv.ParseInt(q.Get("resource_generation"), 10, 64)
	if err != nil || parseErr != nil || generation < 1 || len(q) != 2 || len(q["binding_id"]) != 1 || len(q["resource_generation"]) != 1 || !validID(q.Get("binding_id")) {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	var g reviewSessionGrant
	if err := authorizationLookup(tx.Take(&g, "execution_id = ? AND task_id = ? AND employee_id = ? AND brand_id = ? AND application_id = ? AND resource_id LIKE ?", expected.ExecutionID, expected.TaskID, expected.EmployeeID, expected.BrandID, expected.ApplicationID, reviewStartPrefix+"%").Error, "RESOURCE_NOT_FOUND", 404); err != nil {
		return nil, err
	}
	in, err := reviewAssignment(tx, g)
	if err != nil {
		return nil, err
	}
	if in.BindingID != q.Get("binding_id") || in.Generation != generation || !in.validChromeScope() {
		return nil, fail("REVIEW_START_CONFLICT", 409)
	}
	if _, err := a.reviewStartDevice(tx, g); err != nil {
		return nil, err
	}
	if err := checkReviewSessionLogin(tx, g); err != nil {
		return nil, err
	}
	return reviewStartResponse(in), nil
}
