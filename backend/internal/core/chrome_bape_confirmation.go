package core

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"

	"gorm.io/gorm"
)

// Only the approved Shanghai incident (SHA-256 of task/execution). A new
// assignment, even on the same computer and shop, cannot use this exception.
const bapeClosureIncident = "c66de7ea02ca183e2bbb1ac9508d38be87c3edd6020fe901525c486a93fd7468"
const bapeClosurePurpose = "ops-core/bape-close/v1"

type bapeDeviceConfirmation struct {
	Challenge     string `json:"challenge"`
	Proof         string `json:"proof"`
	CodeChallenge string `json:"code_challenge,omitempty"`
}

type bapeOriginalBrowser struct {
	device employeeDeviceBinding
	grant  reviewSessionGrant
}

// The expired binding is evidence of possession only. This path never
// authenticates a resource, renews an approval or returns a device token.
func (a *App) originalBapeBrowser(tx *gorm.DB, g reviewSessionGrant, in reviewStart, out *bapeOriginalBrowser) bool {
	if a.Config.Mode != "test" && (!a.shanghaiPortalConfigured() || textHash(g.TaskID+"/"+g.ExecutionID) != bapeClosureIncident) {
		return false
	}
	return a.expiredBapeBrowser(tx, g, in, "0.2.8", out)
}

func (a *App) expiredBapeBrowser(tx *gorm.DB, g reviewSessionGrant, in reviewStart, version string, out *bapeOriginalBrowser) bool {
	if !a.Config.EmployeeDeviceBindings || !a.reviewStartScopeEnabled(g.BrandID, g.ApplicationID) ||
		!readExpiredBapeBrowser(tx, g, in, version, out) {
		return false
	}
	// Lock permission rows, never the aggregate used to exclude scheduled jobs.
	return a.allowChromeReview(lock(tx).Session(&gorm.Session{}), out.device.EmployeeID, in.BrandID, in.ApplicationID) == nil &&
		a.checkChromeStart(tx, out.device, in) == nil
}

// The SIT source transition can verify the immutable registration history
// without starting an application or granting any runtime permissions.
func readExpiredBapeBrowser(tx *gorm.DB, g reviewSessionGrant, in reviewStart, version string, out *bapeOriginalBrowser) bool {
	if out == nil {
		return false
	}
	b, err := readAssignedDevice(lock(tx), g, in)
	if err != nil || b.Revoked || b.CredentialHash == nil || !validSHA256(*b.CredentialHash) || b.RedeemedAt == nil ||
		b.ApprovedAt.IsZero() || b.RedeemedAt.Before(b.ApprovedAt) || !b.RedeemedAt.Before(b.ExpiresAt) ||
		b.ExpiresAt.After(now()) || g.ExpiresAt.After(b.ExpiresAt) || !validSHA256(b.LoginHash) || g.LoginHash != b.LoginHash ||
		b.RuntimeVersion != version || b.Revision < 2 || b.Generation < 1 {
		return false
	}
	var consent IdempotencyRecord
	expected := scheduledConsent(b)
	if lock(tx).Take(&consent, "key_hash = ?", expected.KeyHash).Error != nil || consent.Owner != chromeDeviceOwner ||
		consent.Response != b.ID || consent.RequestHash != expected.RequestHash {
		return false
	}
	// Cleanup removes revoked and naturally expired logins alike. A missing
	// row cannot establish how the original authorization ended.
	var old LoginSession
	if lock(tx).Take(&old, "session_hash = ?", b.LoginHash).Error != nil ||
		!old.Active || old.Revoked || old.EmployeeID != b.EmployeeID || !old.ExpiresAt.Equal(b.ExpiresAt) {
		return false
	}
	var device Resource
	if lock(tx).Take(&device, "id = ?", b.ResourceID).Error != nil || !deviceBindingResourceMatches(b, device) ||
		(device.State != "READY" && device.State != "OFFLINE") ||
		requireBoundDeviceEmployee(tx, Principal{Kind: "employee", EmployeeID: b.EmployeeID, Subject: b.EmployeeID}) != nil {
		return false
	}
	*out = bapeOriginalBrowser{device: b, grant: g}
	return true
}

func (o bapeOriginalBrowser) identity() string {
	b, g := o.device, o.grant
	return digest([]any{b.ID, b.Generation, b.Revision, b.ResourceID, b.ExpiresAt.UTC(), g.EmployeeID, g.BrandID, g.ApplicationID, g.TaskID, g.ExecutionID, g.ResourceID, g.Challenge})
}

func (o bapeOriginalBrowser) challenge(s LoginSession, phase string, e *bapeExpiryEvidence) string {
	return digest([]any{bapeClosurePurpose, s.SessionHash, s.EmployeeID, phase, o.identity(), e, now().Unix() / 120})
}

func (o bapeOriginalBrowser) confirmed(s LoginSession, e *bapeExpiryEvidence, c *bapeDeviceConfirmation) bool {
	if c == nil || c.CodeChallenge != "" || e == nil || o.device.CredentialHash == nil || !s.ExpiresAt.After(now()) || s.SessionHash == o.device.LoginHash ||
		o.device.EmployeeID != s.EmployeeID || c.Challenge != o.challenge(s, "REQUIRED", e) || !validSHA256(c.Proof) {
		return false
	}
	mac := hmac.New(sha256.New, []byte(*o.device.CredentialHash))
	mac.Write([]byte(bapeClosurePurpose + "\n" + c.Challenge + "\n" + o.grant.Challenge))
	return hmac.Equal([]byte(c.Proof), []byte(hex.EncodeToString(mac.Sum(nil))))
}
