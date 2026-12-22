package main

import "strings"

func workspaceOperation(op, responses map[string]any, method, path string, params []any) {
	description := "Dedicated module, application and brand workspace bearer and current owner permission. Core persists opaque JSON and its revision."
	switch {
	case method == "get" && strings.HasSuffix(path, "/{task_id}"):
		description += " Only p1-tb-channel-weekly published tb-rules-{version} snapshots use current brand and application checks instead of the original publisher grant. P1 must authorize the reader."
	case method == "post":
		description += " The p1-tb-channel-weekly scope also requires view and dictionary.read. Its reserved tb-rules-{version} IDs require edit and a contiguous version starting at 2."
	case method == "put":
		description += " The p1-tb-channel-weekly scope also requires view and dictionary.read and forbids replacing published rule versions."
	}
	op["description"] = description
	full := schema(types["workspaceEnvelope"], 0)
	fullProps := full["properties"].(map[string]any)
	fullProps["payload"] = map[string]string{"type": "object"}
	fullProps["summary"] = map[string]string{"type": "object"}
	keys := []string{"task_id", "employee_id", "idempotency_key", "request_sha256", "revision", "summary"}
	full["required"] = append(append([]string(nil), keys...), "payload")
	jsonContent := func(value map[string]any) map[string]any {
		return map[string]any{"application/json": map[string]any{"schema": value}}
	}
	responses["200"] = map[string]any{"description": "Persisted workspace", "content": jsonContent(full)}
	if strings.HasSuffix(path, "/{task_id}") {
		responses["404"] = map[string]string{"description": "Task workspace not found"}
	}
	switch {
	case method == "get" && !strings.HasSuffix(path, "/{task_id}"):
		for _, field := range []string{"employee_id", "idempotency_key", "cursor"} {
			param := map[string]any{"name": field, "in": "query", "required": field == "employee_id", "schema": map[string]string{"type": "string"}}
			if field == "cursor" {
				param["description"] = "Omit or use 0 for the first page; otherwise send next_cursor returned by Core."
			}
			params = append(params, param)
		}
		op["parameters"] = params
		delete(fullProps, "payload")
		full["required"] = keys
		page := map[string]any{"type": "object", "required": []string{"items", "next_cursor"}, "properties": map[string]any{
			"items":       map[string]any{"type": "array", "items": full, "maxItems": 50},
			"next_cursor": map[string]any{"type": []string{"string", "null"}},
		}}
		responses["200"] = map[string]any{"description": "Newest-first page of workspace summaries", "content": jsonContent(page)}
		delete(responses, "409")
	case method == "post" || method == "put":
		model := "createWorkspaceRequest"
		required := []string{"task_id", "employee_id", "idempotency_key", "request_sha256", "payload", "summary"}
		if method == "put" {
			model = "replaceWorkspaceRequest"
			required = []string{"expected_revision", "payload", "summary"}
			responses["409"] = map[string]string{"description": "TASK_WORKSPACE_REVISION_CONFLICT"}
		} else {
			responses["201"] = map[string]any{"description": "Workspace created", "content": jsonContent(full)}
			responses["409"] = map[string]string{"description": "Task identifier or owner idempotency digest conflict"}
		}
		body := schema(types[model], 0)
		props := body["properties"].(map[string]any)
		props["payload"] = map[string]string{"type": "object", "description": "Opaque business state, up to 12 MiB in JSON form."}
		props["summary"] = map[string]string{"type": "object", "description": "Opaque summary, up to 128 KiB in JSON form."}
		body["required"] = required
		op["requestBody"] = map[string]any{"required": true, "content": jsonContent(body)}
		responses["413"] = map[string]string{"description": "Payload or summary exceeds the limit"}
	default:
		delete(responses, "409")
	}
}
