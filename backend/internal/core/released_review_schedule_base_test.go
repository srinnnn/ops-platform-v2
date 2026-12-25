//go:build baseplatform

package core

import (
	"context"
	"encoding/json"
	"net/url"
	"sync"
	"testing"
	"time"
)

func (f releasedReviewFixture) prepareSchedule(t *testing.T, task string, due time.Time) map[string]any {
	t.Helper()
	f.send(t, "POST", f.workspacePath(), "", f.workspace, f.workspaceRequest(task), 201)
	intent := f.scope(task)
	intent["employee_id"] = "user"
	f.send(t, "POST", "/service-task-intents", "", f.workload, intent, 200)
	binding := f.scope(task)
	delete(binding, "task_id")
	f.send(t, "PUT", "/service-task-bindings/"+task, f.login, "", binding, 200)
	absent := f.send(t, "GET", "/automation/my-review-executions/"+task+"?brand_id="+f.brand+"&application_id="+"p4-paired-review", f.login, "", nil, 404)
	if absent["error"].(map[string]any)["code"] != "RESOURCE_NOT_FOUND" {
		t.Fatal("not exact active-binding absence", absent)
	}
	env := f.envelope(task)
	env["expires_at"] = due.Add(2 * time.Hour).Format(time.RFC3339Nano)
	input := map[string]any{"due_at": due, "envelope": env}
	receipt := f.send(t, "POST", "/automation/my-review-schedules", f.login, "", input, 201)
	confirmed := f.send(t, "GET", "/automation/my-review-executions/"+task+"?brand_id="+f.brand+"&application_id="+"p4-paired-review", f.login, "", nil, 200)
	if confirmed["execution_id"] != receipt["execution_id"] || confirmed["dispatch_state"] != "SCHEDULED" {
		t.Fatal("execution readback disagrees", confirmed, receipt)
	}
	if duplicate := f.send(t, "POST", "/automation/my-review-schedules", f.login, "", input, 201); duplicate["schedule_id"] != receipt["schedule_id"] || duplicate["execution_id"] != receipt["execution_id"] {
		t.Fatal("not original schedule", duplicate)
	}
	// Mirror only the ordinary P4 public summary; Core GET must not rewrite it.
	var row serviceTaskWorkspace
	scope := workspaceScope{service: f.a.Config.SharedWorkload.ServiceID, module: "P4", brand: f.brand, app: "p4-paired-review"}
	if err := f.a.DB.Take(&row, "task_key = ?", scope.key("task", task)).Error; err != nil {
		t.Fatal(err)
	}
	var summary map[string]any
	if err := json.Unmarshal([]byte(row.Summary), &summary); err != nil {
		t.Fatal(err)
	}
	summary["state"] = "SCHEDULED"
	summary["schedule_id"] = receipt["schedule_id"]
	summary["execution_id"] = receipt["execution_id"]
	summary["scheduled_for"] = due.Format(time.RFC3339Nano)
	summary["schedule_status"] = "SCHEDULED"
	if err := f.a.DB.Model(&row).Update("summary", string(mustJSON(summary))).Error; err != nil {
		t.Fatal(err)
	}
	return receipt
}

