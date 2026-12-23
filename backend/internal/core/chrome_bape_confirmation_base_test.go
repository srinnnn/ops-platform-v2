//go:build baseplatform

package core

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"strings"
	"testing"
	"time"

	"gorm.io/gorm"
)

func TestChromeBapeOriginalConfirmation(t *testing.T) {
	c, in, verifier := expiredChromeBapeRegistration(t, false)
	// SQLite ignores FOR UPDATE. PostgreSQL rejects it on an aggregate.
	recoveryOK(t, c.a.DB.Callback().Query().Before("gorm:query").Register("test:closure-lock", func(q *gorm.DB) {
		if _, ok := q.Statement.Clauses["FOR"]; !ok {
			return
		}
		if strings.Contains(strings.ToLower(fmt.Sprint(q.Statement.Clauses["SELECT"].Expression)), "count(") {
			t.Fatal("aggregate query cannot lock rows")
		}
	}))
	path := "/automation/review-recovery/" + in.ExecutionID
	get := func(login string) map[string]any {
		t.Helper()
		return c.send(t, "GET", path+"?brand_id="+c.brand, login, "", nil, 200)
	}
	before := get(c.login)
	challenge, ok := before["device_confirmation"].(map[string]any)
	if !ok || challenge["phase"] != "REQUIRED" || before["can_unlock"] != false || before["store_held"] != true {
		t.Fatal("expected original computer confirmation, not direct unlock", before)
	}
	sign := func(token, job, challenge string) bapeDeviceConfirmation {
		mac := hmac.New(sha256.New, []byte(textHash(token)))
		mac.Write([]byte("ops-core/bape-close/v1\n" + challenge + "\n" + reviewProofDigest(job)))
		return bapeDeviceConfirmation{Challenge: challenge, Proof: hex.EncodeToString(mac.Sum(nil))}
	}
	req := map[string]any{"brand_id": c.brand, "task_id": in.TaskID, "action": "UNLOCK", "expected_revision": before["revision"], "idempotency_key": "bape-closure-" + in.ExecutionID}
	ch := challenge["challenge"].(string)
	c.send(t, "POST", path, c.login, "", req, 409)
	for _, wrong := range []bapeDeviceConfirmation{sign(newID(), verifier, ch), sign(c.token, newID(), ch), sign(c.token, verifier, textHash("expired"))} {
		req["device_confirmation"] = wrong
		c.send(t, "POST", path, c.login, "", req, 409)
	}
	req["device_confirmation"] = sign(c.token, verifier, ch)
	other := companyMonitorAdmin(t, c.a, "synthetic-csrf")
	if get(other)["device_confirmation"] != nil {
		t.Fatal("disclosed owner confirmation to another admin")
	}
	c.send(t, "POST", path, other, "", req, 409)
	fresh := portableTestProof(t)
	recoveryOK(t, c.a.DB.Create(&LoginSession{SessionHash: textHash(fresh), CSRFHash: textHash("synthetic-csrf"), EmployeeID: c.binding.EmployeeID, Active: true, ExpiresAt: now().Add(time.Hour)}).Error)
	c.send(t, "POST", path, fresh, "", req, 409)
	for _, tc := range []struct {
		model             any
		field, id, change string
		bad, old          any
	}{
		{&employeeDeviceBinding{}, "id", c.binding.ID, "revoked", true, false},
		{&LoginSession{}, "session_hash", c.binding.LoginHash, "revoked", true, false},
		{&LoginSession{}, "session_hash", c.binding.LoginHash, "active", false, true},
		{&reviewSessionGrant{}, "execution_id", in.ExecutionID, "login_hash", textHash(fresh), c.binding.LoginHash},
		{&Resource{}, "id", c.binding.ResourceID, "state", "QUARANTINED", "READY"},
		{&Resource{}, "id", c.binding.ResourceID, "state", "UNKNOWN", "READY"},
		{&reviewSessionGrant{}, "execution_id", in.ExecutionID, "expires_at", now().Add(time.Minute), c.binding.ExpiresAt},
	} {
		mrUpdate(t, c.a, tc.model, tc.field+" = ?", tc.id, map[string]any{tc.change: tc.bad})
		if get(c.login)["device_confirmation"] != nil {
			t.Fatal("should hide confirmation on change", tc.change)
		}
		c.send(t, "POST", path, c.login, "", req, 409)
		mrUpdate(t, c.a, tc.model, tc.field+" = ?", tc.id, map[string]any{tc.change: tc.old})
	}
	c.checkAccount(t, in.ExecutionID)
	mrUpdate(t, c.a, &employeeDeviceBinding{}, "id = ?", c.binding.ID, map[string]any{"generation": 2})
	c.send(t, "GET", path+"?brand_id="+c.brand, c.login, "", nil, 403)
	c.send(t, "POST", path, c.login, "", req, 403)
	mrUpdate(t, c.a, &employeeDeviceBinding{}, "id = ?", c.binding.ID, map[string]any{"generation": 1})
	c.send(t, "POST", c.path, "", c.token, bapeStatusRequest(in, verifier), 401)
	for _, version := range []string{"0.2.7", "0.2.8"} {
		mrUpdate(t, c.a, &employeeDeviceBinding{}, "id = ?", c.binding.ID, map[string]any{"runtime_version": version})
		mrUpdate(t, c.a, &Resource{}, "id = ?", c.binding.ResourceID, map[string]any{"runtime_version": version})
		if version != "0.2.8" {
			if get(c.login)["device_confirmation"] != nil {
				t.Fatal("different original version")
			}
			c.send(t, "POST", path, c.login, "", req, 409)
		}
	}
	var old LoginSession
	recoveryOK(t, c.a.DB.Take(&old, "session_hash = ?", c.binding.LoginHash).Error)
	mrUpdate(t, c.a, &LoginSession{}, "session_hash = ?", old.SessionHash, map[string]any{"revoked": true, "active": false})
	recoveryOK(t, c.a.DB.Delete(&LoginSession{}, "session_hash = ?", c.binding.LoginHash).Error)
	if get(c.login)["device_confirmation"] != nil {
		t.Fatal("purged original login is not evidence of natural expiry")
	}
	c.send(t, "POST", path, c.login, "", req, 409)
	c.checkAccount(t, in.ExecutionID)
	recoveryOK(t, c.a.DB.Create(&old).Error)
	req["device_confirmation"] = sign(c.token, verifier, get(c.login)["device_confirmation"].(map[string]any)["challenge"].(string))
	for range 2 {
		c.send(t, "POST", path, c.login, "", req, 200)
	}
	after := get(fresh)
	receipt, ok := after["device_confirmation"].(map[string]any)
	if !ok || receipt["phase"] != "RECEIVED" || receipt["challenge"] == ch || after["closure_received"] != true || after["state"] != "FAILED" || after["store_held"] != false {
		t.Fatal("missing verified receipt", after)
	}
	req["idempotency_key"] = newID()
	c.send(t, "POST", path, c.login, "", req, 409)
	c.send(t, "POST", c.path, "", c.token, bapeStatusRequest(in, verifier), 401)
	mrUpdate(t, c.a, &IdempotencyRecord{}, "key_hash = ?", reviewSourceKeyFor(reviewFreezeWriteScope, in.ExecutionID), map[string]any{"response": "{}"})
	if get(c.login)["device_confirmation"] != nil {
		t.Fatal("accepted mismatched freeze")
	}
}
