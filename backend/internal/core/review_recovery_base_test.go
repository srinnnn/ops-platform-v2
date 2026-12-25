//go:build baseplatform

package core

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"gorm.io/gorm"
)

// Configure only the in-process httptest app to exercise issuance of source receipts.
func recoverySITFixture(t *testing.T, a *App) {
	t.Helper()
	a.Config.HA = &HAConfig{DeploymentEnvironment: "sit", ClusterID: sitWorkspaceCluster}
	a.Config.PublicOrigin = setTestSITPortalOrigin(t)
}

type recoveryProofFixture struct {
	calls     int
	id, lease string
	fence     int64
}

func (*recoveryProofFixture) Synthetic() bool { return true }
func (v *recoveryProofFixture) Verify(ex *Execution, refs map[string]any) bool {
	v.calls++
	return ex.ID == v.id && ex.LeaseID == v.lease && ex.Fence == v.fence && refs["stop_evidence_ref"] == "stop-test" && refs["cleanup_evidence_ref"] == "clean-test" && refs["resource_generation"] == int64(1)
}

type recoveryFixture struct {
	releasedReviewFixture
	ex                 Execution
	admin, path, token string
	proof              *recoveryProofFixture
	body               map[string]any
}

func recoveryOK(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}
func newRecoveryFixture(t *testing.T, brand string) recoveryFixture {
	t.Helper()
	f := newReleasedReviewFixture(t, brand)
	recoverySITFixture(t, f.a)
	id := f.queue(t, "broken")
	code := portableTestProof(t)
	f.send(t, "POST", "/automation/my-review-session-grants", f.login, "", map[string]any{"brand_id": brand, "application_id": "p4-paired-review", "task_id": "broken", "code_challenge": reviewProofDigest(code)}, 200)
	grant := f.send(t, "POST", "/automation/review-session-grants/redeem", "", "", map[string]any{"code_verifier": code, "runtime_version": "1.1.0", "capabilities": []string{"review"}}, 200)
	token := grant["device_bearer"].(string)
	path := "/automation/resources/" + grant["resource_id"].(string)
	r := f.send(t, "GET", path, "", token, nil, 200)
	hb := f.send(t, "POST", path+"/heartbeats", "", token, map[string]any{"resource_generation": 1, "expected_revision": r["revision"], "event_id": newID(), "runtime_version": "1.1.0", "observed_at": now().Format(time.RFC3339Nano)}, 200)
	f.send(t, "POST", path+"/claims", "", token, map[string]any{"resource_generation": 1, "expected_revision": hb["revision"], "idempotency_key": newID()}, 200)
	return expireRecoveryFixture(t, f, id, token)
}
func expireRecoveryFixture(t *testing.T, f releasedReviewFixture, id, token string) recoveryFixture {
	t.Helper()
	a := f.a
	db := a.DB
	var ex Execution
	recoveryOK(t, db.Take(&ex, "id = ?", id).Error)
	old := now().Add(-24 * time.Hour)
	if ex.State == "CLAIMED" {
		ex.State = "RUNNING"
	}
	ex.ExpiresAt = old
	ex.LeaseExpiresAt = &old
	recoveryOK(t, db.Save(&ex).Error)
	recoveryOK(t, db.Model(&Resource{}).Where("id = ?", ex.ResourceID).Update("last_heartbeat", old).Error)
	recoveryOK(t, db.Model(&reviewSessionGrant{}).Where("execution_id = ?", id).Updates(map[string]any{"expires_at": old, "redeem_by": old}).Error)
	recoveryOK(t, db.Model(&serviceTaskBinding{}).Where("execution_id = ?", id).Update("expires_at", old).Error)
	var row serviceTaskWorkspace
	recoveryOK(t, db.Take(&row, "task_id = ?", "broken").Error)
	var info map[string]any
	recoveryOK(t, json.Unmarshal([]byte(row.Summary), &info))
	info["execution_id"] = id
	info["state"] = "RUNNING"
	row.Payload = workspaceJSON(mustJSON(map[string]any{"task": info, "archive": map[string]any{}}))
	info["file_archive"] = map[string]any{"state": "PENDING", "output": map[string]any{"state": "NOT_STAGED", "files": []any{}}}
	row.Summary = workspaceJSON(mustJSON(info))
	recoveryOK(t, db.Save(&row).Error)

	proof := &recoveryProofFixture{id: id, lease: ex.LeaseID, fence: ex.Fence}
	a.ReviewRecoveryVerifier = proof
	admin := portableTestProof(t)
	recoveryOK(t, db.Create(&LoginSession{SessionHash: textHash(admin), CSRFHash: textHash("fixture-csrf"), EmployeeID: "admin", Active: true, ExpiresAt: now().Add(time.Hour)}).Error)
	endpoint := "/admin/review-recovery/" + id
	recoveryOK(t, MigrateTaskNotifications(db))
	return recoveryFixture{f, ex, admin, endpoint, token, proof, map[string]any{"expected_revision": ex.Revision, "idempotency_key": newID(), "stop_evidence_ref": "stop-test", "cleanup_evidence_ref": "clean-test"}}
}
func (f recoveryFixture) check(t *testing.T, released bool) {
	t.Helper()
	var ex Execution
	var res Resource
	var account AccountLock
	recoveryOK(t, f.a.DB.Take(&ex, "id = ?", f.ex.ID).Error)
	recoveryOK(t, f.a.DB.Take(&res, "id = ?", f.ex.ResourceID).Error)
	recoveryOK(t, f.a.DB.Take(&account, "account_ref = ?", ex.AccountRef).Error)
	if released {
		if ex.State != "FAILED" || ex.ClosureState != "RECEIVED" || ex.Revision != f.ex.Revision+1 || ex.ResultRef != "" || ex.ErrorCode != recoveryIncomplete || account.ExecutionID != "" || account.Fence != ex.Fence || res.State != "OFFLINE" {
			t.Fatal("incorrect release", ex.State, res.State)
		}
	} else if ex.State == "FAILED" || ex.ClosureState != "" || account.ExecutionID != ex.ID || res.State != "BUSY" {
		t.Fatal("unexpected mutation")
	}
}
func TestReviewRecoveryBoundRelease(t *testing.T) {
	for _, brand := range []string{"11111111111111111111111111111111", "22222222222222222222222222222222"} {
		t.Run(brand, func(t *testing.T) {
			f := newRecoveryFixture(t, brand)
			a := f.a
			statuses := []string{"AWAITING", "PENDING", "ACCEPTED", "UNKNOWN"}
			for i, s := range statuses {
				n := TaskNotification{ID: newID(), ExecutionID: f.ex.ID, EmployeeID: "user", Status: s, Enabled: true, Revision: 1, Trigger: "RESULT:0" + string(rune('1'+i))}
				recoveryOK(t, a.DB.Create(&n).Error)
			}
			f.send(t, "GET", f.path, f.login, "", nil, 403)
			f.send(t, "POST", f.path, f.login, "", f.body, 403)
			read := f.send(t, "GET", f.path, f.admin, "", nil, 200)
			if read["eligible"] != true || read["released"] != false {
				t.Fatal(read)
			}
			for i := 0; i < 2; i++ {
				got := f.send(t, "POST", f.path, f.admin, "", f.body, 200)
				if got["released"] != true || got["revision"] != float64(f.ex.Revision+1) {
					t.Fatal(got)
				}
			}
			f.check(t, true)
			if f.proof.calls != 1 {
				t.Fatal("replayed verification")
			}
			if f.send(t, "GET", f.path, f.admin, "", nil, 200)["released"] != true {
				t.Fatal("missing readback")
			}
			f.body["stop_evidence_ref"] = "changed"
			f.send(t, "POST", f.path, f.admin, "", f.body, 409)
			f.body["idempotency_key"] = newID()
			f.send(t, "POST", f.path, f.admin, "", f.body, 409)
			a.Config.TaskNotifications = &TaskNotificationConfig{AppID: "fixture-app", SecretRef: "fixture-feishu"}
			sender := &notificationTestSender{}
			recoveryOK(t, a.RunTaskNotificationPass(context.Background(), sender))
			if sender.calls != 0 {
				t.Fatal("unexpected notification attempt")
			}
			var ns []TaskNotification
			recoveryOK(t, a.DB.Where("execution_id = ?", f.ex.ID).Order("trigger").Find(&ns).Error)
			if len(ns) != 4 {
				t.Fatal(len(ns))
			}
			for i, n := range ns {
				if i < 2 && (n.Enabled || n.Status != "SUPPRESSED" || n.Revision != 2) || i >= 2 && (n.Status != statuses[i] || n.Revision != 1) {
					t.Fatal(n.Status, n.Revision)
				}
			}
		})
	}
}

