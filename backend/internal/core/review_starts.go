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
	ChromeRapidoCoupon bool   `json:"chrome_rapido_coupon,omitempty"`
	DueAt              string `json:"due_at,omitempty"`
}

// A separate, replaceable presence snapshot per device. A heartbeat alone
// (including those from older clients) never opts a device into background work.
func presenceKey(id string) string { return digest([]string{"core.review-start.presence.v1", id}) }
func bapePresenceHash() string {
	return digest(map[string]bool{"enabled": true, "pilot_auto": true, "bape_ready": true})
}

// The BAPE preflight uses a dedicated flag, not a client-supplied shop hash.
const bapeReadyScope = "bape_ready"

func bapeDeviceReady(tx *gorm.DB, id string, fresh bool) bool {
	return checkReviewPresence(tx, id, bapeReadyScope, fresh) == nil
}

func boundReviewCapability(brand, app string) string {
	if rapidoScope(brand, app) {
		return chromeRapidoScope
	}
	if app == bapeToolkitApp && brand == bapeToolkitBrand {
		return bapeReadyScope
	}
	if !boundCollectorApplication(app) {
		return ""
	}
	shop, _ := registeredPilotShop(brand, app)
	if shop == "" {
		return ""
	}
	return textHash(brand + "\x00" + app + "\x00" + shop)
}

// A heartbeat alone cannot establish support for the selected store.
func supportsReviewPickup(tx *gorm.DB, id, brand, app string) error {
	if app == anfHcoToolkitApp {
		return nil
	}
	capability := boundReviewCapability(brand, app)
	if capability == "" {
		return fail("REVIEW_DEVICE_OFFLINE", 409)
	}
	return checkReviewPresence(tx, id, capability, true)
}

func checkReviewPresence(tx *gorm.DB, id, capability string, fresh bool) error {
	var row IdempotencyRecord
	query := tx.Where("key_hash = ? AND owner = ?", presenceKey(id), id)

	if err := authorizationLookup(query.Take(&row).Error, "REVIEW_DEVICE_OFFLINE", 409); err != nil {
		return err
	}
	if fresh {
		window := reviewStartPresence
		// Chrome alarms run every 30 seconds. Allow one delayed alarm, while still
		// requiring the resource heartbeat to satisfy the configured timeout.
		if row.Response == "true" && row.RequestHash == digest(chromeRapidoScope) {
			window = 2 * reviewStartPresence
		}
		if !row.CreatedAt.After(now().Add(-window)) {
			return fail("REVIEW_DEVICE_OFFLINE", 409)
		}
	}
	if row.Response == "true" && capability == bapeReadyScope && row.RequestHash == bapePresenceHash() {
		return nil
	}
	// Older single-store snapshots store only the capability digest.
	if row.Response == "true" && (capability == "" || row.RequestHash == digest(capability)) {
		return nil
	}
	var scopes []string
	if json.Unmarshal([]byte(row.Response), &scopes) == nil && len(scopes) > 0 && row.RequestHash == digest(scopes) && (capability == "" || contains(scopes, capability)) {
		return nil
	}
	return fail("REVIEW_DEVICE_OFFLINE", 409)
}

func setReviewPresence(tx *gorm.DB, id string, enabled bool, scopes []string) error {
	row := IdempotencyRecord{KeyHash: presenceKey(id), Owner: id, RequestHash: digest(""), Response: "false", CreatedAt: now()}
	if enabled {
		row.Response = "true"
		if len(scopes) == 1 && scopes[0] == bapeReadyScope {
			row.RequestHash = bapePresenceHash()
		} else if len(scopes) == 1 {
			row.RequestHash = digest(scopes[0])
		}
		if len(scopes) > 1 {
			data, err := json.Marshal(scopes)
			if err != nil {
				return err
			}
			row.Response = string(data)
			row.RequestHash = digest(scopes)
		}
	}
	return tx.Clauses(clause.OnConflict{Columns: []clause.Column{{Name: "key_hash"}}, DoUpdates: clause.AssignmentColumns([]string{"created_at", "response", "request_hash"})}).Create(&row).Error
}

