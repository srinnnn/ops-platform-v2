//go:build baseplatform

package core

import (
	"testing"
	"time"
)

func TestN04CurrentReleasedDeviceDenialMatrix(t *testing.T) {
	for _, scenario := range []string{"view-only", "unregistered", "expired", "signed-out"} {
		t.Run(scenario, func(t *testing.T) {
			f := newReleasedReviewFixture(t, "11111111111111111111111111111111")
			f.queue(t, "node-4-task")
			proof := portableTestProof(t)
			approval := map[string]any{"brand_id": f.brand, "application_id": "p4-paired-review", "task_id": "node-4-task", "code_challenge": reviewProofDigest(proof)}
			if scenario == "view-only" {
				if err := f.a.DB.Model(&Grant{}).Where("employee_id = ? AND brand_id = ?", "user", f.brand).Update("actions", `["view"]`).Error; err != nil {
					t.Fatal(err)
				}
				f.send(t, "POST", "/automation/my-review-session-grants", f.login, "", approval, 503)
				f.send(t, "POST", "/automation/my-review-executions", f.login, "", f.envelope("node-4-task"), 503)
				return
			}
			f.send(t, "POST", "/automation/my-review-session-grants", f.login, "", approval, 200)
			grant := f.send(t, "POST", "/automation/review-session-grants/redeem", "", "", map[string]any{"code_verifier": proof, "runtime_version": "1.0.0", "capabilities": []string{"review"}}, 200)
			resource, token := grant["resource_id"].(string), grant["device_bearer"].(string)
			switch scenario {
			case "unregistered":
				token = "p4s." + portableTestProof(t)
			case "expired":
				if err := f.a.DB.Model(&reviewSessionGrant{}).Where("resource_id = ?", resource).Update("expires_at", now().Add(-time.Minute)).Error; err != nil {
					t.Fatal(err)
				}
			case "signed-out":
				if err := f.a.DB.Model(&LoginSession{}).Where("session_hash = ?", textHash(f.login)).Update("revoked", true).Error; err != nil {
					t.Fatal(err)
				}
			}
			f.send(t, "GET", "/automation/resources/"+resource, "", token, nil, 401)
		})
	}
}
