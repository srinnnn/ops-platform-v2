//go:build baseplatform

package core

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"
)

func TestPlatformReviewDeviceChecksActivityAndKind(t *testing.T) {
	for _, brand := range []string{anfToolkitBrand, hcoToolkitBrand} {
		f := releasedReviewFixture{brand: brand}
		ex := Execution{SourceApplication: "ops-p4-review", BrandID: brand, Kind: "EMPLOYEE_AGENT", Envelope: f.envelope("activity")}
		if platformReviewDevice(ex) != "employee" {
			t.Fatal("missing employee activity device")
		}
		for k, v := range map[string]string{"brand_id": "elsewhere", "task_id": "", "target_account_ref": "other", "task_type": anfActivityList, "source_application": "unrelated", "application_id": "p4-rapido-review"} {
			before := ex.Envelope[k]
			ex.Envelope[k] = v
			if platformReviewDevice(ex) != "" {
				t.Fatal("device inferred for conflicting " + k)
			}
			ex.Envelope[k] = before
		}
		ex.Kind = browserReviewKind
		if platformReviewDevice(ex) != "" {
			t.Fatal("browser task type missing")
		}
		ex.Envelope["task_type"] = browserReviewType
		if platformReviewDevice(ex) != "browser" {
			t.Fatal("missing browser activity device")
		}
		for _, kind := range []string{"EMPLOYEE_AGENT", ""} {
			ex.Kind = kind
			if platformReviewDevice(ex) != "" {
				t.Fatal("device inferred despite conflicting execution kind")
			}
		}
	}
}