func TestReleasedReviewScheduleRealDueThenFreshGrantAndClaim(t *testing.T) {
	for _, brand := range []string{"11111111111111111111111111111111", "22222222222222222222222222222222"} {
		t.Run(brand, func(t *testing.T) {
			f := newReleasedReviewFixture(t, brand)
			due := now().Add(2 * time.Second)
			receipt := f.prepareSchedule(t, "scheduled", due)
			if !f.a.ReviewScheduleDispatchEnabled() {
				t.Fatal("approved scheduler unavailable")
			}
			proof := portableTestProof(t)
			approval := map[string]any{"brand_id": brand, "application_id": "p4-paired-review", "task_id": "scheduled", "code_challenge": reviewProofDigest(proof)}
			f.send(t, "POST", "/automation/my-review-session-grants", f.login, "", approval, 409)
			var grants int64
			if err := f.a.DB.Model(&reviewSessionGrant{}).Count(&grants).Error; err != nil || grants != 0 {
				t.Fatal("early grant", err, grants)
			}
			if err := f.a.DispatchReviewSchedules(context.Background()); err != nil {
				t.Fatal(err)
			}
			var before Execution
			if err := f.a.DB.Take(&before, "id = ?", receipt["execution_id"]).Error; err != nil || before.State != "SCHEDULED" {
				t.Fatal(err, before.State)
			}
			f.send(t, "GET", reviewCollectionPath(false, brand, "scheduled"), f.login, "", nil, 200)
			time.Sleep(time.Until(due) + 20*time.Millisecond)
			replica, err := NewApp(f.a.Config, f.a.DB, f.a.Vault, nil)
			if err != nil {
				t.Fatal(err)
			}
			var wg sync.WaitGroup
			failures := make(chan error, 2)
			for _, app := range []*App{f.a, replica} {
				wg.Add(1)
				go func(a *App) { defer wg.Done(); failures <- a.DispatchReviewSchedules(context.Background()) }(app)
			}
			wg.Wait()
			close(failures)
			for err := range failures {
				if err != nil {
					t.Fatal(err)
				}
			}
			var ex Execution
			if err := f.a.DB.Take(&ex, "id = ?", receipt["execution_id"]).Error; err != nil || ex.State != "QUEUED" || ex.Revision != before.Revision+1 {
				t.Fatal(err, ex)
			}
			// The old unredeemable early approval was never created; obtain a new one now.
			f.send(t, "POST", "/automation/my-review-session-grants", f.login, "", approval, 200)
			grant := f.send(t, "POST", "/automation/review-session-grants/redeem", "", "", map[string]any{"code_verifier": proof, "runtime_version": "1.0.0", "capabilities": []string{"review"}}, 200)
			resource, token := grant["resource_id"].(string), grant["device_bearer"].(string)
			path := "/automation/resources/" + resource
			res := f.send(t, "GET", path, "", token, nil, 200)
			hb := f.send(t, "POST", path+"/heartbeats", "", token, map[string]any{"resource_generation": 1, "expected_revision": res["revision"], "event_id": newID(), "runtime_version": "1.0.0", "observed_at": now().Format(time.RFC3339Nano)}, 200)
			assignment := f.send(t, "POST", path+"/claims", "", token, map[string]any{"resource_generation": 1, "expected_revision": hb["revision"], "idempotency_key": newID()}, 200)["assignment"].(map[string]any)
			if assignment["execution_id"] != receipt["execution_id"] || assignment["task_id"] != "scheduled" {
				t.Fatal(assignment)
			}
			var count int64
			if err := f.a.DB.Model(&Execution{}).Where("id = ?", receipt["execution_id"]).Count(&count).Error; err != nil || count != 1 {
				t.Fatal(err, count)
			}
		})
	}
}

