package core

import (
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"net/http"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"gorm.io/gorm"
)

const employeeDeviceOrigin = "https://rscsiyu-sit.baozun.com"
const employeeDeviceBearerPrefix = "opsd."
const employeeDeviceApprovalTTL = 5 * time.Minute

// Public/non-Auth handlers must never fall back to an accompanying browser
// cookie when a request explicitly presents the bound device identity.
func employeeDeviceRequestAllowed(r *http.Request) bool {
	if strings.HasPrefix(r.Header.Get("Authorization"), "Bearer "+deviceRefreshPrefix) {
		return false
	}
	if !strings.HasPrefix(r.Header.Get("Authorization"), "Bearer "+employeeDeviceBearerPrefix) {
		return true
	}
	parts := strings.Split(r.URL.Path, "/")
	if len(parts) != 7 && len(parts) != 8 {
		return false
	}
	if strings.Join(parts[:6], "/") != "/api/core/v1/automation/resources" || !validID(parts[6]) {
		return false
	}
	return (r.Method == http.MethodGet && len(parts) == 7) || (r.Method == http.MethodPost && len(parts) == 8 && (parts[7] == "heartbeats" || parts[7] == "review-starts" || parts[7] == "device-revocation"))
}

// This identity can only observe its own resource, send heartbeats, and poll
// for an employee-approved single task. It cannot claim business work.
type employeeDeviceBinding struct {
	ID             string    `gorm:"primaryKey;size:32"`
	EmployeeID     string    `gorm:"size:128;not null;index:ix_employee_device_owner"`
	LoginHash      string    `gorm:"size:64;not null"`
	Challenge      string    `gorm:"size:43;not null;uniqueIndex:ux_employee_device_challenge"`
	DeviceName     string    `gorm:"size:240;not null"`
	ResourceID     string    `gorm:"size:32;not null;uniqueIndex:ux_employee_device_resource"`
	Generation     int64     `gorm:"not null"`
	CredentialHash *string   `gorm:"size:64;uniqueIndex:ux_employee_device_credential"`
	RuntimeVersion string    `gorm:"size:32;not null"`
	ApprovedAt     time.Time `gorm:"not null"`
	RedeemBy       time.Time `gorm:"not null"`
	ExpiresAt      time.Time `gorm:"not null;index:ix_employee_device_expiry"`
	RedeemedAt     *time.Time
	Revoked        bool  `gorm:"not null"`
	Revision       int64 `gorm:"not null"`
}

type employeeDeviceApproval struct {
	ExpectedEmployeeID string `json:"expected_employee_id,omitempty"`
	Client             string `json:"client,omitempty"`
	ScheduledReviews   bool   `json:"scheduled_reviews,omitempty"`
	Challenge          string `json:"code_challenge"`
	DeviceName         string `json:"device_name"`
}

func (b employeeDeviceApproval) validate(employeeID string) error {
	// Another tab can replace the login cookie while this approval page is open.
	if b.Client == "chrome" && (b.ExpectedEmployeeID == "" || b.ExpectedEmployeeID != employeeID) {
		return fail("PERMISSION_DENIED", 403)
	}
	if b.Client != "chrome" && (b.Client != "" || b.ExpectedEmployeeID != "" || b.ScheduledReviews) || !validReviewSessionProof(b.Challenge) || !validEmployeeDeviceName(b.DeviceName) {
		return fail("VALIDATION_ERROR", 422)
	}
	return nil
}

type employeeDeviceRedemption struct {
	Client           string `json:"client,omitempty"`
	ScheduledReviews bool   `json:"scheduled_reviews,omitempty"`
	BindingID        string `json:"binding_id,omitempty"`
	Verifier         string `json:"code_verifier"`
	RuntimeVersion   string `json:"runtime_version"`
}

// Only immutable approval metadata is exposed or captured in an operation receipt.
type employeeDeviceBindingView struct {
	Client           string    `json:"client,omitempty"`
	ScheduledReviews bool      `json:"scheduled_reviews,omitempty"`
	BindingID        string    `json:"binding_id"`
	EmployeeID       string    `json:"employee_id"`
	DeviceName       string    `json:"device_name"`
	ResourceID       string    `json:"resource_id"`
	Generation       int64     `json:"resource_generation"`
	ApprovedAt       time.Time `json:"approved_at"`
	RedeemBy         time.Time `json:"redeem_by"`
	ExpiresAt        time.Time `json:"expires_at"`
	Revision         int64     `json:"revision"`
	Revoked          bool      `json:"revoked"`
	Redeemed         bool      `json:"redeemed"`
}

