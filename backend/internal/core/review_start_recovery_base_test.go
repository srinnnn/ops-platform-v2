//go:build baseplatform

package core

import (
	"testing"
	"time"
)

const recoveryRedeem = "/automation/review-session-grants/redeem"

func recoveryBody(proof string) map[string]any {
	return map[string]any{"code_verifier": proof, "collection_source_protocol": reviewSourceProtocol}
}
func recoveredFixture(t *testing.T, brand string) (startClient, string, string, map[string]any) {
	t.Helper()
	c := startFixture(t, brand)
	id := c.queue(t, "interrupted")
	c.poll(t, portableTestProof(t), false)
	c.send(t, "POST", startPath, c.login, "", c.input(id, "interrupted"), 200)
	proof := portableTestProof(t)
	c.poll(t, proof, true)
	original := c.send(t, "POST", recoveryRedeem, "", "", recoveryBody(proof), 200)
	c.poll(t, portableTestProof(t), false)
	if err := c.a.DB.Model(&reviewSessionGrant{}).Where("execution_id = ?", id).Update("redeem_by", now().Add(-time.Second)).Error; err != nil {
		t.Fatal(err)
	}
	return c, id, proof, original
}

func assertRetiredReview(t *testing.T, c startClient, proof, execution string) {
	t.Helper()
	var row IdempotencyRecord
	if err := c.a.DB.Take(&row, "key_hash = ?", retiredReviewKey(reviewProofDigest(proof))).Error; err != nil {
		t.Fatal(err)
	}
	// SQLite does not enforce the deployed varchar(32) column width.
	if len(row.Owner) != 32 || row.Owner != execution || row.RequestHash != digest(execution) {
		t.Fatal("retired challenge must be bound to the 32-character execution ID")
	}
}

func TestReviewStartResumeBeforeClaim(t *testing.T) {
	for _, tc := range []struct{ brand, state string }{{"11111111111111111111111111111111", "REGISTERED"}, {"22222222222222222222222222222222", "OFFLINE"}, {"11111111111111111111111111111111", "READY"}} {
		brand := tc.brand
		t.Run(brand+"/"+tc.state, func(t *testing.T) {
			c, id, old, original := recoveredFixture(t, brand)
			other := c.bindClient(t)
			other.poll(t, portableTestProof(t), false)
			c.poll(t, old, false)
			path := "/automation/resources/" + original["resource_id"].(string)
			stale := original["device_bearer"].(string)
			heartbeat := func(token string, rev any) any {
				return c.send(t, "POST", path+"/heartbeats", "", token, map[string]any{"resource_generation": 1, "expected_revision": rev, "event_id": newID(), "runtime_version": "1.0.0", "observed_at": now().Format(time.RFC3339Nano)}, 200)["revision"]
			}
			if tc.state != "REGISTERED" {
				heartbeat(stale, 1)
				c.poll(t, portableTestProof(t), false)
				if err := c.a.DB.Model(&Resource{}).Where("id = ?", original["resource_id"]).Updates(map[string]any{"state": tc.state, "last_heartbeat": now().Add(-4 * time.Minute)}).Error; err != nil {
					t.Fatal(err)
				}
			}
			proof := portableTestProof(t)
			for i := 0; i < 2; i++ {
				if c.poll(t, proof, true)["execution_id"] != id {
					t.Fatal("wrong execution")
				}
			}
			c.poll(t, portableTestProof(t), false)
			assertRetiredReview(t, c, old, id)
			c.send(t, "POST", recoveryRedeem, "", "", recoveryBody(old), 404)
			grant := c.send(t, "POST", recoveryRedeem, "", "", recoveryBody(proof), 200)
			token := grant["device_bearer"].(string)
			if grant["resource_id"] != original["resource_id"] || grant["expires_at"] != original["expires_at"] || token == stale {
				t.Fatal("scope changed or credential reused")
			}
			c.send(t, "GET", path, "", stale, nil, 401)
			c.send(t, "POST", path+"/claims", "", stale, map[string]any{}, 401)
			if _, err := c.a.reconcileAutomation(c.a.DB, 100); err != nil {
				t.Fatal(err)
			}
			rev := heartbeat(token, c.send(t, "GET", path, "", token, nil, 200)["revision"])
			claim := map[string]any{"resource_generation": 1, "expected_revision": rev, "idempotency_key": newID()}
			a := c.send(t, "POST", path+"/claims", "", token, claim, 200)["assignment"].(map[string]any)
			if a["execution_id"] != id {
				t.Fatal("wrong lease")
			}
			var count int64
			if err := c.a.DB.Model(&reviewSessionGrant{}).Where("execution_id = ?", id).Count(&count).Error; err != nil || count != 1 {
				t.Fatal("grant count", count, err)
			}
			c.poll(t, portableTestProof(t), false)
		})
	}
}

func TestReviewStartResumeDenied(t *testing.T) {
	for _, reason := range []string{"cancelled", "expired", "fenced", "revoked", "quarantined", "retired"} {
		t.Run(reason, func(t *testing.T) {
			c, id, old, original := recoveredFixture(t, "11111111111111111111111111111111")
			var err error
			switch reason {
			case "cancelled":
				err = c.a.DB.Model(&Execution{}).Where("id = ?", id).Update("state", "CANCELLED").Error
			case "expired":
				err = c.a.DB.Model(&reviewSessionGrant{}).Where("execution_id = ?", id).Update("expires_at", now().Add(-time.Second)).Error
			case "fenced":
				err = c.a.DB.Model(&Execution{}).Where("id = ?", id).Update("fence", 1).Error
			case "revoked":
				err = c.a.DB.Model(&c.device).Update("revoked", true).Error
			case "quarantined":
				err = c.a.DB.Model(&Resource{}).Where("id = ?", original["resource_id"]).Update("state", "QUARANTINED").Error
			case "retired":
				c.poll(t, portableTestProof(t), true)
				if err := c.a.DB.Model(&reviewSessionGrant{}).Where("execution_id = ?", id).Update("redeem_by", now().Add(-time.Second)).Error; err != nil {
					t.Fatal(err)
				}
				c.send(t, "POST", c.path, "", c.token, map[string]any{"code_challenge": reviewProofDigest(old)}, 409)
				c.send(t, "POST", recoveryRedeem, "", "", recoveryBody(old), 404)
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if reason == "revoked" {
				c.send(t, "POST", c.path, "", c.token, map[string]any{"code_challenge": portableTestProof(t)}, 401)
				return
			}
			c.poll(t, portableTestProof(t), false)
		})
	}
}