func TestReviewRecoveryRefusesUnsafe(t *testing.T) {
	for _, test := range []struct {
		name   string
		want   int
		change func(*App, *gorm.DB, *recoveryFixture) error
	}{
		{"wrong employee", 409, func(a *App, db *gorm.DB, f *recoveryFixture) error {
			return db.Model(&reviewSessionGrant{}).Where("execution_id = ?", f.ex.ID).Update("employee_id", "another").Error
		}},
		{"missing issued proof", 409, func(a *App, db *gorm.DB, f *recoveryFixture) error {
			return db.Where("key_hash = ?", reviewSourceKeyFor(reviewSourceReceiptScope, f.ex.ResourceID)).Delete(&IdempotencyRecord{}).Error
		}},
		{"missing verifier", 503, func(a *App, db *gorm.DB, f *recoveryFixture) error { a.ReviewRecoveryVerifier = nil; return nil }},
		{"expired unknown without proof", 422, func(a *App, db *gorm.DB, f *recoveryFixture) error {
			f.body["stop_evidence_ref"] = "wrong"
			return db.Model(&f.ex).Update("state", "OUTCOME_UNKNOWN").Error
		}},
		{"old worker online", 409, func(a *App, db *gorm.DB, f *recoveryFixture) error {
			return db.Model(&Resource{}).Where("id = ?", f.ex.ResourceID).Update("last_heartbeat", now()).Error
		}},
		{"live grant", 409, func(a *App, db *gorm.DB, f *recoveryFixture) error {
			return db.Model(&reviewSessionGrant{}).Where("execution_id = ?", f.ex.ID).Update("expires_at", now().Add(time.Minute)).Error
		}},
		{"live lease", 409, func(a *App, db *gorm.DB, f *recoveryFixture) error {
			return db.Model(&f.ex).Update("lease_expires_at", now().Add(time.Minute)).Error
		}},
		{"active binding", 409, func(a *App, db *gorm.DB, f *recoveryFixture) error {
			return db.Model(&serviceTaskBinding{}).Where("execution_id = ?", f.ex.ID).Update("expires_at", now().Add(time.Minute)).Error
		}},
		{"sending", 409, func(a *App, db *gorm.DB, f *recoveryFixture) error {
			return db.Create(&TaskNotification{ID: newID(), ExecutionID: f.ex.ID, EmployeeID: "user", Status: "CLAIMED", Revision: 1, Trigger: "RESULT:01"}).Error
		}},
		{"upload", 409, func(a *App, db *gorm.DB, f *recoveryFixture) error {
			return db.Create(&FileUploadIntent{Slot: 1, StorageKey: newID(), Phase: "WRITING", ExpiresAt: now().Add(time.Minute)}).Error
		}},
		{"other fence", 409, func(a *App, db *gorm.DB, f *recoveryFixture) error {
			return db.Model(&AccountLock{}).Where("execution_id = ?", f.ex.ID).Update("fence", f.ex.Fence+1).Error
		}},
		{"existing result", 409, func(a *App, db *gorm.DB, f *recoveryFixture) error {
			return db.Model(&f.ex).Update("result_ref", "existing").Error
		}},
		{"untrusted environment", 404, func(a *App, db *gorm.DB, f *recoveryFixture) error {
			a.Config.HA.DeploymentEnvironment = "prod"
			return nil
		}},
	} {
		t.Run(test.name, func(t *testing.T) {
			f := newRecoveryFixture(t, "11111111111111111111111111111111")
			recoveryOK(t, test.change(f.a, f.a.DB, &f))
			f.send(t, "POST", f.path, f.admin, "", f.body, test.want)
			f.check(t, false)
		})
	}
}

