//go:build baseplatform

package core

import (
	"encoding/json"
	"strconv"
	"strings"
	"testing"
)

func TestBioreDeviceAdmission(t *testing.T) {
	f := newP4RegisteredFixture(t, "biore")
	if !f.a.registeredPilotScope(f.brand, f.app) || f.a.registeredPilotScope(bapeToolkitBrand, f.app) {
		t.Fatal("bad enrollment")
	}
	task, eid := f.queueBiore(t)
	f.claimReview(t, task, eid)
}
func (f p4RegisteredFixture) queueBiore(t *testing.T) (string, string) {
	t.Helper()
	task := newID()
	in := f.source(task)
	var payload, summary map[string]any
	if json.Unmarshal(in.Payload, &payload) != nil || json.Unmarshal(in.Summary, &summary) != nil {
		t.Fatal("invalid fixture")
	}
	raw := payload["task"].(map[string]any)
	src := map[string]any{"sha256": textHash(task), "name": "synthetic.xlsx", "size": len(task)}
	raw["source"] = src
	raw["calculation_owner"] = "functions"
	raw["standard_sha256"] = ""
	raw["state"] = "AWAITING_UPLOAD"
	summary["state"] = raw["state"]
	summary["standard_sha256"] = ""
	summary["review_result"].(map[string]any)["standard_sha256"] = ""
	in.Payload, in.Summary = mustJSON(payload), mustJSON(summary)
	f.send(t, "POST", f.workspacePath(), "", f.workspace, in, 201)
	scope := SharedTaskScope{ModuleID: "P4", BrandID: f.brand, ApplicationID: f.app, TaskID: task}
	intent := map[string]any{"module_id": "P4", "brand_id": f.brand, "application_id": f.app, "task_id": task, "employee_id": "user"}
	f.send(t, "POST", "/service-task-intents", "", f.workload, intent, 200)
	f.send(t, "PUT", "/service-task-bindings/"+task, f.login, "", map[string]any{"module_id": "P4", "brand_id": f.brand, "application_id": f.app}, 200)
	credential := f.send(t, "POST", "/service-credentials", "", f.workload, scope, 200)["access_token"].(string)
	operation := "original-" + task
	file := archiveTestRequest(t, f.a, "PUT", "/service-file-uploads/"+operation, credential, strings.NewReader(task), map[string]string{
		"Content-Type": "application/octet-stream", "Content-Disposition": "attachment; filename=synthetic.xlsx", "X-File-Role": "original", "X-File-SHA256": textHash(task), "X-File-Size": strconv.Itoa(len(task))}, 201)
	src["file_id"] = file["file_id"]
	input := copyMap(src)
	input["operation_id"] = operation
	payload["archive"] = map[string]any{"inputs": map[string]any{"state": "VERIFIED", "files": []any{input}}}
	raw["state"] = "AWAITING_CONFIRMATION"
	replace := func(version int64, code int) {
		summary["state"] = raw["state"]
		f.send(t, "PUT", f.workspacePath()+"/"+task, "", f.workspace, replaceWorkspaceRequest{ExpectedRevision: version, Payload: mustJSON(payload), Summary: mustJSON(summary)}, code)
	}
	replace(1, 200)
	envelope := f.envelope(task)
	if f.a.admittedReviewRequest(f.a.DB, envelope, "user") {
		t.Fatal("unconfirmed execution")
	}
	pin := textHash("approved plan")
	standard := map[string]any{"standard_id": textHash(task), "sha256": pin}
	manifest := digest([]string{"task:" + task, pin})
	payload["preview"] = map[string]any{"plan": map[string]any{"shop_name": "碧柔官方旗舰店"}, "standard": standard, "input_manifest_ref": manifest}
	raw["standard"], raw["standard_sha256"], raw["input_manifest_ref"], raw["confirmed_at"], raw["state"] = standard, pin, "wrong", "2026-12-16T00:00:00Z", "PREPARED"
	summary["standard_sha256"] = pin
	summary["review_result"].(map[string]any)["standard_sha256"] = pin
	replace(2, 503)
	raw["input_manifest_ref"] = manifest
	replace(2, 200)
	path := "/automation/my-review-executions/" + task + "?brand_id=" + f.brand + "&application_id=" + f.app
	f.send(t, "GET", path, f.login, "", nil, 404)
	eid := f.send(t, "POST", "/automation/my-review-executions", f.login, "", envelope, 202)["execution_id"].(string)
	got := f.send(t, "GET", path, f.login, "", nil, 200)
	if got["execution_id"] != eid || got["task_id"] != task || got["source_application"] != "ops-p4-review" {
		t.Fatal("wrong dispatch receipt")
	}
	return task, eid
}
