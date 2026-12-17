package core

import (
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"

	"gorm.io/gorm"
)

const scheduledDeviceTTL = 30 * 24 * time.Hour
const deviceAccessTTL = 15 * time.Minute
const scheduledPickupWindow = 30 * time.Minute
const deviceRefreshPrefix = "opsr."
const scheduledOwner = "employee-device.schedule.v1"

// This immutable consent is separate from the browser session, which is purged
// on natural expiry. Neither the lifetime nor a client version grants consent.
func scheduledConsent(b employeeDeviceBinding) IdempotencyRecord {
	return IdempotencyRecord{
		KeyHash: digest([]string{scheduledOwner, b.ID}), Owner: scheduledOwner, Response: b.ID,
		RequestHash: digest([]any{b.EmployeeID, b.LoginHash, b.ResourceID, b.Generation, b.ApprovedAt.UTC(), b.ExpiresAt.UTC()}),
		CreatedAt:   b.ApprovedAt,
	}
}

func scheduledDevice(tx *gorm.DB, b employeeDeviceBinding) (bool, error) {
	if !b.ExpiresAt.Equal(b.ApprovedAt.Add(scheduledDeviceTTL)) {
		return false, nil
	}
	expected := scheduledConsent(b)
	var got IdempotencyRecord
	err := tx.Take(&got, "key_hash = ?", expected.KeyHash).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if got.Owner == chromeDeviceOwner {
		return false, nil
	}
	if got.Owner != expected.Owner || got.Response != b.ID || got.RequestHash != expected.RequestHash {
		return false, fail("UNAUTHENTICATED", 401)
	}
	return true, nil
}

func revokeScheduledDevices(tx *gorm.DB, employee string) error {
	// Logout also invalidates dormant enrollments when device access is disabled.
	// Only installations predating the device migration have no bindings to revoke.
	var installed int64
	if err := tx.Model(&SchemaMigration{}).Where("version = ?", employeeDeviceBindingSchema).Count(&installed).Error; err != nil || installed == 0 {
		return err
	}
	ids := tx.Model(&IdempotencyRecord{}).Select("response").Where("owner = ?", scheduledOwner)
	return tx.Model(&employeeDeviceBinding{}).Where("employee_id = ? AND revoked = ? AND id IN (?)", employee, false, ids).
		Updates(map[string]any{"revoked": true, "revision": gorm.Expr("revision + 1")}).Error
}

// Sign only an opaque, short-lived resource credential. The durable verifier
// can never be used on the resource, task or lease routes.
func (a *App) deviceAccess(b employeeDeviceBinding, until int64) (string, error) {
	sign, _, err := haKeys(a.Config, a.Vault)
	if err != nil {
		return "", err
	}
	prefix := employeeDeviceBearerPrefix + b.ID + "." + strconv.FormatInt(until, 10) + "."
	mac := hmac.New(sha256.New, sign)
	mac.Write([]byte("ops-core/device-access/v1\x00" + prefix + *b.CredentialHash + "\x00" + b.ResourceID + "\x00" + strconv.FormatInt(b.Generation, 10)))
	return prefix + base64.RawURLEncoding.EncodeToString(mac.Sum(nil)), nil
}

func (a *App) validDeviceAccess(tx *gorm.DB, b employeeDeviceBinding, bearer, proof string) error {
	deny := fail("UNAUTHENTICATED", 401)
	if b.CredentialHash == nil {
		return deny
	}
	enabled, err := scheduledDevice(tx, b)
	if err != nil {
		return err
	}
	if !enabled {
		if !validReviewSessionProof(proof) || subtle.ConstantTimeCompare([]byte(*b.CredentialHash), []byte(textHash(bearer))) != 1 {
			return deny
		}
		return nil
	}
	expiry, sig, ok := strings.Cut(proof, ".")
	until, err := strconv.ParseInt(expiry, 10, 64)
	at := now()
	if !ok || err != nil || !validReviewSessionProof(sig) || until <= at.Unix() || until > at.Add(deviceAccessTTL).Unix() || until > b.ExpiresAt.Unix() {
		return deny
	}
	expected, err := a.deviceAccess(b, until)
	if err != nil {
		return err
	}
	if !hmac.Equal([]byte(expected), []byte(bearer)) {
		return deny
	}
	return nil
}