func TestReviewRecoveryRollbackAndLateResult(t *testing.T) {
	f := newRecoveryFixture(t, "11111111111111111111111111111111")
	db := f.a.DB
	notice := TaskNotification{ID: newID(), ExecutionID: f.ex.ID, EmployeeID: "user", Status: "AWAITING", Enabled: true, Revision: 1, Trigger: "RESULT:01"}
	recoveryOK(t, db.Create(&notice).Error)
	recoveryOK(t, db.Exec("CREATE TRIGGER reject_recovery BEFORE INSERT ON audit_events WHEN NEW.action = 'automation.review_recovery.release' BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END").Error)
	f.send(t, "POST", f.path, f.admin, "", f.body, 503)
	f.check(t, false)
	recoveryOK(t, db.Take(&notice, "id = ?", notice.ID).Error)
	if !notice.Enabled || notice.Status != "AWAITING" || notice.Revision != 1 {
		t.Fatal("notification changed despite rollback")
	}
	recoveryOK(t, db.Exec("DROP TRIGGER reject_recovery").Error)
	f.send(t, "POST", f.path, f.admin, "", f.body, 200)
	for i := 0; i < 2; i++ {
		f.send(t, "POST", "/automation/executions/"+f.ex.ID+"/events", "", f.token, map[string]any{"message_type": "EXECUTION_REPORT", "status": "EXECUTION_COMPLETED", "result_ref": "late", "event_id": "late-result"}, 401)
	}
	f.check(t, true)
	var count int64
	recoveryOK(t, db.Model(&AuditEvent{}).Where("actor_id = ? AND action = ?", "admin", "automation.review_recovery.release").Count(&count).Error)
	if count != 1 {
		t.Fatal("unexpected audit count", count)
	}
}

