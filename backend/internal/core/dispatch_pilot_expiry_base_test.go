//go:build baseplatform

package core

import (
	"context"
	"testing"
	"time"
)

func claimPilotForExpiry(t *testing.T, f p4RegisteredFixture) Execution {
	t.Helper()
	const task = "pilot-expiry"
	f.send(t, "POST", f.workspacePath(), "", f.workspace, f.source(task), 201)
	f.prepareOriginal(t, task)
	eid := f.send(t, "POST", "/automation/my-review-executions", f.login, "", f.envelope(task), 202)["execution_id"].(string)
	proof := portableTestProof(t)
	f.send(t, "POST", "/automation/my-review-session-grants", f.login, "", map[string]any{
		"brand_id": f.brand, "application_id": f.app, "task_id": task, "code_challenge": reviewProofDigest(proof),
	}, 200)
	grant := f.send(t, "POST", "/automation/review-session-grants/redeem", "", "", map[string]any{"code_verifier": proof}, 200)
	token, resource := grant["device_bearer"].(string), grant["resource_id"].(string)
	path := "/automation/resources/" + resource
	row := f.send(t, "GET", path, "", token, nil, 200)
	hb := f.send(t, "POST", path+"/heartbeats", "", token, map[string]any{
		"resource_generation": 1, "expected_revision": row["revision"], "event_id": newID(),
		"runtime_version": "1.0.0", "observed_at": now().Format(time.RFC3339Nano),
	}, 200)
	assignment := f.send(t, "POST", path+"/claims", "", token, map[string]any{
		"resource_generation": 1, "expected_revision": hb["revision"], "idempotency_key": newID(),
	}, 200)["assignment"].(map[string]any)
	if assignment["execution_id"] != eid || assignment["task_id"] != task {
		t.Fatal("wrong pilot assignment")
	}
	event := copyMap(assignment)
	event["message_type"], event["status"], event["event_revision"], event["event_id"] = "EXECUTION_REPORT", "RUNNING", 1, newID()
	event["progress"], event["error_code"], event["result_ref"] = 10, nil, nil
	f.send(t, "POST", "/automation/executions/"+eid+"/events", "", token, event, 200)
	var ex Execution
	if err := f.a.DB.Take(&ex, "id = ?", eid).Error; err != nil {
		t.Fatal(err)
	}
	if ex.State != "RUNNING" || ex.ResourceID != resource || ex.Fence < 1 || ex.AccountRef != digest([]string{f.brand, f.shop}) {
		t.Fatal("pilot did not start with its own shop lease")
	}
	return ex
}

func TestDispatchPilotLeaseExpiry(t *testing.T) {
	for _, tool := range []string{"export", "coupon", "workbook"} {
		for _, scenario := range []string{"expired", "authorization removed", "cross-brand application"} {
			t.Run(tool+"/"+scenario, func(t *testing.T) {
				f := newP4RegisteredFixture(t, tool)
				if !f.a.registeredPilotScope(f.brand, f.app) {
					t.Fatal("pilot not enrolled")
				}
				ex := claimPilotForExpiry(t, f)
				db := f.a.DB
				expired := now().Add(-time.Minute)
				ex.LeaseExpiresAt = &expired
				switch scenario {
				case "authorization removed":
					f.a.Config.SharedWorkload.ReviewPilots = nil
				case "cross-brand application":
					other := "p4-export-price-verification"
					if other == f.app {
						other = "p4-coupon-review"
					}
					ex.Envelope["application_id"] = other
				}
				if err := db.Save(&ex).Error; err != nil {
					t.Fatal(err)
				}
				for range 2 {
					if err := f.a.ReconcileReviewLeases(context.Background()); err != nil {
						t.Fatal(err)
					}
				}
				var after Execution
				var resource Resource
				var held AccountLock
				if db.Take(&after, "id = ?", ex.ID).Error != nil || db.Take(&resource, "id = ?", ex.ResourceID).Error != nil ||
					db.Take(&held, "account_ref = ?", ex.AccountRef).Error != nil {
					t.Fatal("lost execution, resource or account")
				}
				if held.ExecutionID != ex.ID || held.Fence != ex.Fence || after.Fence != ex.Fence ||
					after.ResourceID != ex.ResourceID || after.LeaseID != ex.LeaseID || after.ClosureState != "" || after.ResultRef != "" {
					t.Fatal("expiry changed ownership or invented a result")
				}
				var audits int64
				if err := db.Model(&AuditEvent{}).Where("action = ?", "automation.expiry").Count(&audits).Error; err != nil {
					t.Fatal(err)
				}
				if scenario == "expired" {
					if after.State != "OUTCOME_UNKNOWN" || after.ErrorCode != "LEASE_EXPIRED" || resource.State != "QUARANTINED" ||
						after.Revision != ex.Revision+1 || audits != 1 {
						t.Fatal("expected one expiry", after.State, after.ErrorCode, resource.State, after.Revision, audits)
					}
				} else if after.State != "RUNNING" || after.Revision != ex.Revision || resource.State != "BUSY" || audits != 0 {
					t.Fatal("changed out-of-scope assignment", after.State, resource.State, audits)
				}
			})
		}
	}
}