func (a *App) refreshEmployeeDevice(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	var input struct {
		Token string `json:"refresh_token"`
	}
	r.Body = http.MaxBytesReader(w, r.Body, 4096)
	deny := fail("UNAUTHENTICATED", 401)
	if !a.Config.EmployeeDeviceBindings || r.Header.Get("Authorization") != "" || decode(r, &input) != nil || !strings.HasPrefix(input.Token, deviceRefreshPrefix) {
		a.error(w, deny)
		return
	}
	id, proof, ok := strings.Cut(strings.TrimPrefix(input.Token, deviceRefreshPrefix), ".")
	if !ok || len(id) != 32 || !validID(id) || !validReviewSessionProof(proof) {
		a.error(w, deny)
		return
	}
	var access string
	var expires time.Time
	err := coreTransaction(a.DB.WithContext(r.Context()), func(tx *gorm.DB) error {
		var b employeeDeviceBinding
		if err := authorizationLookup(lock(tx).Take(&b, "id = ?", id).Error, "UNAUTHENTICATED", 401); err != nil {
			return err
		}
		if b.CredentialHash == nil || !hmac.Equal([]byte(*b.CredentialHash), []byte(textHash(input.Token))) {
			return deny
		}
		enabled, err := scheduledDevice(tx, b)
		if err != nil {
			return err
		}
		if !enabled {
			return deny
		}
		if err := a.activeReviewDevice(tx, b, false); err != nil {
			return err
		}
		expires = earliestReviewSessionTime(now().Add(deviceAccessTTL), b.ExpiresAt).UTC().Truncate(time.Second)
		if !expires.After(now()) {
			return deny
		}
		access, err = a.deviceAccess(b, expires.Unix())
		if err != nil {
			return err
		}
		return audit(tx, Principal{Kind: "employee", Subject: b.EmployeeID, EmployeeID: b.EmployeeID}, "employee-device.refresh", "", "", "success", map[string]any{"binding_id": b.ID, "expires_at": expires})
	})
	if err != nil {
		a.error(w, err)
		return
	}
	w.Header().Set("X-Device-Time", now().UTC().Format(time.RFC3339Nano))
	a.respond(w, map[string]any{"device_bearer": access, "expires_at": expires})
}

// Before claim, the scheduled execution may start only once, on the approved
// computer and within the catch-up window. Running work keeps its own deadline.
func checkScheduledStart(tx *gorm.DB, g reviewSessionGrant, in reviewStart) error {
	b, err := assignedReviewDevice(tx, g)
	if err != nil {
		return err
	}
	allowed, err := scheduledDevice(tx, b)
	if err != nil {
		return err
	}
	if !allowed || !in.ScheduledReviews || g.ExpiresAt.After(b.ExpiresAt) {
		return fail("UNAUTHENTICATED", 401)
	}
	if err := checkEmployeeDeviceLogin(tx, b); err != nil {
		return err
	}
	var s reviewSchedule
	if err := authorizationLookup(tx.Take(&s, "execution_id = ? AND task_id = ? AND employee_id = ? AND brand_id = ? AND application_id = ?", g.ExecutionID, g.TaskID, g.EmployeeID, g.BrandID, g.ApplicationID).Error, "UNAUTHENTICATED", 401); err != nil {
		return err
	}
	if (in.ChromeRapidoCoupon && !matchingChromeDue(in, s.DueAt)) || s.Status != "DISPATCHED" && s.Status != "SCHEDULED" {
		return fail("UNAUTHENTICATED", 401)
	}
	var ex Execution
	if err := tx.Take(&ex, "id = ?", g.ExecutionID).Error; err != nil {
		return err
	}
	if scheduledPickupExpired(s, ex, now()) {
		return fail("REVIEW_START_WINDOW_EXPIRED", 401)
	}
	if ex.State == "QUEUED" && (s.Status != "DISPATCHED" || now().Before(s.DueAt)) {
		return fail("UNAUTHENTICATED", 401)
	}
	return nil
}