func TestReviewRecoveryConcurrentAdmins(t *testing.T) {
	f := newRecoveryFixture(t, "22222222222222222222222222222222")
	db, err := f.a.DB.DB()
	recoveryOK(t, err)
	// Serialize SQLite transactions as in the local in-memory Core fixture.
	db.SetMaxOpenConns(1)
	start := make(chan struct{})
	codes := make(chan int, 2)
	for i := 0; i < 2; i++ {
		body := copyMap(f.body)
		body["idempotency_key"] = newID()
		go func() {
			req := httptest.NewRequest("POST", "/api/core/v1"+f.path, bytes.NewReader(mustJSON(body)))
			req.AddCookie(&http.Cookie{Name: sessionCookie, Value: f.admin})
			req.AddCookie(&http.Cookie{Name: csrfCookie, Value: "fixture-csrf"})
			req.Header.Set("Origin", f.a.Config.PublicOrigin)
			req.Header.Set("X-CSRF-Token", "fixture-csrf")
			w := httptest.NewRecorder()
			<-start
			f.a.ServeHTTP(w, req)
			codes <- w.Code
		}()
	}
	close(start)
	x, y := <-codes, <-codes
	if !((x == 200 && y == 409) || (y == 200 && x == 409)) || f.proof.calls != 1 {
		t.Fatal(x, y, f.proof.calls)
	}
	f.check(t, true)
}

