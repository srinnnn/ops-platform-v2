package main

import "testing"

func TestWorkspaceExecutionContractKeepsServiceScopeAndEmptyClaim(t *testing.T) {
	for _, path := range []string{"/api/core/v1/service-task-workspaces/{module_id}/{application_id}/{brand_id}/tasks/{task_id}/execution", "/api/core/v1/service-task-workspaces/{module_id}/{application_id}/{brand_id}/execution-claims", "/api/core/v1/service-task-workspaces/{module_id}/{application_id}/{brand_id}/tasks/{task_id}/execution/reports"} {
		op := map[string]any{"responses": map[string]any{"200": map[string]any{}}}
		workspaceExecutionOperation(op, "post", path)
		params := op["parameters"].([]any)
		if len(params) != 1 || params[0].(map[string]any)["name"] != "Idempotency-Key" {
			t.Fatal("lost service replay key", path)
		}
		responses := op["responses"].(map[string]any)
		if path[len(path)-len("/execution"):] == "/execution" && responses["202"] == nil {
			t.Fatal("creation lost accepted receipt")
		}
		if path[len(path)-len("execution-claims"):] == "execution-claims" && op["requestBody"] == nil {
			t.Fatal("claim body missing")
		}
	}
}