func TestReleasedReviewScheduleReadProjectionFiltersDerivedStateWithoutWrites(t *testing.T) {
	f := newReleasedReviewFixture(t, "11111111111111111111111111111111")
	due := now().Add(time.Minute)
	receipt := f.prepareSchedule(t, "scheduled", due)
	before := f.send(t, "GET", reviewCollectionPath(false, f.brand, "scheduled"), f.login, "", nil, 200)
	if before["state"] != "SCHEDULED" || before["schedule_status"] != "SCHEDULED" {
		t.Fatal(before)
	}
	if err := f.a.DB.Model(&reviewSchedule{}).Where("id = ?", receipt["schedule_id"]).Update("due_at", now().Add(-time.Second)).Error; err != nil {
		t.Fatal(err)
	}
	// Keep the original due time in the authority and summary equal while moving
	// the execution boundary with an explicit synthetic row transition.
	if err := f.a.DB.Model(&reviewSchedule{}).Where("id = ?", receipt["schedule_id"]).Updates(map[string]any{"due_at": due, "status": "DISPATCHED"}).Error; err != nil {
		t.Fatal(err)
	}
	if err := f.a.DB.Model(&Execution{}).Where("id = ?", receipt["execution_id"]).Update("state", "QUEUED").Error; err != nil {
		t.Fatal(err)
	}
	var row serviceTaskWorkspace
	if err := f.a.DB.Take(&row, "task_id = ?", "scheduled").Error; err != nil {
		t.Fatal(err)
	}
	original := string(row.Summary)
	revision := row.Revision
	for _, admin := range []bool{false, true} {
		actor := f.login
		if admin {
			login := portableTestProof(t)
			if err := f.a.DB.Create(&LoginSession{SessionHash: textHash(login), CSRFHash: textHash("fixture-csrf"), EmployeeID: "admin", Active: true, ExpiresAt: now().Add(time.Hour)}).Error; err != nil {
				t.Fatal(err)
			}
			actor = login
		}
		list := f.send(t, "GET", reviewCollectionPath(admin, f.brand, "")+"&state=QUEUED&limit=1", actor, "", nil, 200)
		items := list["items"].([]any)
		if len(items) != 1 || items[0].(map[string]any)["state"] != "QUEUED" {
			t.Fatal(list)
		}
		if old := f.send(t, "GET", reviewCollectionPath(admin, f.brand, "")+"&state=SCHEDULED&limit=1", actor, "", nil, 200); len(old["items"].([]any)) != 0 {
			t.Fatal(old)
		}
	}
	if err := f.a.DB.Take(&row, "task_id = ?", "scheduled").Error; err != nil || string(row.Summary) != original || row.Revision != revision {
		t.Fatal("GET wrote workspace", err)
	}
}

func TestReleasedReviewSchedulePaginationUsesDerivedState(t *testing.T) {
	f := newReleasedReviewFixture(t, "11111111111111111111111111111111")
	due := now().Add(time.Minute)
	for _, task := range []string{"queued-first", "not-due", "queued-last"} {
		receipt := f.prepareSchedule(t, task, due)
		if task != "not-due" {
			if err := f.a.DB.Model(&reviewSchedule{}).Where("id = ?", receipt["schedule_id"]).Update("status", "DISPATCHED").Error; err != nil {
				t.Fatal(err)
			}
			if err := f.a.DB.Model(&Execution{}).Where("id = ?", receipt["execution_id"]).Update("state", "QUEUED").Error; err != nil {
				t.Fatal(err)
			}
		}
	}
	path := reviewCollectionPath(false, f.brand, "") + "&state=QUEUED&limit=1"
	first := f.send(t, "GET", path, f.login, "", nil, 200)
	items := first["items"].([]any)
	if len(items) != 1 || items[0].(map[string]any)["task_id"] != "queued-last" {
		t.Fatal(first)
	}
	cursor, ok := first["next_cursor"].(string)
	if !ok || cursor == "" {
		t.Fatal(first)
	}
	second := f.send(t, "GET", path+"&cursor="+url.QueryEscape(cursor), f.login, "", nil, 200)
	items = second["items"].([]any)
	if len(items) != 1 || items[0].(map[string]any)["task_id"] != "queued-first" || second["next_cursor"] != nil {
		t.Fatal(second)
	}
}

func TestReleasedReviewScheduleSkipsOldQueueWithoutStarvingNewWork(t *testing.T) {
	f := newReleasedReviewFixture(t, "11111111111111111111111111111111")
	receipt := f.prepareSchedule(t, "new-task", now().Add(time.Minute))
	if err := f.a.DB.Model(&reviewSchedule{}).Where("id = ?", receipt["schedule_id"]).Update("due_at", now().Add(-time.Second)).Error; err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 101; i++ {
		id := newID()
		ex := Execution{ID: id, State: "SCHEDULED", Revision: 1, ExpiresAt: now().Add(time.Hour)}
		if err := f.a.DB.Create(&ex).Error; err != nil {
			t.Fatal(err)
		}
		row := reviewSchedule{ID: newID(), TaskID: id, EmployeeID: "user", BrandID: f.brand, ApplicationID: "p4-paired-review", BindingRevision: 1, DueAt: now().Add(-time.Hour), Status: "SCHEDULED", ExecutionID: id, RequestHash: textHash(id)}
		if err := f.a.DB.Create(&row).Error; err != nil {
			t.Fatal(err)
		}
	}
	if err := f.a.DispatchReviewSchedules(context.Background()); err != nil {
		t.Fatal(err)
	}
	var plan reviewSchedule
	if err := f.a.DB.Take(&plan, "id = ?", receipt["schedule_id"]).Error; err != nil || plan.Status != "DISPATCHED" {
		t.Fatal(err, plan)
	}
	var untouched int64
	if err := f.a.DB.Model(&reviewSchedule{}).Where("status = ?", "SCHEDULED").Count(&untouched).Error; err != nil || untouched != 101 {
		t.Fatal("historical rows changed", err, untouched)
	}
}

