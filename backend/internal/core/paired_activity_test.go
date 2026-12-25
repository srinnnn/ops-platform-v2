package core

import (
	"bytes"
	"errors"
	"net/http/httptest"
	"testing"
	"time"

	"gorm.io/gorm"
)

type reviewFixtureRequest func(*App, string, string, string, string, bool, any, int) map[string]any

func checkActivitySession(t *testing.T, a, replica *App, brand, app, workload, workspace, login string, send reviewFixtureRequest) {
	t.Helper()
	const prefix = "/api/core/v1/automation/"
	const taskID = "activity-list-fixture"
	shop := "PRIMARY0S01"
	if brand == "22222222222222222222222222222222" {
		shop = "PARTNER0S01"
	}
	scope := map[string]any{"brand_id": brand, "module_id": "P4", "application_id": app}
	intent := copyMap(scope)
	intent["task_id"], intent["employee_id"] = taskID, "user"
	archiveTestRequest(t, a, "POST", "/service-task-intents", workload, bytes.NewReader(mustJSON(intent)), nil, 200)
	send(a, "PUT", "/api/core/v1/service-task-bindings/"+taskID, login, "", true, scope, 200)
	req := armBody(brand, taskID)
	for k, v := range map[string]any{
		"source_application": "ops-p4-review", "task_type": primaryActivityList, "application_id": app,
		"task_id": taskID, "idempotency_key": taskID, "payload_ref": taskID, "execution_target": "EMPLOYEE_AGENT",
		"target_account_ref": digest([]string{brand, shop}), "required_runtime_capabilities": []string{primaryActivityList},
		"required_agent_version": primaryActivityAgent,
	} {
		req[k] = v
	}
	delete(req, "required_worker_version")
	submit := func(body map[string]any, status int) map[string]any {
		return send(a, "POST", prefix+"my-review-executions", login, "", true, body, status)
	}
	submit(req, 409)
	summary := map[string]any{"task_type": primaryActivityList, "brand_id": brand, "application_id": app, "shop_id": shop, "task_id": taskID, "employee_id": "user"}
	body := createWorkspaceRequest{TaskID: taskID, EmployeeID: "user", IdempotencyKey: taskID, RequestSHA256: textHash(taskID), Payload: mustJSON(map[string]any{"task": summary}), Summary: mustJSON(summary)}
	base := "/service-task-workspaces/P4/" + app + "/" + brand + "/tasks"
	archiveTestRequest(t, a, "POST", base, workspace, bytes.NewReader(mustJSON(body)), nil, 201)
	for field, wrong := range map[string]any{"required_runtime_capabilities": []string{"review"}, "required_agent_version": "1.0.0", "payload_ref": "another-task"} {
		w := copyMap(req)
		w[field] = wrong
		submit(w, 403)
	}
	w := copyMap(req)
	w["target_account_ref"] = "another-shop"
	submit(w, 409)
	w = copyMap(req)
	w["task_type"], w["required_runtime_capabilities"], w["required_agent_version"] = "review", []string{"review"}, "1.0.0"
	submit(w, 409)
	execution := submit(req, 202)["execution_id"].(string)
	summary["execution_id"] = execution
	updated := replaceWorkspaceRequest{ExpectedRevision: 1, Payload: mustJSON(map[string]any{"task": summary}), Summary: mustJSON(summary)}
	archiveTestRequest(t, replica, "PUT", base+"/"+taskID, workspace, bytes.NewReader(mustJSON(updated)), nil, 200)

	proof := portableTestProof(t)
	approve := prefix + "my-review-session-grants"
	grant := map[string]any{"code_challenge": reviewProofDigest(proof), "brand_id": brand, "application_id": app, "task_id": taskID}
	send(a, "POST", approve, login, "", true, grant, 200)
	redeem := prefix + "review-session-grants/redeem"
	send(replica, "POST", redeem, "", "", false, map[string]any{"code_verifier": proof}, 409)
	d := map[string]any{"code_verifier": proof, "runtime_version": primaryActivityAgent, "capabilities": []string{"review", primaryActivityList}}
	agent := send(replica, "POST", redeem, "", "", false, d, 200)
	changed := copyMap(d)
	changed["runtime_version"] = "1.1.1"
	send(a, "POST", redeem, "", "", false, changed, 409)
	path := prefix + "resources/" + agent["resource_id"].(string)
	bearer := agent["device_bearer"].(string)
	row := send(a, "GET", path, "", bearer, false, nil, 200)
	hb := send(replica, "POST", path+"/heartbeats", "", bearer, false, map[string]any{"resource_generation": 1, "expected_revision": row["revision"], "event_id": newID(), "runtime_version": primaryActivityAgent, "observed_at": now().Format(time.RFC3339Nano)}, 200)
	old := Resource{ID: newID(), OwnerSubject: "user", EmployeeID: "user", Kind: "EMPLOYEE_AGENT", Generation: 1,
		RuntimeVersion: "1.0.0", Capabilities: []string{"review", reviewCapability(brand, app)}, State: "READY", Revision: 1}
	at := now()
	old.LastHeartbeat = &at
	if err := a.DB.Create(&old).Error; err != nil {
		t.Fatal(err)
	}
	checkEnrolledActivityDevices(t, a, old, execution, brand, app)
	list := prefix + "my-review-resources?brand_id=" + brand + "&application_id=" + app
	visible := send(a, "GET", list+"&task_type="+primaryActivityList, login, "", false, nil, 200)["resources"].([]any)
	if len(visible) != 1 || visible[0].(map[string]any)["resource_id"] != agent["resource_id"] {
		t.Fatalf("wrong list-capable devices: %v", visible)
	}
	send(a, "GET", list+"&task_type=unknown", login, "", false, nil, 422)
	c := map[string]any{"resource_generation": 1, "expected_revision": hb["revision"], "idempotency_key": newID()}
	assignment := send(a, "POST", path+"/claims", "", bearer, false, c, 200)["assignment"].(map[string]any)
	if assignment["execution_id"] != execution || assignment["task_type"] != primaryActivityList || assignment["target_account_ref"] != req["target_account_ref"] {
		t.Fatal("activity assignment scope changed", assignment)
	}
	event := copyMap(assignment)
	event["message_type"], event["event_revision"], event["event_id"], event["status"] = "EXECUTION_REPORT", 1, newID(), "RUNNING"
	event["progress"], event["result_ref"], event["error_code"] = 0, nil, nil
	event["task_type"] = "review"
	send(a, "POST", prefix+"executions/"+execution+"/events", "", bearer, false, event, 409)
	event["task_type"] = primaryActivityList
	send(replica, "POST", prefix+"executions/"+execution+"/events", "", bearer, false, event, 200)
}

