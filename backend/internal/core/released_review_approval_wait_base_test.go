//go:build baseplatform

package core

import "testing"

// The installed client starts polling before the employee approves in Portal.
// An unknown proof must remain a read-only wait, never create a device or task.
func TestReleasedReviewUnapprovedProofWaitsWithoutWrites(t *testing.T) {
	for _, brand := range []string{"11111111111111111111111111111111", "22222222222222222222222222222222"} {
		t.Run(brand, func(t *testing.T) {
			f := newReleasedReviewFixture(t, brand)
			proof := portableTestProof(t)
			body := map[string]any{"code_verifier": proof}
			counts := func() []int64 {
				t.Helper()
				var result []int64
				for _, table := range []string{"p4_review_session_grants", "resources", "executions", "audit_events"} {
					var count int64
					if err := f.a.DB.Table(table).Count(&count).Error; err != nil {
						t.Fatal(err)
					}
					result = append(result, count)
				}
				return result
			}
			before := counts()
			for range 2 {
				out := f.send(t, "POST", "/automation/review-session-grants/redeem", "", "", body, 404)
				err, ok := out["error"].(map[string]any)
				if !ok || err["code"] != "REVIEW_SESSION_NOT_APPROVED" {
					t.Fatalf("unexpected wait response: %v", out)
				}
			}
			for i, count := range counts() {
				if count != before[i] {
					t.Fatal("waiting for approval changed persistent state")
				}
			}
			f.send(t, "POST", "/automation/review-session-grants/redeem", "", "", map[string]any{"code_verifier": "invalid"}, 503)
			f.queue(t, "approve-after-wait")
			f.send(t, "POST", "/automation/my-review-session-grants", f.login, "", map[string]any{
				"brand_id": brand, "application_id": "p4-paired-review", "task_id": "approve-after-wait",
				"code_challenge": reviewProofDigest(proof),
			}, 200)
			grant := f.send(t, "POST", "/automation/review-session-grants/redeem", "", "", body, 200)
			again := f.send(t, "POST", "/automation/review-session-grants/redeem", "", "", body, 200)
			if grant["resource_id"] != again["resource_id"] || grant["device_bearer"] != again["device_bearer"] {
				t.Fatal("polling allocated a second resource or credential")
			}
			var resources int64
			if err := f.a.DB.Model(&Resource{}).Where("id = ?", grant["resource_id"]).Count(&resources).Error; err != nil || resources != 1 {
				t.Fatalf("expected one approved resource: %d, %v", resources, err)
			}
			// Existing proofs still require their current released workspace.
			if err := f.a.DB.Model(&BrandMembership{}).Where("employee_id = ? AND brand_id = ?", "user", brand).Update("active", false).Error; err != nil {
				t.Fatal(err)
			}
			f.send(t, "POST", "/automation/review-session-grants/redeem", "", "", body, 503)
			f.a.Config.ReleasedReviewScopes = nil
			f.send(t, "POST", "/automation/review-session-grants/redeem", "", "", body, 503)
			f.send(t, "POST", "/automation/review-session-grants/redeem", "", "", map[string]any{"code_verifier": portableTestProof(t)}, 503)
		})
	}
}
