//go:build baseplatform

package core

import (
	"context"
	"testing"
	"time"
)

func TestReleasedReviewScheduleDueStillUsesExactTaskGrant(t *testing.T) {
	for _, brand := range []string{"11111111111111111111111111111111", "22222222222222222222222222222222"} {
		t.Run(brand, func(t *testing.T) {
			f := newReleasedReviewFixture(t, brand)
			due := now().Add(time.Second)
			planned := f.prepareSchedule(t, "scheduled-task", due)
			time.Sleep(time.Until(due) + 10*time.Millisecond)
			if err := f.a.DispatchReviewSchedules(context.Background()); err != nil {
				t.Fatal(err)
			}
			var ex Execution
			if err := f.a.DB.Take(&ex, "id = ?", planned["execution_id"]).Error; err != nil {
				t.Fatal(err)
			}
			if ex.State != "QUEUED" || !f.a.releasedReviewExecution(f.a.DB, ex) {
				t.Fatal("scheduled execution lost its exact released contract")
			}
			proof := portableTestProof(t)
			f.send(t, "POST", "/automation/my-review-session-grants", f.login, "", map[string]any{"brand_id": brand, "application_id": "p4-paired-review", "task_id": "scheduled-task", "code_challenge": reviewProofDigest(proof)}, 200)
			f.send(t, "POST", "/automation/review-session-grants/redeem", "", "", map[string]any{"code_verifier": proof}, 200)
		})
	}
}