func checkEnrolledActivityDevices(t *testing.T, a *App, old Resource, execution, brand, app string) {
	t.Helper()
	// An enrolled agent is a separate supported mode. Do not issue portable
	// grants to it. Roll its claim back after observing the result.
	scopes := a.Config.PortableReviewClosureScopes
	a.Config.PortableReviewClosureScopes = nil
	defer func() { a.Config.PortableReviewClosureScopes = scopes }()
	rollback := errors.New("fixture rollback")
	for _, c := range []struct {
		version, brand    string
		capable, eligible bool
	}{
		{"1.0.0", brand, true, false}, {primaryActivityAgent, brand, false, false},
		{primaryActivityAgent, "different-brand", true, false}, {primaryActivityAgent, brand, true, true},
	} {
		err := a.DB.Transaction(func(tx *gorm.DB) error {
			row := old
			row.ID, row.RuntimeVersion = newID(), c.version
			row.Capabilities = []string{"review", reviewCapability(c.brand, app)}
			if c.capable {
				row.Capabilities = append(row.Capabilities, primaryActivityList)
			}
			if err := tx.Create(&row).Error; err != nil {
				return err
			}
			body := map[string]any{"resource_generation": 1, "expected_revision": 1, "idempotency_key": newID()}
			req := httptest.NewRequest("POST", "/", bytes.NewReader(mustJSON(body)))
			req.SetPathValue("resource_id", row.ID)
			out, err := a.armClaim(tx, req, Principal{Kind: "resource", Subject: row.ID, EmployeeID: row.EmployeeID, ResourceID: row.ID, ResourceGeneration: 1})
			if err != nil {
				return err
			}
			assignment, _ := out.(map[string]any)["assignment"].(map[string]any)
			if c.eligible != (assignment != nil) || (c.eligible && assignment["execution_id"] != execution) {
				t.Fatalf("unexpected activity assignment for %+v: %v", c, assignment)
			}
			return rollback
		})
		if !errors.Is(err, rollback) {
			t.Fatal(err)
		}
	}
}

func TestActivityRegistrationAndEnvelopeScope(t *testing.T) {
	device := reviewSessionRedemption{Version: primaryActivityAgent, Capabilities: []string{"review", primaryActivityList}}
	for _, scope := range []ReviewPilotScope{{"33333333333333333333333333333333", "p4-export-price-verification"}, {"11111111111111111111111111111111", "p4-legacy-review"}, {"foreign", "p4-paired-review"}} {
		if _, _, err := device.registration(scope.BrandID, scope.ApplicationID, primaryActivityList); err == nil {
			t.Fatal(scope)
		}
		if validActivityEnvelope(map[string]any{"task_type": primaryActivityList, "source_application": "ops-p4-review", "application_id": scope.ApplicationID,
			"brand_id": scope.BrandID, "payload_schema_version": "1.0.0", "required_agent_version": primaryActivityAgent, "required_runtime_capabilities": []any{primaryActivityList}}) {
			t.Fatal(scope)
		}
	}
	for _, d := range []reviewSessionRedemption{{Version: "1.0.0", Capabilities: device.Capabilities}, {Version: primaryActivityAgent, Capabilities: []string{"review"}}, {Version: primaryActivityAgent, Capabilities: []string{"review", primaryActivityList, "p4-session"}}} {
		if _, _, err := d.registration("11111111111111111111111111111111", "p4-paired-review", primaryActivityList); err == nil {
			t.Fatal(d)
		}
	}
}
