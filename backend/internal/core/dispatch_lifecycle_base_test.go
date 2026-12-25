//go:build baseplatform

package core

import (
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// Move the synthetic seed onto disk before dispatch so restart cannot reuse
// the old connection, the old mux or in-memory assignment state.
func dispatchReopen(t *testing.T, c startClient, seed bool) startClient {
	t.Helper()
	cfg := c.a.Config
	// Match startFixture: device bindings are enabled after constructing the isolated non-HA test app.
	cfg.EmployeeDeviceBindings = false
	if seed {
		cfg.DatabaseDSN = filepath.ToSlash(filepath.Join(t.TempDir(), "dispatch.db"))
		if err := c.a.DB.Exec("VACUUM INTO ?", cfg.DatabaseDSN).Error; err != nil {
			t.Fatal(err)
		}
	}
	old, err := c.a.DB.DB()
	if err != nil {
		t.Fatal(err)
	}
	if err := old.Close(); err != nil {
		t.Fatal(err)
	}
	db, err := OpenDB(cfg, c.a.Vault)
	if err != nil {
		t.Fatal(err)
	}
	pool, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { pool.Close() })
	c.a, err = NewApp(cfg, db, c.a.Vault, nil)
	if err != nil {
		t.Fatal(err)
	}
	c.a.Config.EmployeeDeviceBindings = true
	return c
}

func dispatchRead(t *testing.T, c startClient, id string) Execution {
	t.Helper()
	var e Execution
	if err := c.a.DB.Take(&e, "id = ?", id).Error; err != nil {
		t.Fatal(err)
	}
	return e
}

func dispatchQueued(t *testing.T, brand string) (startClient, string) {
	t.Helper()
	c := dispatchReopen(t, startFixture(t, brand), true)
	c.poll(t, portableTestProof(t), false)
	id := c.queue(t, "dispatch")
	c.send(t, "POST", startPath, c.login, "", c.input(id, "dispatch"), 200)
	return c, id
}

type lifecycleRun struct {
	startClient
	id, bearer, path string
	event            map[string]any
}

func dispatchClaim(t *testing.T, c startClient, id string) lifecycleRun {
	t.Helper()
	proof := portableTestProof(t)
	if c.poll(t, proof, true)["execution_id"] != id {
		t.Fatal("wrong execution offered")
	}
	grant := c.send(t, "POST", "/automation/review-session-grants/redeem", "", "", map[string]any{"code_verifier": proof, "collection_source_protocol": reviewSourceProtocol}, 200)
	token := grant["device_bearer"].(string)
	path := "/automation/resources/" + grant["resource_id"].(string)
	rev := c.send(t, "GET", path, "", token, nil, 200)["revision"]
	hb := c.send(t, "POST", path+"/heartbeats", "", token, map[string]any{"resource_generation": 1, "expected_revision": rev, "event_id": newID(), "runtime_version": "1.0.0", "observed_at": now().Format(time.RFC3339Nano)}, 200)
	claim := map[string]any{"resource_generation": 1, "expected_revision": hb["revision"], "idempotency_key": newID()}
	event := c.send(t, "POST", path+"/claims", "", token, claim, 200)["assignment"].(map[string]any)
	if event["execution_id"] != id {
		t.Fatal("wrong claim")
	}
	before := dispatchRead(t, c, id)
	replay := c.send(t, "POST", path+"/claims", "", token, claim, 200)["assignment"]
	if digest(event) != digest(replay) {
		t.Fatal("same claim key returned a different assignment")
	}
	claim["idempotency_key"] = newID()
	c.send(t, "POST", path+"/claims", "", token, claim, 409)
	after := dispatchRead(t, c, id)
	if before.Fence != after.Fence || before.LeaseID != after.LeaseID || before.Revision != after.Revision {
		t.Fatal("duplicate claim mutated lease")
	}
	event["message_type"], event["progress"], event["error_code"], event["result_ref"] = "EXECUTION_REPORT", 1, nil, nil
	run := lifecycleRun{c, id, token, "/automation/executions/" + id, event}
	run.report(t, 1, "RUNNING")
	return run
}

func (r lifecycleRun) report(t *testing.T, rev int, state string) map[string]any {
	t.Helper()
	r.event["event_revision"], r.event["event_id"], r.event["status"] = rev, newID(), state
	return r.send(t, "POST", r.path+"/events", "", r.bearer, r.event, 200)
}