func deviceBindingView(b employeeDeviceBinding) employeeDeviceBindingView {
	return employeeDeviceBindingView{"", false, b.ID, b.EmployeeID, b.DeviceName, b.ResourceID, b.Generation, b.ApprovedAt.UTC(), b.RedeemBy.UTC(), b.ExpiresAt.UTC(), b.Revision, b.Revoked, b.CredentialHash != nil}
}

func validEmployeeDeviceName(s string) bool {
	if !utf8.ValidString(s) || s != strings.TrimSpace(s) || len([]rune(s)) < 1 || len([]rune(s)) > 80 {
		return false
	}
	for _, r := range s {
		if unicode.IsControl(r) || unicode.In(r, unicode.Cf) {
			return false
		}
	}
	return true
}

func (c Config) validateEmployeeDeviceBindings() error {
	if !c.EmployeeDeviceBindings {
		return nil
	}
	if (c.Mode != "production" && c.Mode != "test") || c.PublicOrigin != employeeDeviceOrigin || c.HA == nil || c.HA.DeploymentEnvironment != "sit" || !c.OperationReceipts {
		return errors.New("EMPLOYEE_DEVICE_CONFIGURATION_INVALID")
	}
	return nil
}

func (a *App) registerEmployeeDeviceBindings() {
	if a.Config.EmployeeDeviceBindings || a.Config.PortableReviewSessions {
		a.Auth("GET /api/core/v1/me/device-bindings", a.listEmployeeDevices)
	}
	a.Auth("POST /api/core/v1/automation/resources/{resource_id}/device-revocation", a.revokeChromeDevice)
	a.Auth("POST /api/core/v1/me/device-bindings/approvals", a.approveEmployeeDeviceBinding)
	a.Auth("GET /api/core/v1/me/device-bindings/{binding_id}", a.readEmployeeDeviceBinding)
	a.Mux.HandleFunc("POST /api/core/v1/device-bindings/redeem", a.redeemEmployeeDeviceBinding)
	a.Mux.HandleFunc("POST /api/core/v1/device-bindings/refresh", a.refreshEmployeeDevice)
	a.Mux.HandleFunc("POST /api/core/v1/device-bindings/revocation-status", a.chromeRevocationStatus)
}

func (a *App) listEmployeeDevices(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	// The standalone extension only reads its owner's browser registrations.
	// Dispatch queries still require the separately enabled review service.
	if !a.Config.PortableReviewSessions && (!a.Config.EmployeeDeviceBindings || r.URL.RawQuery != "client=chrome") {
		return nil, fail("RESOURCE_NOT_FOUND", http.StatusNotFound)
	}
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
	if r.URL.RawQuery != "client=chrome" {
		return a.listReviewDevices(tx, r, login)
	}
	rows, err := a.redeemedEmployeeDevices(tx, login.EmployeeID)
	if err != nil {
		return nil, err
	}
	// A registration is visible even while offline. It says nothing about
	// readiness to run a task or authorization for a particular application.
	items := []employeeDeviceBindingView{}
	for _, b := range rows {
		chrome, err := chromeDevice(tx, b)
		if err != nil {
			return nil, err
		}
		if !chrome {
			continue
		}
		if _, err := a.boundDeviceResource(tx, b); err != nil {
			var api *APIError
			if errors.As(err, &api) && api.Status < 500 {
				continue
			}
			return nil, err
		}
		view := deviceBindingView(b)
		view.Client = "chrome"
		view.ScheduledReviews, err = scheduledDevice(tx, b)
		if err != nil {
			return nil, err
		}
		if !view.ScheduledReviews && login.ExpiresAt.Before(view.ExpiresAt) {
			view.ExpiresAt = login.ExpiresAt
		}
		items = append(items, view)
	}
	return Result{Status: http.StatusOK, Headers: map[string]string{"Cache-Control": "no-store"}, Body: map[string]any{"items": items}}, nil
}

func (a *App) redeemedEmployeeDevices(tx *gorm.DB, employeeID string) ([]employeeDeviceBinding, error) {
	if !a.Config.EmployeeDeviceBindings {
		return nil, nil
	}
	var rows []employeeDeviceBinding
	err := tx.Where("employee_id = ? AND revoked = ? AND expires_at > ? AND redeemed_at IS NOT NULL", employeeID, false, now()).Order("approved_at DESC").Find(&rows).Error
	return rows, err
}