func TestReleasedReviewScheduleReauthorizationExpiryCancellationAndDefaultIsolation(t *testing.T) {
	for _, change := range []string{"revoked", "expired", "cancelled", "legacy", "default-off"} {
		t.Run(change, func(t *testing.T) {
			f := newReleasedReviewFixture(t, "11111111111111111111111111111111")
			receipt := f.prepareSchedule(t, "scheduled", now().Add(time.Minute))
			if err := f.a.DB.Model(&reviewSchedule{}).Where("id = ?", receipt["schedule_id"]).Update("due_at", now().Add(-time.Second)).Error; err != nil {
				t.Fatal(err)
			}
			switch change {
			case "revoked":
				if err := f.a.DB.Model(&Grant{}).Where("employee_id = ? AND brand_id = ?", "user", f.brand).Update("status", "REVOKED").Error; err != nil {
					t.Fatal(err)
				}
			case "expired":
				if err := f.a.DB.Model(&serviceTaskBinding{}).Where("execution_id = ?", receipt["execution_id"]).Update("expires_at", now().Add(-time.Second)).Error; err != nil {
					t.Fatal(err)
				}
			case "cancelled":
				f.send(t, "POST", "/automation/my-review-schedules/"+receipt["schedule_id"].(string)+"/cancellations", f.login, "", nil, 200)
			case "legacy":
				var row serviceTaskWorkspace
				if err := f.a.DB.Take(&row, "task_id = ?", "scheduled").Error; err != nil {
					t.Fatal(err)
				}
				var summary map[string]any
				_ = json.Unmarshal([]byte(row.Summary), &summary)
				delete(summary, "execution_contract")
				if err := f.a.DB.Model(&row).Update("summary", string(mustJSON(summary))).Error; err != nil {
					t.Fatal(err)
				}
			case "default-off":
				f.a.Config.ReleasedReviewScopes = nil
			}
			if err := f.a.DispatchReviewSchedules(context.Background()); err != nil {
				t.Fatal(err)
			}
			var ex Execution
			var plan reviewSchedule
			if err := f.a.DB.Take(&ex, "id = ?", receipt["execution_id"]).Error; err != nil {
				t.Fatal(err)
			}
			if err := f.a.DB.Take(&plan, "id = ?", receipt["schedule_id"]).Error; err != nil {
				t.Fatal(err)
			}
			if change == "legacy" || change == "default-off" {
				if ex.State != "SCHEDULED" || plan.Status != "SCHEDULED" {
					t.Fatal("historical/default state changed", ex.State, plan.Status)
				}
			} else if ex.State != "CANCELLED" || plan.Status != (map[string]string{"revoked": "BLOCKED", "expired": "BLOCKED", "cancelled": "CANCELLED"})[change] {
				t.Fatal(ex.State, plan.Status)
			}
		})
	}
	if _, covered := receiptRouteFor("POST /api/core/v1/automation/my-review-schedules"); covered {
		t.Fatal("test must not claim new four-state receipt coverage")
	}
}

