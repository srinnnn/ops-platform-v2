//go:build baseplatform

package core

import (
	"fmt"
	"testing"
	"time"
)

func TestP4TenAutomaticHandoffs(t *testing.T) {
	for _, tool := range []string{"export", "coupon", "workbook"} {
		t.Run(tool, func(t *testing.T) {
			f, c := pilotStartFixture(t, tool)
			pending := map[string]string{}
			for i := 0; i < 10; i++ {
				task := fmt.Sprintf("handoff-%02d", i)
				f.send(t, "POST", f.workspacePath(), "", f.workspace, f.source(task), 201)
				f.prepareOriginal(t, task)
				id := f.send(t, "POST", "/automation/my-review-executions", f.login, "", f.envelope(task), 202)["execution_id"].(string)
				f.send(t, "POST", startPath, f.login, "", reviewStart{BindingID: c.device.ID, Generation: 1, BrandID: f.brand, ApplicationID: f.app, TaskID: task, ExecutionID: id}, 200)
				pending[id] = task
			}
			for len(pending) > 0 {
				proof := portableTestProof(t)
				out := c.pilotPoll(t, proof, true)
				id := out["execution_id"].(string)
				task, ok := pending[id]
				if !ok || out["task_id"] != task {
					t.Fatal("duplicate or mismatched assignment", id)
				}
				grant := f.send(t, "POST", "/automation/review-session-grants/redeem", "", "", map[string]any{"code_verifier": proof}, 200)
				res := grant["resource_id"].(string)
				path := "/automation/resources/" + res
				token := grant["device_bearer"].(string)
				hb := f.send(t, "POST", path+"/heartbeats", "", token, map[string]any{"resource_generation": 1, "expected_revision": 1, "event_id": newID(), "runtime_version": "1.0.0", "observed_at": now().Format(time.RFC3339Nano)}, 200)
				assignment := f.send(t, "POST", path+"/claims", "", token, map[string]any{"resource_generation": 1, "expected_revision": hb["revision"], "idempotency_key": newID()}, 200)["assignment"].(map[string]any)
				if assignment["execution_id"] != id || assignment["task_id"] != task {
					t.Fatal("wrong execution")
				}
				c.pilotPoll(t, portableTestProof(t), false)
				f.finishWithServiceReceipt(t, task, id, res, token, assignment)
				delete(pending, id)
			}
			c.pilotPoll(t, portableTestProof(t), false)
		})
	}
}