func TestBrowserReviewFormalDispatch(t *testing.T) {
	for _, tc := range []struct{ brand, action string }{
		{anfToolkitBrand, "complete"}, {hcoToolkitBrand, "complete"},
		{anfToolkitBrand, "cancel-queued"}, {anfToolkitBrand, "cancel-running"}, {anfToolkitBrand, "expire"},
	} {
		brand, action := tc.brand, tc.action
		name := brand
		if action != "complete" {
			name += "-" + action
		}
		t.Run(name, func(t *testing.T) {
			f := newReleasedReviewFixture(t, brand)
			const id = "browser-test"
			req := f.workspaceRequest(id)
			var view map[string]any
			if err := json.Unmarshal(req.Summary, &view); err != nil {
				t.Fatal(err)
			}
			view["preparation_state"] = "DRAFT"
			view["created_at"] = now().UTC().Format(time.RFC3339Nano)
			view["brand"] = strings.TrimSuffix(releasedReviewShop(brand), "0S01")
			task := map[string]any{}
			refresh := func() {
				for k, v := range view {
					if k != "browser_job" {
						task[k] = v
					}
				}
				req.Summary = mustJSON(view)
				req.Payload = mustJSON(map[string]any{"task": task})
			}
			refresh()
			rev := int64(1)
			write := func(code int) {
				t.Helper()
				refresh()
				f.send(t, "PUT", f.workspacePath()+"/"+id, "", f.workspace, replaceWorkspaceRequest{ExpectedRevision: rev, Summary: req.Summary, Payload: req.Payload}, code)
				if code == 200 {
					rev++
				}
			}
			f.send(t, "POST", f.workspacePath(), "", f.workspace, req, 201)
			intent := f.scope(id)
			intent["employee_id"] = "user"
			f.send(t, "POST", "/service-task-intents", "", f.workload, intent, 200)
			binding := f.scope(id)
			delete(binding, "task_id")
			f.send(t, "PUT", "/service-task-bindings/"+id, f.login, "", binding, 200)
			env := f.envelope(id)
			const submit = "/automation/my-review-executions"
			hash := textHash("preview")
			view["preparation_state"] = "FROZEN"
			view["execution_device"] = "browser"
			task["parameters"] = map[string]any{"activity_id": "P1"}
			task["_preparation_results"] = map[string]any{hash: map[string]any{"result": map[string]any{"preview_sha256": hash}}}
			write(200)
			f.send(t, "POST", submit, f.login, "", env, 503)
			env["task_type"] = browserReviewType
			f.send(t, "POST", submit, f.login, "", env, 503)
			task["dispatch_issued_at"] = env["issued_at"]
			write(200)
			scheduled := brand == hcoToolkitBrand
			var receipt map[string]any
			var due time.Time
			if scheduled {
				due = now().Add(2 * time.Second)
				view["scheduled_for"] = due.Format(time.RFC3339Nano)
				write(200)
				f.send(t, "POST", "/automation/my-review-schedules", f.login, "", map[string]any{"envelope": env, "due_at": due.Add(-time.Minute)}, 409)
				receipt = f.send(t, "POST", "/automation/my-review-schedules", f.login, "", map[string]any{"envelope": env, "due_at": due}, 201)
			} else {
				receipt = f.send(t, "POST", submit, f.login, "", env, 202)
			}
			eid := receipt["execution_id"].(string)
			pages := f.send(t, "GET", "/me/platform-tasks?view=tasks", f.login, "", nil, 200)
			if items := mrItems(t, pages); len(items) != 1 || items[0]["execution_device"] != "browser" || items[0]["execution_id"] != eid {
				t.Fatal("browser task device missing from platform list")
			}
			if f.send(t, "GET", "/me/platform-tasks/"+eid, f.login, "", nil, 200)["execution_device"] != "browser" {
				t.Fatal("browser task device missing from platform detail")
			}
			check := func(state string) Execution {
				t.Helper()
				var ex Execution
				if err := f.a.DB.Take(&ex, "id = ?", eid).Error; err != nil || ex.Kind != browserReviewKind || ex.ResourceID != "" || ex.State != state {
					t.Fatal(err, ex.State, ex.Kind)
				}
				return ex
			}
			adminLogin := portableTestProof(t)
			if err := f.a.DB.Create(&LoginSession{SessionHash: textHash(adminLogin), CSRFHash: textHash("fixture-csrf"), EmployeeID: "admin", Active: true, ExpiresAt: now().Add(time.Hour)}).Error; err != nil {
				t.Fatal(err)
			}
			detail := func(state string) {
				t.Helper()
				data := f.send(t, "GET", reviewCollectionPath(false, brand, id), f.login, "", nil, 200)
				if data["execution_device"] != "browser" || data["execution_id"] != eid || data["state"] != state || data["start_status"] != nil || data["review_outcome"] != "UNKNOWN" {
					t.Fatal("browser projection", data)
				}
				admin := f.send(t, "GET", reviewCollectionPath(true, brand, "")+"&state="+state, adminLogin, "", nil, 200)
				if items := mrItems(t, admin); len(items) != 1 || items[0]["state"] != state || items[0]["execution_device"] != "browser" || items[0]["start_status"] != nil {
					t.Fatal("admin projection", admin)
				}
			}
			view["execution_id"] = eid
			write(200)
			grant := map[string]any{"brand_id": brand, "application_id": anfHcoToolkitApp, "task_id": id, "code_challenge": reviewProofDigest(portableTestProof(t))}
			f.send(t, "POST", "/automation/my-review-session-grants", f.login, "", grant, 404)
			job := map[string]any{"preparation_id": id, "execution_id": "foreign", "brand": view["brand"], "activity_id": "P1", "preview_sha256": hash, "status": "QUEUED"}
			view["browser_job"] = job
			task["_browser_job"] = job
			write(409)
			job["execution_id"] = eid
			job["preview_sha256"] = textHash("other")
			write(409)
			job["preview_sha256"] = hash
			write(200)
			job["status"] = "RUNNING"
			job["claim_digest"] = textHash("claim")
			job["expires_at"] = now().Add(time.Minute).Unix()
			if scheduled {
				write(409)
				ex := check("SCHEDULED")
				detail("SCHEDULED")
				advance, err := reviewAdvanceText(f.a.DB, ex, TaskNotificationRecipientBinding{Kind: "person", EmployeeID: "user"})
				if err != nil || !strings.Contains(advance, "中台和先锋") || strings.Contains(advance, "电脑") {
					t.Fatal(err, advance)
				}
				advanceCards := &cardCapture{}
				f.a.sendNotificationCard(context.Background(), advanceCards, ex, TaskNotificationRecipientBinding{Kind: "person", EmployeeID: "user"}, TaskNotification{Kind: "person", Trigger: reviewAdvance, Text: advance})
				if len(advanceCards.cards) != 1 || !strings.Contains(advanceCards.cards[0].title, "定时复查即将开始") || !strings.Contains(advanceCards.cards[0].body, "中台和先锋") {
					t.Fatal(advanceCards.cards)
				}
				time.Sleep(time.Until(due) + time.Millisecond*5)
				if err := f.a.DispatchReviewSchedules(context.Background()); err != nil {
					t.Fatal(err)
				}
			}
			exQueued := check("QUEUED")
			detail("QUEUED")
			shop := AccountLock{AccountRef: exQueued.AccountRef, ExecutionID: "other", Fence: 5}
			if err := f.a.DB.Create(&shop).Error; err != nil {
				t.Fatal(err)
			}
			assertShop := func(id string, fence int64) {
				t.Helper()
				var lock AccountLock
				if err := f.a.DB.First(&lock, "account_ref = ?", exQueued.AccountRef).Error; err != nil || lock.Fence != fence || lock.ExecutionID != id {
					t.Fatal("unexpected shop lock", lock, err)
				}
			}
			cancel := func() {
				t.Helper()
				state := "QUEUED"
				if action == "cancel-running" {
					state = "RUNNING"
				}
				ex := check(state)
				denied := f.send(t, "POST", "/automation/executions/"+eid+"/cancellations", adminLogin, "", map[string]any{
					"brand_id": brand, "expected_revision": ex.Revision, "reason_code": "operator-request", "idempotency_key": newID(),
				}, 409)
				if denied["error"].(map[string]any)["code"] != "USE_BROWSER_REVIEW_CANCELLATION" || check(state).Revision != ex.Revision {
					t.Fatal("generic cancellation changed a browser task")
				}
				view["state"] = "CANCELLED"
				delete(job, "claim_digest")
				job["status"], job["stage"], job["expires_at"] = "CANCELLED", "CANCELLED", 0
				write(200)
				write(200)
				check("CANCELLED")
				detail("CANCELLED")
				job["status"], job["claim_digest"], job["expires_at"] = "RUNNING", textHash("claim"), now().Add(time.Minute).Unix()
				write(409)
			}
			if action == "cancel-queued" {
				cancel()
				assertShop("other", 5)
				return
			}
			write(409)
			check("QUEUED")
			assertShop("other", 5)
			shop.ExecutionID = ""
			if err := f.a.DB.Save(&shop).Error; err != nil {
				t.Fatal(err)
			}
			view["state"] = "WAITING_FOR_USER"
			job["stage"] = "LOGIN_REQUIRED"
			write(200)
			detail("WAITING_FOR_USER")
			assertShop(eid, 6)
			other := exQueued
			other.ID = "next"
			if err := syncBrowserStore(f.a.DB, &other, "RUNNING"); err == nil {
				t.Fatal("second task took the occupied shop")
			}
			assertShop(eid, 6)
			view["state"] = "RUNNING"
			job["stage"] = "READ"
			write(200)
			detail("RUNNING")
			exRunning := check("RUNNING")
			expired := now().Add(-time.Second)
			exRunning.LeaseExpiresAt = &expired
			out := map[string]any{}
			var bindingRow serviceTaskBinding
			if err := f.a.DB.Take(&bindingRow, "execution_id = ?", eid).Error; err != nil {
				t.Fatal(err)
			}
			if !projectBrowserReviewState(out, view, bindingRow, exRunning) || out["state"] != "FAILED" {
				t.Fatal("expired lease", out)
			}
			if action == "cancel-running" || action == "expire" {
				if action == "cancel-running" {
					cancel()
				} else {
					if err := f.a.DB.Model(&Execution{}).Where("id = ?", eid).Update("lease_expires_at", expired).Error; err != nil {
						t.Fatal(err)
					}
					write(409)
					stale := f.send(t, "GET", reviewCollectionPath(true, brand, id)+"&date_basis=task_created", adminLogin, "", nil, 200)
					if stale["state"] != "FAILED" {
						t.Fatal("expired browser appeared to run", stale)
					}
					if err := f.a.expireWorkspaceExecutions(f.a.DB); err != nil {
						t.Fatal(err)
					}
					check("FAILED")
					write(409)
				}
				assertShop("", 6)
				if err := syncBrowserStore(f.a.DB, &other, "RUNNING"); err != nil {
					t.Fatal("shop not released", err)
				}
				if err := syncBrowserStore(f.a.DB, &exRunning, "CANCELLED"); err == nil {
					t.Fatal("late cancellation changed the new lock")
				}
				assertShop("next", 7)
				return
			}
			job["claim_digest"] = textHash("stale")
			write(409)
			job["claim_digest"] = textHash("claim")
			view["state"] = "INCOMPLETE"
			job["status"] = "COMPLETED"
			job["read"] = 2
			job["total"] = 2
			job["capture_digest"] = textHash("capture")
			write(409)
			for _, invalid := range []int{0, 100001} {
				job["read"], job["total"] = invalid, invalid
				job["result"] = map[string]any{"activity_id": "P1", "preview_sha256": hash, "total": invalid}
				write(409)
			}
			job["read"], job["total"] = 2, 2
			job["result"] = map[string]any{"activity_id": "P1", "preview_sha256": hash, "total": 2}
			write(200)
			ex := check("EXECUTION_COMPLETED")
			assertShop("", 6)
			admin := f.send(t, "GET", reviewCollectionPath(true, brand, id)+"&date_basis=task_created", adminLogin, "", nil, 200)
			trace := admin["trace"].(map[string]any)["audit_events"].(map[string]any)
			count := 0
			for _, event := range mrItems(t, trace) {
				if event["action"] == "automation.execution.browser" {
					count++
				}
			}
			if count != 2 || admin["state"] != "INCOMPLETE" || admin["review_outcome"] != "UNKNOWN" {
				t.Fatal("browser execution trace", trace, admin["state"])
			}
			statsPath := reviewCollectionPath(true, brand, "summary") + "&date_basis=task_created"
			stats := f.send(t, "GET", statsPath, adminLogin, "", nil, 200)
			if stats["technical_failure_count"] != float64(0) || stats["collection_complete"] != float64(1) || stats["outcomes"].(map[string]any)["UNKNOWN"] != float64(1) || stats["business_difference_count"] != float64(0) {
				t.Fatal("browser confirmation was mistaken for technical failure", stats)
			}
			if f.send(t, "GET", statsPath+"&exception=technical_failure", adminLogin, "", nil, 200)["total"] != float64(0) {
				t.Fatal("returned browser comparison appeared in technical failures")
			}
			message, err := f.a.reviewNotificationText(f.a.DB, ex, TaskNotificationRecipientBinding{Kind: "person", EmployeeID: "user"})
			if err != nil || !strings.Contains(message, "结果已回传") || strings.Contains(message, "通过") {
				t.Fatal(err, message)
			}
			detail("INCOMPLETE")
			f.a.Config.PublicOrigin = "https://" + shanghaiPortalHost
			sender := &cardCapture{}
			for _, to := range []string{"user", "recipient"} {
				f.a.sendNotificationCard(context.Background(), sender, ex, TaskNotificationRecipientBinding{Kind: "person", EmployeeID: to}, TaskNotification{Kind: "person", Trigger: "RESULT:00", Text: message})
			}
			if len(sender.cards) != 2 || !strings.Contains(sender.cards[0].title, "复查结果待核实") || sender.cards[0].link != f.a.Config.PublicOrigin+"/workspace/history?brand_id="+brand || sender.cards[1].link != "" || strings.Contains(sender.cards[1].title, "复查完成") {
				t.Fatal(sender.cards)
			}
			job["status"] = "RUNNING"
			write(409)
			check("EXECUTION_COMPLETED")
		})
	}
}
