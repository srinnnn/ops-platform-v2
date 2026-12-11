package main

import "strings"

func workspaceExecutionOperation(op map[string]any, method, path string) {
	if !strings.HasPrefix(path, "/api/core/v1/service-task-workspaces/") || !(strings.HasSuffix(path, "/execution") || strings.HasSuffix(path, "/execution/reports") || strings.HasSuffix(path, "/execution-claims")) {
		return
	}
	op["description"] = "Existing exact workspace verifier only. Owner is derived from the current workspace and binding; current execute and file.upload grants and the verified original archive are rechecked, including on idempotent replay. Only enrolled Columbia operations fixed-price, legacy, fixed-price-custom, membership and direct can use this server execution path. No employee resource, browser closure, enrollment capability or new credential is created. FAILED means the execution could not produce a complete verified result; a complete business FAIL still reports EXECUTION_COMPLETED. Lease expiry becomes OUTCOME_UNKNOWN and never automatically requeues. Names and reminders use the existing employee execution APIs as separate recoverable steps."
	props := map[string]any{}
	for _, name := range []string{"execution_id", "task_id", "source_application", "dispatch_state", "result_ref", "error_code", "lease_id", "schedule_id"} {
		props[name] = map[string]any{"type": []string{"string", "null"}}
	}
	for _, name := range []string{"revision", "workspace_revision", "fencing_token"} {
		props[name] = map[string]any{"type": "integer", "minimum": 0}
	}
	props["lease_expires_at"] = map[string]any{"type": []string{"string", "null"}, "format": "date-time"}
	item := map[string]any{"type": "object", "required": []string{"execution_id", "task_id", "dispatch_state", "revision", "workspace_revision"}, "properties": props}
	var result any = item
	if strings.HasSuffix(path, "/execution-claims") {
		result = map[string]any{"type": "object", "required": []string{"execution"}, "properties": map[string]any{"execution": map[string]any{"anyOf": []any{item, map[string]any{"type": "null"}}}}}
		op["description"] = op["description"].(string) + " A lost nonempty claim response uses the same idempotency key and lease; a new poll uses a new key. Empty polls create no permanent idempotency record. The request body is an empty object."
		op["requestBody"] = map[string]any{"required": true, "content": map[string]any{"application/json": map[string]any{"schema": map[string]any{"type": "object", "additionalProperties": false}}}}
	}
	responses := op["responses"].(map[string]any)
	status := "200"
	if method == "post" && strings.HasSuffix(path, "/execution") {
		status = "202"
		delete(responses, "200")
	}
	responses[status] = map[string]any{"description": "Scoped execution receipt; no-store. Creation reserves one workspace revision; use returned workspace_revision for the next existing workspace CAS.", "content": map[string]any{"application/json": map[string]any{"schema": result}}}
	responses["404"] = map[string]any{"description": "Task or bound execution not found"}
	if method == "post" {
		params, _ := op["parameters"].([]any)
		op["parameters"] = append(params, map[string]any{"name": "Idempotency-Key", "in": "header", "required": true, "schema": map[string]any{"type": "string", "minLength": 1, "maxLength": 128}})
	}
}
