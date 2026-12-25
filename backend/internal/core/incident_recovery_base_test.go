//go:build baseplatform

package core

import (
	"bytes"
	"crypto"
	"crypto/ed25519"
	"crypto/sha512"
	"encoding/hex"
	"github.com/srinnnn/ops-core/internal/stopproof"
	"strings"
	"testing"
	"time"
)

func TestRecoverFrozenPRIMARY(t *testing.T) {
	f := newRecoveryFixture(t, "11111111111111111111111111111111")
	db := f.a.DB
	f.a.ReviewRecoveryVerifier = nil
	recoveryOK(t, db.Model(&Execution{}).Where("id=?", f.ex.ID).Update("state", "OUTCOME_UNKNOWN").Error)
	recoveryOK(t, db.Model(&Resource{}).Where("id=?", f.ex.ResourceID).Update("state", "QUARANTINED").Error)
	recoveryOK(t, db.Model(&serviceTaskBinding{}).Where("execution_id=?", f.ex.ID).Update("expires_at", now().Add(5*24*time.Hour)).Error)
	stop := ed25519.NewKeyFromSeed(bytes.Repeat([]byte{7}, 32))
	secret := "v1:broken:" + f.ex.ID + ":" + hex.EncodeToString(stop.Public().(ed25519.PublicKey)) + ":" + strings.Repeat("08", 32)
	freeze := map[string]any{"action": "freeze", "expected_revision": f.ex.Revision, "idempotency_key": newID()}
	t.Setenv(incidentEnv(), secret)
	f.send(t, "POST", f.path, f.login, "", freeze, 403)
	f.send(t, "POST", f.path, f.admin, "", freeze, 503)
	recoveryOK(t, db.Model(&Employee{}).Where("id=?", "user").Update("superadmin", true).Error)
	t.Setenv(incidentEnv(), strings.Replace(secret, "broken", "other", 1))
	f.send(t, "POST", f.path, f.login, "", freeze, 503)
	t.Setenv(incidentEnv(), secret)
	recoveryOK(t, db.Model(&Execution{}).Where("id=?", f.ex.ID).Update("result_ref", "late").Error)
	f.send(t, "POST", f.path, f.login, "", freeze, 409)
	var b serviceTaskBinding
	recoveryOK(t, db.Take(&b, "execution_id=?", f.ex.ID).Error)
	if !b.ExpiresAt.After(now()) {
		t.Fatal("failed freeze mutated binding")
	}
	recoveryOK(t, db.Model(&Execution{}).Where("id=?", f.ex.ID).Update("result_ref", "").Error)
	for i := 0; i < 2; i++ {
		f.send(t, "POST", f.path, f.login, "", freeze, 200)
	}
	recoveryOK(t, db.Take(&b, "execution_id=?", f.ex.ID).Error)
	if b.ExpiresAt.After(now()) || b.Revoked {
		t.Fatal("wrong binding")
	}
	var account AccountLock
	recoveryOK(t, db.Take(&account, "account_ref=?", f.ex.AccountRef).Error)
	if account.ExecutionID != f.ex.ID {
		t.Fatal("premature release")
	}
	x := f.send(t, "GET", f.path+"?witness=stop", f.login, "", nil, 200)
	h, err := hex.DecodeString(x["stop_digest"].(string))
	recoveryOK(t, err)
	last, err := time.Parse(time.RFC3339Nano, x["last_seen"].(string))
	recoveryOK(t, err)
	obs, err := time.Parse(time.RFC3339Nano, x["observed_at"].(string))
	recoveryOK(t, err)
	bound := sha512.Sum512(stopproof.BoundMessage("broken", f.ex.ID, last, obs, h))
	sig, err := stop.Sign(nil, bound[:], &ed25519.Options{Hash: crypto.SHA512, Context: "ops.primary.stop.v1"})
	recoveryOK(t, err)
	in := map[string]any{"action": "verify", "observed_at": x["observed_at"], "stop_signature": strings.Repeat("00", 64), "idempotency_key": newID(), "expected_revision": f.ex.Revision}
	f.send(t, "POST", f.path, f.login, "", in, 422)
	wrong := sha512.Sum512(stopproof.BoundMessage("broken", f.ex.ID, last.Add(-time.Hour), obs, h))
	bad, err := stop.Sign(nil, wrong[:], &ed25519.Options{Hash: crypto.SHA512, Context: "ops.primary.stop.v1"})
	recoveryOK(t, err)
	in["stop_signature"] = hex.EncodeToString(bad)
	f.send(t, "POST", f.path, f.login, "", in, 422)
	in["stop_signature"] = hex.EncodeToString(sig)
	var marker IdempotencyRecord
	recoveryOK(t, db.Take(&marker, "key_hash=?", reviewSourceKeyFor(reviewFreezeWriteScope, f.ex.ID)).Error)
	before := marker.CreatedAt
	recoveryOK(t, db.Model(&marker).Update("created_at", obs.Add(time.Second)).Error)
	f.send(t, "POST", f.path, f.login, "", in, 422)
	recoveryOK(t, db.Model(&marker).Update("created_at", before).Error)
	recoveryOK(t, db.Model(&Execution{}).Where("id=?", f.ex.ID).Update("result_ref", "late").Error)
	f.send(t, "POST", f.path, f.login, "", in, 409)
	recoveryOK(t, db.Model(&Execution{}).Where("id=?", f.ex.ID).Update("result_ref", "").Error)
	f.send(t, "POST", f.path, f.login, "", in, 200)
	f.send(t, "POST", f.path, f.login, "", in, 200)
	f.check(t, true)
	r := f.send(t, "GET", f.path, f.login, "", nil, 200)
	if r["released"] != true {
		t.Fatal("no release receipt")
	}
}