func (a *App) boundDeviceResource(tx *gorm.DB, b employeeDeviceBinding) (Resource, error) {
	if !a.Config.EmployeeDeviceBindings || b.CredentialHash == nil || b.RedeemedAt == nil {
		return Resource{}, fail("PERMISSION_DENIED", 403)
	}
	if err := checkEmployeeDeviceLogin(tx, b); err != nil {
		return Resource{}, err
	}
	var res Resource
	if err := authorizationLookup(tx.Take(&res, "id = ?", b.ResourceID).Error, "PERMISSION_DENIED", 403); err != nil {
		return Resource{}, err
	}
	if !deviceBindingResourceMatches(b, res) || res.State == "REVOKED" || res.State == "QUARANTINED" {
		return Resource{}, fail("PERMISSION_DENIED", 403)
	}
	return res, nil
}

func requireBoundDeviceEmployee(tx *gorm.DB, p Principal) error {
	if p.Kind != "employee" || p.EmployeeID == "" {
		return fail("PERMISSION_DENIED", 403)
	}
	if err := checkPrincipalEmployee(tx, p); err != nil {
		return err
	}
	status, err := employeeLoginStatus(tx, p.EmployeeID)
	if err != nil {
		return err
	}
	if status != "BOUND" {
		return fail("EMPLOYEE_BINDING_REQUIRED", 403)
	}
	return nil
}

func (a *App) approveEmployeeDeviceBinding(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	if !a.Config.EmployeeDeviceBindings {
		return nil, fail("EMPLOYEE_DEVICE_BINDINGS_NOT_AVAILABLE", 503)
	}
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
	if err := a.checkCSRF(r, login); err != nil {
		return nil, err
	}
	var b employeeDeviceApproval
	if err := decode(r, &b); err != nil {
		return nil, err
	}
	if err := b.validate(login.EmployeeID); err != nil {
		return nil, err
	}
	return idem(tx, p, r.Header.Get("Idempotency-Key"), "employee-device.approve:"+b.Challenge, b, func() (any, error) {
		var count int64
		if err := tx.Model(&employeeDeviceBinding{}).Where("challenge = ?", b.Challenge).Count(&count).Error; err != nil {
			return nil, err
		}
		if count != 0 {
			return nil, fail("DEVICE_BINDING_CONFLICT", 409)
		}
		at := now().UTC().Truncate(time.Microsecond)
		row := employeeDeviceBinding{ID: newID(), EmployeeID: p.EmployeeID, LoginHash: login.SessionHash, Challenge: b.Challenge, DeviceName: b.DeviceName, ResourceID: newID(), Generation: 1, ApprovedAt: at, RedeemBy: earliestReviewSessionTime(at.Add(employeeDeviceApprovalTTL), login.ExpiresAt), ExpiresAt: login.ExpiresAt, Revision: 1}
		if b.Client == "chrome" {
			if err := lockCurrentApproval(tx, login); err != nil {
				return nil, err
			}
			if b.ScheduledReviews {
				row.ExpiresAt = at.Add(scheduledDeviceTTL)
			}
			receipt := scheduledConsent(row)
			if !b.ScheduledReviews {
				receipt.Owner = chromeDeviceOwner
			}
			if err := tx.Create(&receipt).Error; err != nil {
				return nil, err
			}
		}
		if err := tx.Create(&row).Error; err != nil {
			return nil, err
		}
		details := map[string]any{"binding_id": row.ID, "resource_id": row.ResourceID}
		if b.Client == "chrome" {
			details["scheduled_reviews"] = b.ScheduledReviews
		}
		if err := audit(tx, p, "employee-device.approve", "", "", "success", details); err != nil {
			return nil, err
		}
		view := deviceBindingView(row)
		view.Client = b.Client
		view.ScheduledReviews = b.ScheduledReviews
		return view, nil
	})
}

func (a *App) readEmployeeDeviceBinding(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	if err := requireBoundDeviceEmployee(tx, p); err != nil {
		return nil, err
	}
	if !tx.Migrator().HasTable(&employeeDeviceBinding{}) {
		return nil, fail("RESOURCE_NOT_FOUND", 404)
	}
	var b employeeDeviceBinding
	if err := authorizationLookup(tx.Take(&b, "id = ? AND employee_id = ?", r.PathValue("binding_id"), p.EmployeeID).Error, "RESOURCE_NOT_FOUND", 404); err != nil {
		return nil, err
	}
	view := deviceBindingView(b)
	chrome, e := chromeDevice(tx, b)
	if e != nil {
		return nil, e
	}
	if chrome {
		view.Client = "chrome"
	}
	enabled, err := scheduledDevice(tx, b)
	view.ScheduledReviews = enabled
	return view, err
}

