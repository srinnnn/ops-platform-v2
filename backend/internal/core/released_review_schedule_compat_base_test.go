//go:build baseplatform

package core

import (
	"context"
	"encoding/json"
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
	absent := f.send(t, "GET", "/automation/my-review-executions/"+task+"?brand_id="+f.brand+"&application_id="+anfHcoToolkitApp, f.login, "", nil, 404)
	if absent["error"].(map[string]any)["code"] != "RESOURCE_NOT_FOUND" {
		t.Fatal("not exact active-binding absence", absent)
	}
	env := f.envelope(task)
	env["expires_at"] = due.Add(2 * time.Hour).Format(time.RFC3339Nano)
	input := map[string]any{"due_at": due, "envelope": env}
	receipt := f.send(t, "POST", "/automation/my-review-schedules", f.login, "", input, 201)
	confirmed := f.send(t, "GET", "/automation/my-review-executions/"+task+"?brand_id="+f.brand+"&application_id="+anfHcoToolkitApp, f.login, "", nil, 200)
	if confirmed["execution_id"] != receipt["execution_id"] || confirmed["dispatch_state"] != "SCHEDULED" {
		t.Fatal("execution readback disagrees", confirmed, receipt)
	}
	if duplicate := f.send(t, "POST", "/automation/my-review-schedules", f.login, "", input, 201); duplicate["schedule_id"] != receipt["schedule_id"] || duplicate["execution_id"] != receipt["execution_id"] {
		t.Fatal("not original schedule", duplicate)
	}
	// Mirror only the ordinary P4 public summary; Core GET must not rewrite it.
	var row serviceTaskWorkspace
	scope := workspaceScope{service: f.a.Config.SharedWorkload.ServiceID, module: "P4", brand: f.brand, app: anfHcoToolkitApp}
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

func TestReleasedReviewScheduleDueStillUsesExactTaskGrant(t *testing.T) {
	for _, brand := range []string{anfToolkitBrand, hcoToolkitBrand} {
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
			f.send(t, "POST", "/automation/my-review-session-grants", f.login, "", map[string]any{"brand_id": brand, "application_id": anfHcoToolkitApp, "task_id": "scheduled-task", "code_challenge": reviewProofDigest(proof)}, 200)
			f.send(t, "POST", "/automation/review-session-grants/redeem", "", "", map[string]any{"code_verifier": proof}, 200)
		})
	}
}