func TestReviewRecoveryShopHandoff(t *testing.T) {
	for _, tc := range []struct{ name, brand, want string }{
		{"Incomplete", "11111111111111111111111111111111", "FAILED"}, {"CancelRequested", "22222222222222222222222222222222", "CANCELLED"}, {"ResultBeforeWorkspace", "11111111111111111111111111111111", "BLOCKED"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := startFixture(t, tc.brand)
			recoverySITFixture(t, c.a)
			c.poll(t, portableTestProof(t), false)
			first := c.enqueueReview(t, "broken")
			run := dispatchClaim(t, c, first)
			next := c.enqueueReview(t, "next")
			run.assertOwnership(t, first, "BUSY")
			if tc.want == "CANCELLED" {
				admin := portableTestProof(t)
				recoveryOK(t, c.a.DB.Create(&LoginSession{SessionHash: textHash(admin), CSRFHash: textHash("fixture-csrf"), EmployeeID: "admin", Active: true, ExpiresAt: now().Add(time.Hour)}).Error)
				cancel := map[string]any{"brand_id": tc.brand, "expected_revision": dispatchRead(t, c, first).Revision, "reason_code": "USER_REQUEST", "idempotency_key": newID()}
				if c.send(t, "POST", run.path+"/cancellations", admin, "", cancel, 200)["dispatch_state"] != "CANCEL_REQUESTED" {
					t.Fatal("missing cancellation")
				}
			}
			if tc.want == "BLOCKED" {
				token := c.send(t, "POST", "/service-credentials", "", c.workload, c.scope("broken"), 200)["access_token"].(string)
				archiveTestRequest(t, c.a, "PUT", "/service-file-uploads/"+newID(), token, strings.NewReader("out"), map[string]string{"Content-Type": "application/octet-stream", "Content-Disposition": "attachment; filename=fixture.zip", "X-File-Role": "result", "X-File-SHA256": textHash("out"), "X-File-Size": "3"}, 201)
			}
			f := expireRecoveryFixture(t, c.releasedReviewFixture, first, run.bearer)
			if tc.want == "BLOCKED" {
				c.send(t, "POST", f.path, f.admin, "", f.body, 409)
				run.assertOwnership(t, first, "BUSY")
				if f.proof.calls != 0 {
					t.Fatal("result receipt ignored")
				}
				return
			}
			recoveryOK(t, c.a.ReconcileReviewLeases(t.Context()))
			if tc.want == "CANCELLED" && dispatchRead(t, c, first).State != "CANCEL_REQUESTED" {
				t.Fatal("lost cancel request on expiry")
			}
			if tc.want == "FAILED" {
				ex := dispatchRead(t, c, first)
				if ex.State != "OUTCOME_UNKNOWN" {
					t.Fatal(ex.State)
				}
				f.body["expected_revision"] = ex.Revision
			}
			c.poll(t, portableTestProof(t), false)
			bad := copyMap(f.body)
			bad["stop_evidence_ref"] = "not-attested"
			c.send(t, "POST", f.path, f.admin, "", bad, 422)
			c.poll(t, portableTestProof(t), false)
			if got := c.send(t, "POST", f.path, f.admin, "", f.body, 200); got["state"] != tc.want || got["released"] != true {
				t.Fatal(got)
			}
			if got := c.send(t, "GET", f.path, f.admin, "", nil, 200); got["state"] != tc.want || got["released"] != true {
				t.Fatal(got)
			}
			run.assertOwnership(t, "", "OFFLINE")
			want := "INCOMPLETE"
			if tc.want == "CANCELLED" {
				want = "CANCELLED"
			}
			for _, reader := range []struct{ path, token string }{{"/me", c.login}, {"/admin", f.admin}} {
				page := c.send(t, "GET", reader.path+"/review-collections?brand_id="+tc.brand+"&application_id="+"p4-paired-review", reader.token, "", nil, 200)
				found := false
				for _, v := range page["items"].([]any) {
					item := v.(map[string]any)
					if item["task_id"] == "broken" {
						found = item["state"] == want && item["execution_id"] == first
					}
				}
				if !found {
					t.Fatalf("%s stale view, expected %s", reader.path, want)
				}
			}
			queueComplete(t, c, next, "next")
			ex := dispatchRead(t, c, next)
			if ex.State != "EXECUTION_COMPLETED" || ex.ClosureState != "RECEIVED" || ex.Fence <= f.ex.Fence {
				t.Fatal("next failed", ex.State, ex.ClosureState, ex.Fence)
			}
			if dispatchRead(t, c, first).State != tc.want {
				t.Fatal("old state changed")
			}
		})
	}
}