func checkEmployeeDeviceLogin(tx *gorm.DB, b employeeDeviceBinding) error {
	if b.Revoked || !b.ExpiresAt.After(now()) {
		return fail("UNAUTHENTICATED", 401)
	}
	if err := requireBoundDeviceEmployee(tx, Principal{Kind: "employee", Subject: b.EmployeeID, EmployeeID: b.EmployeeID}); err != nil {
		return err
	}
	var login LoginSession
	enabled, err := scheduledDevice(tx, b)
	if err != nil {
		return err
	}
	err = tx.Take(&login, "session_hash = ? AND employee_id = ?", b.LoginHash, b.EmployeeID).Error
	if enabled && b.RedeemedAt != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil
		}
		if err != nil {
			return err
		}
		if !login.Active || login.Revoked {
			return fail("UNAUTHENTICATED", 401)
		}
		return nil
	}
	if err := authorizationLookup(err, "UNAUTHENTICATED", 401); err != nil {
		return err
	}
	if !login.Active || login.Revoked || !login.ExpiresAt.After(now()) || (!enabled && b.ExpiresAt.After(login.ExpiresAt)) {
		return fail("UNAUTHENTICATED", 401)
	}
	return nil
}

func (a *App) employeeDeviceBearer(b employeeDeviceBinding, verifier string) (string, error) {
	sign, _, err := haKeys(a.Config, a.Vault)
	if err != nil {
		return "", err
	}
	mac := hmac.New(sha256.New, sign)
	_, _ = mac.Write([]byte("ops-core/employee-device/v1\x00" + b.ID + "\x00" + verifier))
	return employeeDeviceBearerPrefix + b.ID + "." + base64.RawURLEncoding.EncodeToString(mac.Sum(nil)), nil
}

func (a *App) redeemEmployeeDeviceBinding(w http.ResponseWriter, r *http.Request) {
	if !a.Config.EmployeeDeviceBindings {
		a.error(w, fail("EMPLOYEE_DEVICE_BINDINGS_NOT_AVAILABLE", 503))
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 4096)
	var input employeeDeviceRedemption
	if err := decode(r, &input); err != nil {
		a.error(w, err)
		return
	}
	if (input.BindingID != "" && !validID(input.BindingID)) || !validReviewSessionProof(input.Verifier) || !stableVersion(input.RuntimeVersion) {
		a.error(w, fail("VALIDATION_ERROR", 422))
		return
	}
	var b employeeDeviceBinding
	var bearer string
	err := coreTransaction(a.DB.WithContext(r.Context()), func(tx *gorm.DB) error {
		query := lock(tx).Where("challenge = ?", reviewProofDigest(input.Verifier))
		if input.BindingID != "" {
			query = query.Where("id = ?", input.BindingID)
		}
		if err := authorizationLookup(query.Take(&b).Error, "DEVICE_BINDING_NOT_READY", 404); err != nil {
			return err
		}
		if subtle.ConstantTimeCompare([]byte(b.Challenge), []byte(reviewProofDigest(input.Verifier))) != 1 {
			return fail("UNAUTHENTICATED", 401)
		}
		if err := checkEmployeeDeviceLogin(tx, b); err != nil {
			return err
		}
		chrome, err := chromeDevice(tx, b)
		if err != nil {
			return err
		}
		if (chrome && input.Client != "chrome") || (!chrome && input.Client != "") {
			return fail("UNAUTHENTICATED", 401)
		}
		bearer, err = a.employeeDeviceBearer(b, input.Verifier)
		if err != nil {
			return err
		}
		enabled, err := scheduledDevice(tx, b)
		if err != nil {
			return err
		}
		if enabled {
			if !input.ScheduledReviews {
				return fail("UNAUTHENTICATED", 401)
			}
			bearer = deviceRefreshPrefix + strings.TrimPrefix(bearer, employeeDeviceBearerPrefix)
		}
		fingerprint := textHash(bearer)
		if b.CredentialHash != nil {
			if subtle.ConstantTimeCompare([]byte(*b.CredentialHash), []byte(fingerprint)) != 1 || b.RuntimeVersion != input.RuntimeVersion {
				return fail("DEVICE_BINDING_CONFLICT", 409)
			}
			var resource Resource
			if err := tx.Take(&resource, "id = ?", b.ResourceID).Error; err != nil {
				return err
			}
			if !deviceBindingResourceMatches(b, resource) || resource.State == "REVOKED" || resource.State == "QUARANTINED" {
				return fail("UNAUTHENTICATED", 401)
			}
			return nil
		}
		if !b.RedeemBy.After(now()) {
			return fail("DEVICE_BINDING_APPROVAL_EXPIRED", 410)
		}
		resource := Resource{ID: b.ResourceID, OwnerSubject: b.EmployeeID, EmployeeID: b.EmployeeID, Kind: "EMPLOYEE_AGENT", Generation: b.Generation, RuntimeVersion: input.RuntimeVersion, Capabilities: []string{"device.heartbeat", "device.status"}, State: "REGISTERED", Revision: 1}
		if err := tx.Create(&resource).Error; err != nil {
			return err
		}
		at := now().UTC().Truncate(time.Microsecond)
		b.CredentialHash = &fingerprint
		b.RuntimeVersion = input.RuntimeVersion
		b.RedeemedAt = &at
		b.Revision++
		if err := tx.Save(&b).Error; err != nil {
			return err
		}
		return audit(tx, Principal{Kind: "employee", Subject: b.EmployeeID, EmployeeID: b.EmployeeID}, "employee-device.redeem", "", "", "success", map[string]any{"binding_id": b.ID, "resource_id": b.ResourceID, "runtime_version": b.RuntimeVersion})
	})
	if err != nil {
		a.error(w, err)
		return
	}
	w.Header().Set("X-Device-Time", now().UTC().Format(time.RFC3339Nano))
	a.respond(w, map[string]any{"device_bearer": bearer, "resource_id": b.ResourceID, "resource_generation": b.Generation, "employee_id": b.EmployeeID, "expires_at": b.ExpiresAt.UTC(), "origin": employeeDeviceOrigin})
}

