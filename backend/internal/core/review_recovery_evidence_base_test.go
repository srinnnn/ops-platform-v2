//go:build baseplatform

package core

import (
	"bytes"
	"crypto/ed25519"
	"encoding/json"
	"testing"
	"time"
)

func TestDispatchWitness(t *testing.T) {
	for _, pg := range []bool{false, true} {
		name := "SQLite"
		if pg {
			name = "PostgreSQL"
		}
		t.Run(name, func(t *testing.T) {
			f := newRecoveryFixture(t, "11111111111111111111111111111111")
			if pg {
				dispatchPGFixture(t, f.a, "recovery")
			}
			// Public deterministic test fixtures, never installed into a runtime.
			sk := ed25519.NewKeyFromSeed(bytes.Repeat([]byte{1}, 32))
			cleanupKey := ed25519.NewKeyFromSeed(bytes.Repeat([]byte{2}, 32))
			sign := func(x ReviewRecoveryEvidence, k ed25519.PrivateKey) SignedReviewEvidence {
				b, err := json.Marshal(x)
				recoveryOK(t, err)
				return SignedReviewEvidence{x, ed25519.Sign(k, b)}
			}
			e := f.ex
			recoveryOK(t, f.a.DB.Model(&Execution{}).Where("id = ?", e.ID).Update("created_at", now().Add(-48*time.Hour)).Error)
			base := ReviewRecoveryEvidence{Version: "P4_FAULT_V1", Cluster: sitWorkspaceCluster, Brand: e.BrandID, Application: "p4-paired-review", Account: e.AccountRef, Employee: e.EmployeeID, Task: "broken", Execution: e.ID, Resource: e.ResourceID, Generation: 1, Fence: e.Fence, Lease: e.LeaseID, ObservedAt: now().UTC()}
			f.a.ClosureVerifier = f.proof
			f.a.ReviewRecoveryVerifier = nil
			f.send(t, "POST", f.path, f.admin, "", f.body, 503)
			f.check(t, false)
			for _, variant := range []string{"late-heartbeat", "late-binding", "bad-signature", "old-fence", "cross-task", "cross-brand", "old-lease", "different-device", "open-channel", "writes", "expired", "unlinked", "future", "same-signer", "not-stopped", "valid"} {
				s, c := base, base
				s.Kind, s.ProcessStopped, s.ChannelClosed = "STOP", true, true
				c.Kind, c.WritesDrained, c.NoResult = "CLEANUP", true, true
				switch variant {
				case "late-heartbeat", "late-binding":
					s.ObservedAt = base.ObservedAt.Add(-4 * time.Minute)
					stamp := base.ObservedAt.Add(-2 * time.Minute)
					if variant == "late-binding" {
						recoveryOK(t, f.a.DB.Model(&Resource{}).Where("id = ?", e.ResourceID).Update("last_heartbeat", base.ObservedAt.Add(-24*time.Hour)).Error)
					}
					if variant == "late-heartbeat" {
						recoveryOK(t, f.a.DB.Model(&Resource{}).Where("id = ?", e.ResourceID).Update("last_heartbeat", stamp).Error)
					} else {
						recoveryOK(t, f.a.DB.Model(&serviceTaskBinding{}).Where("execution_id = ?", e.ID).Update("expires_at", stamp).Error)
					}
				case "old-fence":
					s.Fence++
				case "cross-task":
					s.Task = "other"
				case "cross-brand":
					c.Brand = "22222222222222222222222222222222"
				case "old-lease":
					c.Lease = newID()
				case "different-device":
					s.Generation++
				case "open-channel":
					s.ChannelClosed = false
				case "writes":
					c.WritesDrained = false
				case "expired":
					s.ObservedAt = now().Add(-8 * time.Minute)
					c.ObservedAt = now().Add(-7 * time.Minute)
				case "future":
					c.ObservedAt = now().Add(time.Minute)
				case "not-stopped":
					s.ProcessStopped = false
				}
				stop := sign(s, sk)
				if variant == "bad-signature" {
					stop.Signature[0] ^= 1
				}
				c.StopDigest = reviewEvidenceRef(stop)
				if variant == "unlinked" {
					c.StopDigest = newID()
				}
				cleanup := sign(c, cleanupKey)
				if variant == "same-signer" {
					cleanup = sign(c, sk)
				}
				w := NewReviewRecoveryWitness(sk.Public().(ed25519.PublicKey), cleanupKey.Public().(ed25519.PublicKey), []SignedReviewEvidence{stop, cleanup}, true)
				f.a.ReviewRecoveryVerifier = w
				b := copyMap(f.body)
				b["idempotency_key"], b["stop_evidence_ref"], b["cleanup_evidence_ref"] = newID(), reviewEvidenceRef(stop), reviewEvidenceRef(cleanup)
				if variant != "valid" {
					f.send(t, "POST", f.path, f.admin, "", b, 422)
					f.check(t, false)
					continue
				}
				for range 2 {
					f.send(t, "POST", f.path, f.admin, "", b, 200)
				}
				f.check(t, true)
				if f.proof.calls != 0 {
					t.Fatal("generic closure verifier used")
				}
			}
		})
	}
}
