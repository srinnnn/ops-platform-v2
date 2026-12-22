package core

import (
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

const reviewStartPollPattern = "POST /api/core/v1/automation/resources/{resource_id}/review-starts"
const reviewStartScope = "core.review-start.v1"
const reviewStartPrefix = "autostart-"
const reviewStartPresence = 30 * time.Second

type reviewStart struct {
	BindingID          string `json:"binding_id"`
	Generation         int64  `json:"resource_generation"`
	BrandID            string `json:"brand_id"`
	ApplicationID      string `json:"application_id"`
	TaskID             string `json:"task_id"`
	ExecutionID        string `json:"execution_id"`
	ScheduledReviews   bool   `json:"scheduled_reviews,omitempty"`
	ChromeBapePrice    bool   `json:"chrome_bape_price,omitempty"`
	ChromeRitualsPrice bool   `json:"chrome_rituals_price,omitempty"`
	DueAt              string `json:"due_at,omitempty"`
}

// A separate, replaceable presence snapshot per device. A heartbeat alone
// (including those from older clients) never opts a device into background work.
func presenceKey(id string) string { return digest([]string{"core.review-start.presence.v1", id}) }

// The latest poll atomically replaces both presence and collector capability.
// A legacy poll restores the original boolean fingerprint, including after downgrade.
func pilotPresenceHash() string { return digest(map[string]bool{"enabled": true, "pilot_auto": true}) }
func bapePresenceHash() string {
	return digest(map[string]bool{"enabled": true, "pilot_auto": true, "bape_ready": true})
}
func bapeDeviceReady(tx *gorm.DB, id string, fresh bool) bool {
	query := tx.Where("key_hash = ? AND owner = ? AND response = ? AND request_hash = ?", presenceKey(id), id, "true", bapePresenceHash())
	if fresh {
		query = query.Where("created_at > ?", now().Add(-reviewStartPresence))
	}
	return query.Take(&IdempotencyRecord{}).Error == nil
}
func setReviewPresence(tx *gorm.DB, id string, enabled, pilotAuto, bape, chrome bool) error {
	row := IdempotencyRecord{KeyHash: presenceKey(id), Owner: id, RequestHash: digest(enabled), Response: "false", CreatedAt: now()}
	if enabled {
		row.Response = "true"
		if chrome {
			row.RequestHash = digest(chromeBapeScope)
		} else if bape {
			row.RequestHash = bapePresenceHash()
		} else if pilotAuto {
			row.RequestHash = pilotPresenceHash()
		}
	}
	return saveReviewPresence(tx, row)
}
func saveReviewPresence(tx *gorm.DB, row IdempotencyRecord) error {
	return tx.Clauses(clause.OnConflict{Columns: []clause.Column{{Name: "key_hash"}}, DoUpdates: clause.AssignmentColumns([]string{"created_at", "response", "request_hash"})}).Create(&row).Error
}

type reviewStartDeviceView struct {
	ReadyBrandIDs []string `json:"ready_brand_ids,omitempty"`
	employeeDeviceBindingView
	PilotAuto bool `json:"pilot_auto,omitempty"`
	BapeReady bool `json:"bape_ready,omitempty"`
}

func (a *App) activeReviewDevice(tx *gorm.DB, b employeeDeviceBinding, online bool) (reviewStartDeviceView, error) {
	return a.activeReviewDeviceFor(tx, b, online, "")
}

func (a *App) activeReviewDeviceFor(tx *gorm.DB, b employeeDeviceBinding, online bool, capability string) (reviewStartDeviceView, error) {
	view := reviewStartDeviceView{employeeDeviceBindingView: deviceBindingView(b)}
	if !a.Config.EmployeeDeviceBindings || b.CredentialHash == nil || b.RedeemedAt == nil {
		return view, fail("PERMISSION_DENIED", 403)
	}
	if err := checkEmployeeDeviceLogin(tx, b); err != nil {
		return view, err
	}
	var res Resource
	if err := authorizationLookup(tx.Take(&res, "id = ?", b.ResourceID).Error, "PERMISSION_DENIED", 403); err != nil {
		return view, err
	}
	if !deviceBindingResourceMatches(b, res) || res.State == "REVOKED" || res.State == "QUARANTINED" {
		return view, fail("PERMISSION_DENIED", 403)
	}
	if !online {
		return view, nil
	}
	if res.State != "READY" || res.LastHeartbeat == nil || now().Sub(*res.LastHeartbeat) > time.Duration(a.Config.HeartbeatSeconds)*time.Second {
		return view, fail("REVIEW_DEVICE_OFFLINE", 409)
	}
	if capability != "" {
		if err := checkChromeCapability(tx, res.ID, capability); err != nil {
			return view, err
		}
		view.Client = "chrome"
		return view, nil
	}
	var snapshot IdempotencyRecord
	if err := authorizationLookup(tx.Take(&snapshot, "key_hash = ? AND owner = ? AND response = ?", presenceKey(res.ID), res.ID, "true").Error, "REVIEW_DEVICE_OFFLINE", 409); err != nil {
		return view, err
	}
	window := reviewStartPresence
	if snapshot.RequestHash == digest(chromeBapeScope) {
		window *= 2
		view.Client = "chrome"
	}
	if !snapshot.CreatedAt.After(now().Add(-window)) {
		return view, fail("REVIEW_DEVICE_OFFLINE", 409)
	}
	view.BapeReady = snapshot.RequestHash == bapePresenceHash()
	view.PilotAuto = view.BapeReady || snapshot.RequestHash == pilotPresenceHash()
	return view, nil
}

func (a *App) listReviewDevices(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	if err := requireBoundDeviceEmployee(tx, p); err != nil {
		return nil, err
	}
	login, err := readLoginSessionDB(tx, r)
	if err != nil {
		return nil, err
	}
	if login.EmployeeID != p.EmployeeID {
		return nil, fail("PERMISSION_DENIED", 403)
	}
	brand, app := r.URL.Query().Get("brand_id"), r.URL.Query().Get("application_id")
	chromeOnly := r.URL.Query().Get("client") == "chrome"
	scoped := bapeScope(brand, app) || chromeOnly && ritualsScope(brand, app)
	capability := ""
	if scoped {
		capability = chromeCapability(brand, app)
		if err := a.allowChromeReview(tx, p.EmployeeID, brand, app); err != nil {
			return nil, err
		}
	} else if chromeOnly && (brand != "" || app != "") {
		return nil, fail("PERMISSION_DENIED", 403)
	}
	items := []reviewStartDeviceView{}
	if a.Config.EmployeeDeviceBindings {
		var rows []employeeDeviceBinding
		if err := tx.Where("employee_id = ? AND revoked = ? AND expires_at > ? AND redeemed_at IS NOT NULL", p.EmployeeID, false, now()).Order("approved_at DESC").Find(&rows).Error; err != nil {
			return nil, err
		}
		for _, b := range rows {
			chrome, err := chromeDevice(tx, b)
			if err != nil {
				return nil, err
			}
			if chrome != (chromeOnly || scoped) {
				continue
			}
			view, err := a.activeReviewDeviceFor(tx, b, !chromeOnly || scoped, capability)
			if err != nil {
				var api *APIError
				if errors.As(err, &api) && api.Status < 500 {
					continue
				}
				return nil, err
			}

			if chrome {
				if scoped && view.Client != "chrome" {
					continue
				}
				view.Client = "chrome"
				view.ScheduledReviews, err = scheduledDevice(tx, b)
				if err != nil {
					return nil, err
				}
				if scoped {
					if ritualsScope(brand, app) {
						view.ScheduledReviews = false
					}
					view.ReadyBrandIDs = []string{brand}
				}
			}
			if !view.ScheduledReviews {
				view.ExpiresAt = earliestReviewSessionTime(view.ExpiresAt, login.ExpiresAt)
			}
			items = append(items, view)
		}
	}
	return reviewStartResponse(map[string]any{"items": items}), nil
}
func reviewStartResponse(v any) Result {
	return Result{Status: 200, Headers: map[string]string{"Cache-Control": "no-store"}, Body: v}
}

// Serialize both approval paths against the same execution. A task already
// assigned to a device must never acquire a second, browser-approved grant.
func lockReviewStart(tx *gorm.DB, id string, automatic bool) error {
	var ex Execution
	if err := lock(tx).Take(&ex, "id = ?", id).Error; err != nil {
		return err
	}
	if ex.ResourceID != "" || (ex.State != "QUEUED" && (!automatic || ex.State != "SCHEDULED")) {
		return fail("REVIEW_TASK_NOT_QUEUED", 409)
	}
	if !automatic {
		var count int64
		if err := tx.Model(&reviewSessionGrant{}).Where("execution_id = ? AND resource_id LIKE ?", id, reviewStartPrefix+"%").Count(&count).Error; err != nil {
			return err
		}
		if count != 0 {
			return fail("REVIEW_START_CONFLICT", 409)
		}
	}
	return nil
}

// Limit automatic handoff to explicitly enrolled scopes. reviewSessionExecution
// independently checks the employee, original workspace, shop and EMPLOYEE_AGENT target.
func (a *App) supportsReviewStart(brand, app string) bool {
	return app == anfHcoToolkitApp && a.releasedReviewScope(brand, app) ||
		app == bapeToolkitApp && brand == bapeToolkitBrand && a.registeredPilotScope(brand, app)
}

func (a *App) reviewStartScopeEnabled(brand, app string) bool {
	if app == anfHcoToolkitApp {
		return a.releasedReviewScope(brand, app)
	}
	return a.registeredPilotScope(brand, app)
}

func (a *App) approveReviewStart(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	if !a.Config.EmployeeDeviceBindings || p.Kind != "employee" {
		return nil, fail("PERMISSION_DENIED", 403)
	}
	login, err := readLoginSessionDB(tx, r)
	if err != nil {
		return nil, err
	}
	if login.EmployeeID != p.EmployeeID {
		return nil, fail("PERMISSION_DENIED", 403)
	}
	if err := a.checkCSRF(r, login); err != nil {
		return nil, err
	}
	var in reviewStart
	r.Body = http.MaxBytesReader(nil, r.Body, 4096)
	if err := decode(r, &in); err != nil {
		return nil, err
	}
	if !validID(in.TaskID) || !validID(in.ExecutionID) || !validID(in.BindingID) || in.Generation < 1 {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	if !a.reviewStartScopeEnabled(in.BrandID, in.ApplicationID) {
		return nil, fail("PERMISSION_DENIED", 403)
	}
	if err := a.requirePortableReviewTrust(in.BrandID, in.ApplicationID); err != nil {
		return nil, err
	}
	if gate := a.hcoGateFor(in.BrandID, in.ApplicationID); gate != nil {
		if err := gate.allow(tx); err != nil {
			return nil, err
		}
	}
	g := reviewSessionGrant{EmployeeID: p.EmployeeID, LoginHash: login.SessionHash, BrandID: in.BrandID, ApplicationID: in.ApplicationID, TaskID: in.TaskID, ExecutionID: in.ExecutionID}
	ex, err := a.reviewSessionExecution(tx, g)
	if err != nil {
		return nil, err
	}
	var device employeeDeviceBinding
	if err := authorizationLookup(tx.Take(&device, "id = ? AND employee_id = ? AND generation = ?", in.BindingID, p.EmployeeID, in.Generation).Error, "PERMISSION_DENIED", 403); err != nil {
		return nil, err
	}
	if _, err := a.activeReviewDevice(tx, device, false); err != nil {
		return nil, err
	}
	if err := a.checkChromeStart(tx, device, in); err != nil {
		return nil, err
	}
	_, err = idem(tx, reviewSourceReceiptPrincipal, in.ExecutionID, reviewStartScope, in, func() (any, error) {
		view, err := a.activeReviewDeviceFor(tx, device, true, in.chromeScope())
		if err != nil {
			return nil, err
		}
		if in.isChrome() && view.Client != "chrome" || !in.isChrome() && (in.ApplicationID != anfHcoToolkitApp && !view.PilotAuto || in.ApplicationID == bapeToolkitApp && !view.BapeReady) {
			return nil, fail("REVIEW_DEVICE_OFFLINE", 409)
		}
		if err := lockReviewStart(tx, ex.ID, true); err != nil {
			return nil, err
		}
		if in.isChrome() {
			scope := workspaceScope{service: a.Config.SharedWorkload.ServiceID, module: "P4", brand: ex.BrandID, app: in.ApplicationID}
			row, err := findWorkspace(lock(tx), scope, in.TaskID)
			if err != nil {
				return nil, err
			}
			if err := validateChromeDispatch(row.Payload, ex, &in); err != nil {
				return nil, err
			}
		}
		var n int64
		if err := tx.Model(&reviewSessionGrant{}).Where("execution_id = ?", ex.ID).Count(&n).Error; err != nil {
			return nil, err
		}
		if n != 0 {
			return nil, fail("REVIEW_START_CONFLICT", 409)
		}
		due := now()
		if ex.State == "SCHEDULED" {
			var s reviewSchedule
			if err := authorizationLookup(tx.Take(&s, "execution_id = ? AND task_id = ? AND employee_id = ? AND status = ?", ex.ID, in.TaskID, p.EmployeeID, "SCHEDULED").Error, "REVIEW_SCHEDULE_CONFLICT", 409); err != nil {
				return nil, err
			}
			due = s.DueAt
		}
		if in.isChrome() && ((ex.State == "SCHEDULED") != in.ScheduledReviews || in.ScheduledReviews && !matchingChromeDue(in, due)) {
			return nil, fail("REVIEW_SCHEDULE_CONFLICT", 409)
		}
		// Pending challenges are deliberately outside the base64url proof alphabet.
		g.Challenge = "!" + newID()
		g.ResourceID = reviewStartPrefix + newID()
		limit := login.ExpiresAt
		if in.isChrome() || in.ScheduledReviews {
			if err := lockCurrentApproval(tx, login); err != nil {
				return nil, err
			}
		}
		if in.ScheduledReviews {
			enabled, err := scheduledDevice(tx, device)
			if err != nil {
				return nil, err
			}
			if !enabled || ex.State != "SCHEDULED" || !due.After(now()) {
				return nil, fail("REVIEW_START_OUTSIDE_LOGIN", 409)
			}
			limit = device.ExpiresAt
		}
		g.ExpiresAt = earliestReviewSessionTime(due.Add(reviewSessionExecutionTTL), limit, device.ExpiresAt, ex.ExpiresAt)
		for _, item := range a.Config.ReviewAcceptanceTasks {
			if item.TaskID == g.TaskID {
				g.ExpiresAt = earliestReviewSessionTime(g.ExpiresAt, item.ExpiresAt)
			}
		}
		if !g.ExpiresAt.After(due) {
			return nil, fail("REVIEW_START_OUTSIDE_LOGIN", 409)
		}
		g.RedeemBy = now()
		source, err := a.reviewAcceptanceSource(tx, g)
		if err != nil {
			return nil, err
		}
		if err := tx.Create(&g).Error; err != nil {
			return nil, err
		}
		if a.reviewSourceReceiptRequired(g) {
			for _, scope := range []string{reviewSourceApprovalScope, reviewGrantApprovalScope} {
				if err := rememberReviewSourceRecord(tx, g, source, scope); err != nil {
					return nil, err
				}
			}
		}
		details := map[string]any{"binding_id": device.ID, "execution_id": ex.ID}
		if in.isChrome() {
			details[in.chromeScope()] = true
			if in.ScheduledReviews {
				details["scheduled_reviews"] = true
				details["due_at"] = due.UTC()
			}
		}
		if err := audit(tx, p, "automation.review_start.approve", g.BrandID, g.TaskID, "success", details); err != nil {
			return nil, err
		}
		return in, nil
	})
	if err != nil {
		return nil, err
	}
	if in.isChrome() {
		var grant reviewSessionGrant
		if err := authorizationLookup(tx.Take(&grant, "execution_id = ? AND employee_id = ? AND resource_id LIKE ?", ex.ID, p.EmployeeID, reviewStartPrefix+"%").Error, "REVIEW_START_EXPIRED", 409); err != nil {
			return nil, err
		}
		if err := checkReviewSessionLogin(tx, grant); err != nil {
			var api *APIError
			if errors.As(err, &api) && api.Status < 500 {
				return nil, fail("REVIEW_START_EXPIRED", 409)
			}
			return nil, err
		}
		if grant.CredentialHash == nil {
			if err := checkChromeCapability(tx, device.ResourceID, in.chromeScope()); err != nil {
				return nil, err
			}
		}
	}
	return reviewStartResponse(in), nil
}
func (a *App) reviewStartDevice(tx *gorm.DB, g reviewSessionGrant) (employeeDeviceBinding, error) {
	var b employeeDeviceBinding
	if !strings.HasPrefix(g.ResourceID, reviewStartPrefix) {
		return b, nil
	}
	if !a.Config.EmployeeDeviceBindings || !a.reviewStartScopeEnabled(g.BrandID, g.ApplicationID) {
		return b, fail("PERMISSION_DENIED", 403)
	}
	in, err := reviewAssignment(tx, g)
	if err != nil {
		return b, err
	}
	b, err = readAssignedDevice(tx, g, in)
	if err != nil {
		return b, err
	}
	if err := a.checkChromeStart(tx, b, in); err != nil {
		return b, err
	}
	_, err = a.activeReviewDevice(tx, b, false)
	return b, err
}

func assignedReviewDevice(tx *gorm.DB, g reviewSessionGrant) (employeeDeviceBinding, error) {
	var b employeeDeviceBinding
	in, err := reviewAssignment(tx, g)
	if err != nil {
		return b, err
	}
	return readAssignedDevice(tx, g, in)
}
func readAssignedDevice(tx *gorm.DB, g reviewSessionGrant, in reviewStart) (employeeDeviceBinding, error) {
	var b employeeDeviceBinding
	if err := authorizationLookup(tx.Take(&b, "id = ? AND employee_id = ? AND generation = ?", in.BindingID, g.EmployeeID, in.Generation).Error, "PERMISSION_DENIED", 403); err != nil {
		return b, err
	}
	return b, nil
}
func reviewAssignment(tx *gorm.DB, g reviewSessionGrant) (reviewStart, error) {
	var in reviewStart
	var record IdempotencyRecord
	if err := authorizationLookup(tx.Take(&record, "key_hash = ?", reviewSourceKeyFor(reviewStartScope, g.ExecutionID)).Error, "PERMISSION_DENIED", 403); err != nil {
		return in, err
	}
	if json.Unmarshal([]byte(record.Response), &in) != nil || digest(in) != record.RequestHash || in.BrandID != g.BrandID || in.ApplicationID != g.ApplicationID || in.TaskID != g.TaskID || in.ExecutionID != g.ExecutionID {
		return in, fail("PERMISSION_DENIED", 403)
	}
	return in, nil
}

func (a *App) pollReviewStart(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	if !a.Config.EmployeeDeviceBindings || !p.Scopes["device.heartbeat"] || p.Kind != "resource" {
		return nil, fail("PERMISSION_DENIED", 403)
	}
	if p.Scopes["device.chrome"] {
		return a.pollChromeReview(tx, r, p)
	}
	var in struct {
		Challenge string `json:"code_challenge"`
		Enabled   *bool  `json:"enabled,omitempty"`
		PilotAuto bool   `json:"pilot_auto,omitempty"`
		BapeReady bool   `json:"bape_ready,omitempty"`
	}
	r.Body = http.MaxBytesReader(nil, r.Body, 4096)
	if err := decode(r, &in); err != nil {
		return nil, err
	}
	idle := reviewStartResponse(map[string]any{"available": false})
	if !in.PilotAuto && !in.BapeReady && in.Enabled != nil && !*in.Enabled && in.Challenge == "" {
		return idle, setReviewPresence(tx, p.ResourceID, false, false, false, false)
	}
	if in.BapeReady && !in.PilotAuto || in.Enabled != nil || !validReviewSessionProof(in.Challenge) {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	if err := setReviewPresence(tx, p.ResourceID, true, in.PilotAuto, in.BapeReady, false); err != nil {
		return nil, err
	}
	return a.offerReviewStart(tx, p, in.Challenge, in.PilotAuto, in.BapeReady, "", serverRequestID(r))
}

func (a *App) offerReviewStart(tx *gorm.DB, p Principal, challenge string, pilotAuto, bapeReady bool, capability, requestID string) (any, error) {
	idle := reviewStartResponse(map[string]any{"available": false})
	chrome := p.Scopes["device.chrome"]
	grants, err := a.reviewQueue(tx, p, challenge, capability)
	if err != nil {
		return nil, err
	}
	if chrome {
		if receipt, err := a.unclaimedChromeOffer(tx, p, challenge, capability, requestID); err != nil || receipt != nil {
			return receipt, err
		}
	}
	// A retry of a lost poll response must recover its original grant even
	// when another queued execution sorts before it.
	for i, g := range grants {
		if g.Challenge == challenge {
			if g.CredentialHash != nil {
				return idle, nil
			}
			grants = grants[i : i+1]
			break
		}
	}
	for _, g := range grants {
		if chrome && (capability == "" || chromeCapability(g.BrandID, g.ApplicationID) != capability) || !chrome && (g.ApplicationID == bapeToolkitApp && !bapeReady || g.ApplicationID != anfHcoToolkitApp && !pilotAuto) {
			continue
		}
		if g.Challenge != challenge && g.RedeemBy.After(now()) {
			continue
		}
		device, err := a.reviewStartDevice(tx, g)
		if err == nil && device.ResourceID != p.ResourceID {
			continue
		}
		if err == nil {
			err = checkReviewSessionLogin(tx, g)
		}
		if err == nil {
			err = a.requirePortableReviewTrust(g.BrandID, g.ApplicationID)
		}
		if err == nil {
			var ex Execution
			ex, err = a.reviewSessionExecution(tx, g)
			if err == nil && g.Challenge != challenge {
				var free bool
				free, err = reviewQueueAccountFree(tx, ex)
				if err == nil && !free {
					continue
				}
			}
			if err == nil && (ex.State != "QUEUED" || ex.ResourceID != "") {
				continue
			}
		}
		if err == nil {
			var src map[string]any
			src, err = a.reviewAcceptanceSource(tx, g)
			if err == nil {
				err = a.confirmReviewSourceApproval(tx, g, src)
			}
		}
		if err != nil {
			var api *APIError
			if errors.As(err, &api) && api.Status < 500 {
				continue
			}
			return nil, err
		}
		if g.Challenge != challenge {
			var count int64
			if err := tx.Model(&reviewSessionGrant{}).Where("challenge = ?", challenge).Count(&count).Error; err != nil {
				return nil, err
			}
			if count != 0 {
				return nil, fail("REVIEW_SESSION_APPROVAL_CONFLICT", 409)
			}
			if g.CredentialHash != nil {
				ok, err := recoverableReviewStart(tx, g)
				if err != nil {
					return nil, err
				}
				if !ok {
					continue
				}
				if _, err := a.frozenReviewSource(tx, g); err != nil {
					return nil, err
				}
			}
			if err := rotateReviewChallenge(tx, g, challenge); err != nil {
				return nil, err
			}
			if err := audit(tx, p, "automation.review_start.poll", g.BrandID, g.TaskID, "success", map[string]any{"execution_id": g.ExecutionID}); err != nil {
				return nil, err
			}
		} else if !g.RedeemBy.After(now()) {
			return nil, fail("REVIEW_SESSION_APPROVAL_EXPIRED", 410)
		}
		offer := map[string]any{"available": true, "brand_id": g.BrandID, "application_id": g.ApplicationID, "task_id": g.TaskID, "execution_id": g.ExecutionID}
		if chrome {
			offer[capability] = true
		}
		return reviewStartResponse(offer), nil
	}
	return idle, nil
}

func checkChromePresence(tx *gorm.DB, id string) error {
	return checkChromeCapability(tx, id, chromeBapeScope)
}
func checkChromeCapability(tx *gorm.DB, id, capability string) error {
	key := presenceKey(id)
	if capability == chromeRitualsScope {
		// A still-fresh poll recorded before batch search was required cannot authorize a new pickup.
		supported, err := supportsRitualsSearch(tx, id)
		if err != nil {
			return err
		}
		if !supported {
			return fail("REVIEW_DEVICE_OFFLINE", 409)
		}
		key = ritualsPresenceKey(id)
	} else if capability != chromeBapeScope {
		return fail("PERMISSION_DENIED", 403)
	}
	return authorizationLookup(tx.Take(&IdempotencyRecord{}, "key_hash = ? AND owner = ? AND response = ? AND request_hash = ? AND created_at > ?", key, id, "true", digest(capability), now().Add(-2*reviewStartPresence)).Error, "REVIEW_DEVICE_OFFLINE", 409)
}