func (a *App) activeReviewDevice(tx *gorm.DB, b employeeDeviceBinding, online bool) error {
	if !a.Config.EmployeeDeviceBindings || b.CredentialHash == nil || b.RedeemedAt == nil {
		return fail("PERMISSION_DENIED", 403)
	}
	if err := checkEmployeeDeviceLogin(tx, b); err != nil {
		return err
	}
	var res Resource
	if err := authorizationLookup(tx.Take(&res, "id = ?", b.ResourceID).Error, "PERMISSION_DENIED", 403); err != nil {
		return err
	}
	if !deviceBindingResourceMatches(b, res) || res.State == "REVOKED" || res.State == "QUARANTINED" {
		return fail("PERMISSION_DENIED", 403)
	}
	if !online {
		return nil
	}
	if res.State != "READY" || res.LastHeartbeat == nil || now().Sub(*res.LastHeartbeat) > time.Duration(a.Config.HeartbeatSeconds)*time.Second {
		return fail("REVIEW_DEVICE_OFFLINE", 409)
	}
	return checkReviewPresence(tx, res.ID, "", true)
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
	rapido := rapidoScope(brand, app)
	if rapido {
		if err := a.allowChromeRapido(tx, p.EmployeeID); err != nil {
			return nil, err
		}
	} else if (brand != "" || app != "") && (!boundCollectorApplication(app) || !a.registeredPilotScope(brand, app)) {
		return nil, fail("PERMISSION_DENIED", 403)
	}
	if app != "" && !rapido {
		if err := authorize(tx, p, brand, "P4", app, "execute"); err != nil {
			return nil, err
		}
	}
	type deviceView struct {
		employeeDeviceBindingView
		BapeReady     bool     `json:"bape_ready,omitempty"`
		ReadyBrandIDs []string `json:"ready_brand_ids,omitempty"`
	}
	chromeOnly := r.URL.Query().Get("client") == "chrome"
	items := []deviceView{}
	if a.Config.EmployeeDeviceBindings {
		var rows []employeeDeviceBinding
		if err := tx.Where("employee_id = ? AND revoked = ? AND expires_at > ? AND redeemed_at IS NOT NULL", p.EmployeeID, false, now()).Order("approved_at DESC").Find(&rows).Error; err != nil {
			return nil, err
		}
		for _, b := range rows {
			chrome, e := chromeDevice(tx, b)
			if e != nil {
				return nil, e
			}
			if chrome != (chromeOnly || rapido) {
				continue
			}
			if err := a.activeReviewDevice(tx, b, !chromeOnly || rapido); err != nil {
				var api *APIError
				if errors.As(err, &api) && api.Status < 500 {
					continue
				}
				return nil, err
			}
			if app != "" {
				if err := supportsReviewPickup(tx, b.ResourceID, brand, app); err != nil {
					var api *APIError
					if errors.As(err, &api) && api.Status == 409 {
						continue
					}
					return nil, err
				}
			}
			view := deviceBindingView(b)
			if chrome {
				view.Client = "chrome"
			}
			view.ScheduledReviews, err = scheduledDevice(tx, b)
			if err != nil {
				return nil, err
			}
			if !view.ScheduledReviews {
				view.ExpiresAt = earliestReviewSessionTime(view.ExpiresAt, login.ExpiresAt)
			}
			item := deviceView{employeeDeviceBindingView: view}
			if rapido {
				item.ReadyBrandIDs = []string{brand}
			} else if !chrome {
				item.BapeReady = bapeDeviceReady(tx, b.ResourceID, true)
			}
			items = append(items, item)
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

func (a *App) supportsReviewStart(brand, app string) bool {
	return app == anfHcoToolkitApp && a.releasedReviewScope(brand, app) ||
		app == bapeToolkitApp && brand == bapeToolkitBrand && a.registeredPilotScope(brand, app)
}

func (a *App) supportsBoundReview(brand, app string) bool {
	return a.supportsReviewStart(brand, app) || (boundCollectorApplication(app) || rapidoScope(brand, app)) && a.registeredPilotScope(brand, app)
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
	if !a.supportsBoundReview(in.BrandID, in.ApplicationID) {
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
	if err := a.activeReviewDevice(tx, device, false); err != nil {
		return nil, err
	}
	if err := a.checkChromeRapidoStart(tx, device, in); err != nil {
		return nil, err
	}
	_, err = idem(tx, reviewSourceReceiptPrincipal, in.ExecutionID, reviewStartScope, in, func() (any, error) {
		if err := a.activeReviewDevice(tx, device, true); err != nil {
			return nil, err
		}
		if err := supportsReviewPickup(tx, device.ResourceID, in.BrandID, in.ApplicationID); err != nil {
			return nil, err
		}
		if err := lockReviewStart(tx, ex.ID, true); err != nil {
			return nil, err
		}
		if in.ChromeRapidoCoupon {
			scope := workspaceScope{service: a.Config.SharedWorkload.ServiceID, module: "P4", brand: ex.BrandID, app: in.ApplicationID}
			row, err := findWorkspace(lock(tx), scope, in.TaskID)
			if err != nil {
				return nil, err
			}
			if err := validateCouponDispatch(row.Payload, ex, &in); err != nil {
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
		if in.ChromeRapidoCoupon && ((ex.State == "SCHEDULED") != in.ScheduledReviews || in.ScheduledReviews && !matchingChromeDue(in, due)) {
			return nil, fail("REVIEW_SCHEDULE_CONFLICT", 409)
		}
		// Pending challenges are deliberately outside the base64url proof alphabet.
		g.Challenge = "!" + newID()
		g.ResourceID = reviewStartPrefix + newID()
		limit := login.ExpiresAt
		if in.ChromeRapidoCoupon || in.ScheduledReviews {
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
		details := reviewGrantAuditFields(g)
		if in.ChromeRapidoCoupon {
			details[chromeRapidoScope] = true
		}
		if in.ScheduledReviews {
			details["binding_id"] = device.ID
			details["scheduled_reviews"] = true
			details["due_at"] = due.UTC()
		}
		if err := audit(tx, p, "automation.review_start.approve", g.BrandID, g.ApplicationID, "success", details); err != nil {
			return nil, err
		}
		return in, nil
	})
	if err != nil {
		return nil, err
	}
	if boundCollectorApplication(in.ApplicationID) || in.ChromeRapidoCoupon {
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
			if err := supportsReviewPickup(tx, device.ResourceID, in.BrandID, in.ApplicationID); err != nil {
				return nil, err
			}
		}
	}
	return reviewStartResponse(in), nil
}
func (a *App) reviewStartDevice(tx *gorm.DB, g reviewSessionGrant) (employeeDeviceBinding, error) {
	var b employeeDeviceBinding
	if !strings.HasPrefix(g.ResourceID, reviewStartPrefix) {
		if boundCollectorApplication(g.ApplicationID) {
			return b, fail("PERMISSION_DENIED", 403)
		}
		return b, nil
	}
	if !a.Config.EmployeeDeviceBindings || !a.supportsBoundReview(g.BrandID, g.ApplicationID) {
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
	if err := a.checkChromeRapidoStart(tx, b, in); err != nil {
		return b, err
	}
	return b, a.activeReviewDevice(tx, b, false)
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
		return a.pollChromeRapido(tx, r, p)
	}
	var in struct {
		Challenge    string          `json:"code_challenge"`
		Enabled      *bool           `json:"enabled,omitempty"`
		PilotAuto    bool            `json:"pilot_auto,omitempty"`
		BapeReady    bool            `json:"bape_ready,omitempty"`
		Capability   json.RawMessage `json:"pilot_scope,omitempty"`
		Capabilities json.RawMessage `json:"pilot_scopes,omitempty"`
	}
	r.Body = http.MaxBytesReader(nil, r.Body, 4096)
	if err := decode(r, &in); err != nil {
		return nil, err
	}
	var scopes []string
	if in.Capability != nil || in.Capabilities != nil {
		if !in.PilotAuto || in.Capability != nil && in.Capabilities != nil {
			return nil, fail("VALIDATION_ERROR", 422)
		}
		if in.Capability != nil {
			var single string
			if json.Unmarshal(in.Capability, &single) != nil {
				return nil, fail("VALIDATION_ERROR", 422)
			}
			scopes = []string{single}
		} else if json.Unmarshal(in.Capabilities, &scopes) != nil || len(scopes) < 1 || len(scopes) > 3 {
			return nil, fail("VALIDATION_ERROR", 422)
		}
		for i, scope := range scopes {
			if !validSHA256(scope) || contains(scopes[:i], scope) {
				return nil, fail("VALIDATION_ERROR", 422)
			}
		}
	}
	if in.BapeReady {
		scopes = append(scopes, bapeReadyScope)
	}
	idle := reviewStartResponse(map[string]any{"available": false})
	if !in.PilotAuto && !in.BapeReady && in.Enabled != nil && !*in.Enabled && in.Challenge == "" {
		return idle, setReviewPresence(tx, p.ResourceID, false, nil)
	}
	if in.BapeReady && !in.PilotAuto || in.Enabled != nil || !validReviewSessionProof(in.Challenge) {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	return a.offerReviewStart(tx, p, in.Challenge, scopes, serverRequestID(r))
}

func (a *App) offerReviewStart(tx *gorm.DB, p Principal, challenge string, scopes []string, requestID string) (any, error) {
	idle := reviewStartResponse(map[string]any{"available": false})
	if err := setReviewPresence(tx, p.ResourceID, true, scopes); err != nil {
		return nil, err
	}
	grants, err := a.reviewQueue(tx, p, challenge)
	if err != nil {
		return nil, err
	}
	// Expired/cancelled executions can be absent from the runnable queue.
	// Check the original challenge before offering another task or rotating it.
	if p.Scopes["device.chrome"] {
		if receipt, err := a.unclaimedCouponOffer(tx, p, challenge, requestID); err != nil || receipt != nil {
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
		if p.Scopes["device.chrome"] != rapidoScope(g.BrandID, g.ApplicationID) {
			continue
		}
		if g.ApplicationID != anfHcoToolkitApp && !contains(scopes, boundReviewCapability(g.BrandID, g.ApplicationID)) {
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
			if err := auditReviewGrant(tx, p, "automation.review_start.poll", g); err != nil {
				return nil, err
			}
		} else if !g.RedeemBy.After(now()) {
			return nil, fail("REVIEW_SESSION_APPROVAL_EXPIRED", 410)
		}
		return reviewStartResponse(map[string]any{"available": true, "brand_id": g.BrandID, "application_id": g.ApplicationID, "task_id": g.TaskID, "execution_id": g.ExecutionID}), nil
	}
	return idle, nil
}