func deviceBindingResourceMatches(b employeeDeviceBinding, r Resource) bool {
	return r.ID == b.ResourceID && r.Generation == b.Generation && r.EmployeeID == b.EmployeeID && r.OwnerSubject == b.EmployeeID && r.Kind == "EMPLOYEE_AGENT" && r.RuntimeVersion == b.RuntimeVersion && len(r.Capabilities) == 2 && contains(r.Capabilities, "device.status") && contains(r.Capabilities, "device.heartbeat")
}

func (a *App) employeeDevicePrincipal(tx *gorm.DB, r *http.Request, pattern, bearer string) (Principal, error) {
	if !a.Config.EmployeeDeviceBindings {
		return Principal{}, fail("UNAUTHENTICATED", 401)
	}
	if pattern != chromeDeviceRevocation && pattern != reviewStartPollPattern && pattern != "GET /api/core/v1/automation/resources/{resource_id}" && pattern != "POST /api/core/v1/automation/resources/{resource_id}/heartbeats" {
		return Principal{}, fail("UNAUTHENTICATED", 401)
	}
	token := strings.TrimPrefix(bearer, employeeDeviceBearerPrefix)
	id, proof, ok := strings.Cut(token, ".")
	if !ok || len(id) != 32 || !validID(id) || len(proof) > 64 {
		return Principal{}, fail("UNAUTHENTICATED", 401)
	}
	var b employeeDeviceBinding
	if err := authorizationLookup(tx.Take(&b, "id = ?", id).Error, "UNAUTHENTICATED", 401); err != nil {
		return Principal{}, err
	}
	if err := a.validDeviceAccess(tx, b, bearer, proof); err != nil {
		return Principal{}, err
	}
	if r.PathValue("resource_id") != b.ResourceID {
		return Principal{}, fail("RESOURCE_NOT_FOUND", 404)
	}
	if err := checkEmployeeDeviceLogin(tx, b); err != nil {
		return Principal{}, err
	}
	var resource Resource
	if err := tx.Take(&resource, "id = ?", b.ResourceID).Error; err != nil {
		return Principal{}, err
	}
	if !deviceBindingResourceMatches(b, resource) || resource.State == "REVOKED" || resource.State == "QUARANTINED" {
		return Principal{}, fail("UNAUTHENTICATED", 401)
	}
	scopes := map[string]bool{"device.heartbeat": true, "device.status": true}
	if pattern == chromeDeviceRevocation || pattern == reviewStartPollPattern {
		chrome, err := chromeDevice(tx, b)
		if err != nil {
			return Principal{}, err
		}
		if chrome {
			if pattern == reviewStartPollPattern {
				scopes["device.chrome"] = true
			} else {
				scopes["device.revoke"] = true
			}
		}
	}
	return Principal{Kind: "resource", Subject: b.ResourceID, EmployeeID: b.EmployeeID, ResourceID: b.ResourceID, ResourceGeneration: b.Generation, Scopes: scopes}, nil
}