func (r lifecycleRun) assertOwnership(t *testing.T, owner, state string) {
	t.Helper()
	ex := dispatchRead(t, r.startClient, r.id)
	var account AccountLock
	var res Resource
	if err := r.a.DB.Take(&account, "account_ref = ?", ex.AccountRef).Error; err != nil {
		t.Fatal(err)
	}
	if err := r.a.DB.Take(&res, "id = ?", ex.ResourceID).Error; err != nil {
		t.Fatal(err)
	}
	if account.ExecutionID != owner || account.Fence != ex.Fence || res.State != state {
		t.Fatalf("lock owner %q fence %d resource %s", account.ExecutionID, account.Fence, res.State)
	}
}

func TestDispatchLifecycle(t *testing.T) {
	for _, brand := range []string{"11111111111111111111111111111111", "22222222222222222222222222222222"} {
		t.Run(map[string]string{"11111111111111111111111111111111": "PRIMARY", "22222222222222222222222222222222": "PARTNER"}[brand], func(t *testing.T) {
			t.Run("RestartQueued", func(t *testing.T) {
				c, id := dispatchQueued(t, brand)
				before := dispatchRead(t, c, id)
				c = dispatchReopen(t, c, false)
				after := dispatchRead(t, c, id)
				if after.State != "QUEUED" || after.Revision != before.Revision || !after.ExpiresAt.Equal(before.ExpiresAt) {
					t.Fatal("queue changed on restart")
				}
				r := dispatchClaim(t, c, id)
				c.poll(t, portableTestProof(t), false)
				r.assertOwnership(t, id, "BUSY")
			})
			t.Run("ExpiredReconnect", func(t *testing.T) {
				c, id := dispatchQueued(t, brand)
				r := dispatchClaim(t, c, id)
				original := dispatchRead(t, c, id)
				if err := c.a.ReconcileReviewLeases(t.Context()); err != nil {
					t.Fatal(err)
				}
				r.assertOwnership(t, id, "BUSY")
				past := now().Add(-4 * time.Minute)
				if err := c.a.DB.Model(&Execution{}).Where("id = ?", id).Update("lease_expires_at", past).Error; err != nil {
					t.Fatal(err)
				}
				r.startClient = dispatchReopen(t, c, false)
				for range 2 {
					if err := r.a.ReconcileReviewLeases(t.Context()); err != nil {
						t.Fatal(err)
					}
				}
				expired := dispatchRead(t, r.startClient, id)
				if expired.State != "OUTCOME_UNKNOWN" || expired.ErrorCode != "LEASE_EXPIRED" || expired.Revision != original.Revision+1 {
					t.Fatalf("expiry not applied once: %s %s revision %d", expired.State, expired.ErrorCode, expired.Revision)
				}
				r.assertOwnership(t, id, "QUARANTINED")
				r.poll(t, portableTestProof(t), false)
				lease := armLease{ResourceID: original.ResourceID, Generation: 1, LeaseID: original.LeaseID, Fence: original.Fence, Revision: original.Revision, Key: newID()}
				r.send(t, "POST", r.path+"/lease-renewals", "", r.bearer, lease, 403)
				r.event["progress"], r.event["result_ref"] = 100, "late-result"
				late := r.report(t, 2, "EXECUTION_COMPLETED")
				if late["lease_current"] != false || late["business_validation_required"] != true || late["dispatch_state"] != "OUTCOME_UNKNOWN" {
					t.Fatal("late completion accepted as success", late)
				}

				r.poll(t, portableTestProof(t), false)
				after := dispatchRead(t, r.startClient, id)
				if after.State != "OUTCOME_UNKNOWN" || after.ResultRef != "" || after.LeaseID != original.LeaseID || after.Fence != original.Fence || after.ClosureState != "" || !after.LeaseExpiresAt.Equal(past) {
					t.Fatal("expired lease revived or closed")
				}
				r.assertOwnership(t, id, "QUARANTINED")
			})
			t.Run("DuplicateResult", func(t *testing.T) {
				c, id := dispatchQueued(t, brand)
				r := dispatchClaim(t, c, id)
				r.report(t, 2, "UPLOAD_PENDING")
				r.report(t, 3, "VALIDATING")
				token := c.send(t, "POST", "/service-credentials", "", c.workload, c.scope("dispatch"), 200)["access_token"].(string)
				output := archiveTestRequest(t, c.a, "PUT", "/service-file-uploads/"+newID(), token, strings.NewReader("out"), map[string]string{"Content-Type": "application/octet-stream", "Content-Disposition": "attachment; filename=fixture.zip", "X-File-Role": "result", "X-File-SHA256": textHash("out"), "X-File-Size": "3"}, 201)
				ex := dispatchRead(t, c, id)
				proof := reviewClosureProof{
					BrandID: brand, ApplicationID: "p4-paired-review", ExecutionID: id,
					ResourceID: ex.ResourceID, Generation: 1, LeaseID: ex.LeaseID, Fence: ex.Fence,
					ResultID: "dispatch-result", ResultSHA256: textHash("result"),
					OutputFileID: output["file_id"].(string), OutputSHA256: output["sha256"].(string),
					ProofSHA256: textHash("proof"),
				}
				for range 2 {
					if ack := c.send(t, "POST", "/service-review-closures/dispatch", "", token, proof, 200); ack["proof_sha256"] != proof.ProofSHA256 {
						t.Fatal("proof mismatch")
					}
				}
				r.event["result_ref"], r.event["progress"] = proof.ResultID, 100
				first := r.report(t, 4, "EXECUTION_COMPLETED")
				if first["duplicate"] != false || first["closure_state"] != "RECEIVED" {
					t.Fatal(first)
				}
				r.assertOwnership(t, "", "READY")
				c = dispatchReopen(t, c, false)
				replay := c.send(t, "POST", r.path+"/events", "", r.bearer, r.event, 200)
				if replay["duplicate"] != true || replay["receipt_id"] != first["receipt_id"] || replay["execution_revision"] != first["execution_revision"] || replay["lease_current"] != false {
					t.Fatal(replay)
				}
				r.event["result_ref"] = "other-result"
				c.send(t, "POST", r.path+"/events", "", r.bearer, r.event, 409)
				after := dispatchRead(t, c, id)
				if after.ResultRef != proof.ResultID || after.ClosureState != "RECEIVED" || after.State != "EXECUTION_COMPLETED" {
					t.Fatal("replay changed result")
				}
			})
			for _, running := range []bool{false, true} {
				name, want := "CancelQueued", "CANCELLED"
				if running {
					name, want = "CancelRunning", "CANCEL_REQUESTED"
				}
				t.Run(name, func(t *testing.T) {
					c, id := dispatchQueued(t, brand)
					var r lifecycleRun
					if running {
						r = dispatchClaim(t, c, id)
					}
					admin := portableTestProof(t)
					if err := c.a.DB.Create(&LoginSession{SessionHash: textHash(admin), CSRFHash: textHash("fixture-csrf"), EmployeeID: "admin", Active: true, ExpiresAt: now().Add(time.Hour)}).Error; err != nil {
						t.Fatal(err)
					}
					before := dispatchRead(t, c, id)
					cancel := map[string]any{"brand_id": brand, "expected_revision": before.Revision, "reason_code": "USER_REQUEST", "idempotency_key": newID()}
					path := "/automation/executions/" + id + "/cancellations"
					c.send(t, "POST", path, c.login, "", cancel, 403)
					for range 2 {
						if c.send(t, "POST", path, admin, "", cancel, 200)["dispatch_state"] != want {
							t.Fatal("unexpected cancellation state")
						}
					}
					c.poll(t, portableTestProof(t), false)
					after := dispatchRead(t, c, id)
					if after.State != want || after.Revision != before.Revision+1 || after.ClosureState != "" {
						t.Fatal("duplicate cancellation changed state")
					}
					if running {
						r.assertOwnership(t, id, "BUSY")
						// The employee device cannot self-certify trusted stop and cleanup.
						evidence := armLease{ResourceID: after.ResourceID, Generation: 1, LeaseID: after.LeaseID, Fence: after.Fence, Revision: after.Revision, Key: newID(), StopRef: "stop", CleanupRef: "cleanup", CleanupState: "VERIFIED"}
						ack := r.send(t, "POST", r.path+"/closure-evidence", "", r.bearer, evidence, 200)
						if ack["closure_state"] != "REVIEW_REQUIRED" || dispatchRead(t, c, id).State != "CANCEL_REQUESTED" {
							t.Fatal("unverified stop released assignment", ack)
						}
						r.assertOwnership(t, id, "QUARANTINED")
					} else {
						var count int64
						if err := c.a.DB.Model(&AccountLock{}).Where("execution_id = ?", id).Count(&count).Error; err != nil || count != 0 || after.ResourceID != "" {
							t.Fatal("cancelled queue holds resources", err)
						}
					}
				})
			}
		})
	}
}