func TestReleasedReviewScheduleUnknownCommitIsReadableWithoutRememberOrCacheWrites(t *testing.T) {
	f := newReleasedReviewFixture(t, "11111111111111111111111111111111")
	due := now().Add(time.Minute)
	receipt := f.prepareSchedule(t, "unknown-commit", due)
	var row serviceTaskWorkspace
	if err := f.a.DB.Take(&row, "task_id = ?", "unknown-commit").Error; err != nil {
		t.Fatal(err)
	}
	var summary map[string]any
	_ = json.Unmarshal([]byte(row.Summary), &summary)
	for _, key := range []string{"schedule_id", "execution_id", "schedule_status"} {
		delete(summary, key)
	}
	summary["state"] = "PREPARED"
	if err := f.a.DB.Model(&row).Update("summary", string(mustJSON(summary))).Error; err != nil {
		t.Fatal(err)
	}
	original := string(mustJSON(summary))
	revision := row.Revision
	detail := f.send(t, "GET", reviewCollectionPath(false, f.brand, "unknown-commit"), f.login, "", nil, 200)
	if detail["state"] != "SCHEDULED" || detail["schedule_id"] != receipt["schedule_id"] || detail["execution_id"] != receipt["execution_id"] {
		t.Fatal(detail)
	}
	list := f.send(t, "GET", reviewCollectionPath(false, f.brand, "")+"&state=SCHEDULED", f.login, "", nil, 200)
	if len(list["items"].([]any)) != 1 {
		t.Fatal(list)
	}
	if err := f.a.DB.Take(&row, "task_id = ?", "unknown-commit").Error; err != nil || string(row.Summary) != original || row.Revision != revision {
		t.Fatal("GET remembered source", err, row)
	}
}

func TestReleasedReviewScheduleIntentAndImmediateAdmissionAreMutuallyExclusive(t *testing.T) {
	for _, winner := range []string{"scheduled", "immediate"} {
		t.Run(winner, func(t *testing.T) {
			f := newReleasedReviewFixture(t, "11111111111111111111111111111111")
			task := "mutual-mode"
			if winner == "immediate" {
				f.queue(t, task)
			} else {
				f.send(t, "POST", f.workspacePath(), "", f.workspace, f.workspaceRequest(task), 201)
				intent := f.scope(task)
				intent["employee_id"] = "user"
				f.send(t, "POST", "/service-task-intents", "", f.workload, intent, 200)
				binding := f.scope(task)
				delete(binding, "task_id")
				f.send(t, "PUT", "/service-task-bindings/"+task, f.login, "", binding, 200)
			}
			var row serviceTaskWorkspace
			if err := f.a.DB.Take(&row, "task_id = ?", task).Error; err != nil {
				t.Fatal(err)
			}
			var payload, summary map[string]any
			_ = json.Unmarshal([]byte(row.Payload), &payload)
			_ = json.Unmarshal([]byte(row.Summary), &summary)
			due := now().Add(time.Hour).Format(time.RFC3339Nano)
			summary["scheduled_for"] = due
			payload["task"].(map[string]any)["scheduled_for"] = due
			want := 200
			if winner == "immediate" {
				want = 409
			}
			f.send(t, "PUT", f.workspacePath()+"/"+task, "", f.workspace, replaceWorkspaceRequest{ExpectedRevision: row.Revision, Payload: mustJSON(payload), Summary: mustJSON(summary)}, want)
			if winner == "scheduled" {
				unknown := f.send(t, "GET", reviewCollectionPath(false, f.brand, task), f.login, "", nil, 200)
				if unknown["state"] != "UNKNOWN" || unknown["execution_id"] != nil || unknown["schedule_id"] != nil {
					t.Fatal(unknown)
				}
				f.send(t, "POST", "/automation/my-review-executions", f.login, "", f.envelope(task), 409)
				var count int64
				f.a.DB.Model(&Execution{}).Count(&count)
				if count != 0 {
					t.Fatal("reserved future intent ran immediately", count)
				}
			} else {
				if err := f.a.DB.Take(&row, "task_id = ?", task).Error; err != nil {
					t.Fatal(err)
				}
				var saved map[string]any
				_ = json.Unmarshal([]byte(row.Summary), &saved)
				if saved["scheduled_for"] != nil {
					t.Fatal("immediate task converted", saved)
				}
			}
		})
	}
}