func lockCurrentApproval(tx *gorm.DB, login LoginSession) error {
	var current LoginSession
	if err := authorizationLookup(lock(tx).Take(&current, "session_hash = ? AND employee_id = ?", login.SessionHash, login.EmployeeID).Error, "UNAUTHENTICATED", 401); err != nil {
		return err
	}
	if !current.Active || current.Revoked || !current.ExpiresAt.After(now()) {
		return fail("UNAUTHENTICATED", 401)
	}
	return nil
}

const chromeDeviceOwner = "employee-device.chrome.v1"
const chromeDeviceRevocation = "POST /api/core/v1/automation/resources/{resource_id}/device-revocation"

func chromeDevice(tx *gorm.DB, b employeeDeviceBinding) (bool, error) {
	var record IdempotencyRecord
	expected := scheduledConsent(b)
	err := tx.Take(&record, "key_hash = ?", expected.KeyHash).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if (record.Owner != chromeDeviceOwner && record.Owner != scheduledOwner) || record.Response != b.ID || record.RequestHash != expected.RequestHash {
		return false, fail("UNAUTHENTICATED", 401)
	}
	return true, nil
}

func (a *App) revokeChromeDevice(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	if p.Kind != "resource" || !p.Scopes["device.revoke"] || p.ResourceID != r.PathValue("resource_id") {
		return nil, fail("PERMISSION_DENIED", 403)
	}
	var body struct {
		Generation int64 `json:"resource_generation"`
	}
	if err := decode(r, &body); err != nil {
		return nil, err
	}
	if body.Generation != p.ResourceGeneration {
		return nil, fail("PERMISSION_DENIED", 403)
	}
	result := tx.Model(&employeeDeviceBinding{}).Where("resource_id = ? AND generation = ? AND employee_id = ? AND revoked = ?", p.ResourceID, p.ResourceGeneration, p.EmployeeID, false).Updates(map[string]any{"revoked": true, "revision": gorm.Expr("revision + 1")})
	if result.Error != nil {
		return nil, result.Error
	}
	if result.RowsAffected != 1 {
		return nil, fail("UNAUTHENTICATED", 401)
	}
	if err := audit(tx, p, "employee-device.revoke", "", "", "success", map[string]any{"resource_id": p.ResourceID}); err != nil {
		return nil, err
	}
	return reviewStartResponse(map[string]bool{"revoked": true}), nil
}

// Lost revoke responses are reconciled with the original enrollment proof.
// It is valid only for this yes/no lookup, including after access is revoked.
func (a *App) chromeRevocationStatus(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	var input struct {
		Token string `json:"registration_token"`
	}
	r.Body = http.MaxBytesReader(w, r.Body, 4096)
	deny := fail("UNAUTHENTICATED", 401)
	if !a.Config.EmployeeDeviceBindings || r.Header.Get("Authorization") != "" || decode(r, &input) != nil || len(input.Token) > 128 {
		a.error(w, deny)
		return
	}
	var b employeeDeviceBinding
	db := a.DB.WithContext(r.Context())
	if err := authorizationLookup(db.Take(&b, "credential_hash = ?", textHash(input.Token)).Error, "UNAUTHENTICATED", 401); err != nil {
		a.error(w, err)
		return
	}
	chrome, err := chromeDevice(db, b)
	if err != nil {
		a.error(w, err)
		return
	}
	if !chrome {
		a.error(w, deny)
		return
	}
	a.respond(w, map[string]bool{"revoked": b.Revoked})
}

func scheduledPickupExpired(s reviewSchedule, ex Execution, at time.Time) bool {
	return ex.ResourceID == "" && !at.Before(s.DueAt.Add(scheduledPickupWindow))
}
