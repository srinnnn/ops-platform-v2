package main

import (
	"net/http"
	"sort"
)

func sharedIntegrationOperation(op map[string]any, method, path string, params []any) {
	responses := op["responses"].(map[string]any)
	switch path {
	case "/api/core/v1/me/feedback/applications":
		op["parameters"] = append(params, map[string]any{"name": "brand_id", "in": "query", "required": true, "schema": map[string]any{"type": "string"}})
		field := map[string]any{"type": "string"}
		item := map[string]any{"type": "object", "required": []string{"application_id", "name"}, "properties": map[string]any{"application_id": field, "name": field}}
		response := map[string]any{"type": "object", "required": []string{"items"}, "properties": map[string]any{"items": map[string]any{"type": "array", "items": item}}}
		responses["200"] = map[string]any{"description": "Applications available for employee feedback under current view grants", "content": map[string]any{"application/json": map[string]any{"schema": response}}}
	case "/api/core/v1/me/feedback", "/api/core/v1/admin/feedback", "/api/core/v1/admin/feedback/{id}":
		field := map[string]any{"type": "string"}
		text := map[string]any{"type": "string", "minLength": 1, "maxLength": 2000}
		id := map[string]any{"type": "string", "format": "uuid"}
		category := map[string]any{"type": "string", "enum": []string{"problem", "suggestion"}}
		record := map[string]any{"type": "object", "required": []string{"id", "category", "content", "status", "reply", "created_at"}, "properties": map[string]any{"id": id, "category": category, "content": text, "reply": field, "status": map[string]any{"type": "string", "enum": []string{"new", "reviewing", "resolved"}}, "created_at": map[string]any{"type": "string", "format": "date-time"}}}
		for _, k := range []string{"brand_id", "brand_name", "application_id", "application_name"} {
			record["properties"].(map[string]any)[k] = field
		}
		var result any = record
		if method == "get" {
			op["parameters"] = append(params, map[string]any{"name": "cursor", "in": "query", "schema": id})
			result = map[string]any{"type": "object", "required": []string{"items", "next_cursor"}, "properties": map[string]any{"items": map[string]any{"type": "array", "items": record}, "next_cursor": field}}
		} else {
			keys := []string{"id", "category", "content"}
			props := map[string]any{"id": id, "category": category, "content": text, "brand_id": field, "application_id": field}
			if method == "patch" {
				keys = []string{"status", "reply"}
				props = map[string]any{"status": map[string]any{"type": "string", "enum": []string{"reviewing", "resolved"}}, "reply": text}
			}
			op["requestBody"] = map[string]any{"required": true, "content": map[string]any{"application/json": map[string]any{"schema": map[string]any{"type": "object", "additionalProperties": false, "required": keys, "properties": props}}}}
		}
		responses["200"] = map[string]any{"description": "Feedback without employee identity", "content": map[string]any{"application/json": map[string]any{"schema": result}}}
	case "/api/core/v1/automation/my-review-schedules", "/api/core/v1/automation/my-review-schedules/{schedule_id}/cancellations":
		op["description"] = "Own confirmed Biore P4 review only. Scheduling atomically reserves the binding and execution. At due_at Core rechecks ownership, grants, original binding revision and validity. Cancel before dispatch. Session and CSRF for writes."
		if method == "post" && path == "/api/core/v1/automation/my-review-schedules" {
			responses["201"] = map[string]string{"description": "Persisted schedule receipt, including stable schedule_id and execution_id"}
			delete(responses, "200")
		}

	case "/api/core/v1/service-task-workspaces/{module_id}/{application_id}/{brand_id}/tasks",
		"/api/core/v1/service-task-workspaces/{module_id}/{application_id}/{brand_id}/tasks/{task_id}":
		workspaceOperation(op, responses, method, path, params)
	case "/api/core/v1/brand-toolkits/{brand_id}", "/api/core/v1/application-toolkits/{brand_id}/{application_id}":
		op["description"] = "Employee session and current Bior茅 P4 view permission. Read the Core NAS toolkit catalogue for the brand."
		description := "Toolkit catalogue. Unpublished components have null version, size, sha256 and path."
		properties := map[string]any{
			"brand_id": map[string]any{"type": "string"},
			"items":    map[string]any{"type": "array", "items": schema(types["brandToolkitItem"], 0)},
		}
		required := []string{"brand_id", "items"}
		if path == "/api/core/v1/application-toolkits/{brand_id}/{application_id}" {
			op["description"] = "Employee session and current P4 view permission. Read the ANF, HCO or BAPE toolkit catalogue scoped to the brand and application."
			description += " BAPE lists p4-pilot-worker when the catalogue contains that component."
			properties["application_id"] = map[string]any{"type": "string"}
			required = append(required, "application_id")
		}
		responses["200"] = map[string]any{
			"description": description,
			"content": map[string]any{"application/json": map[string]any{"schema": map[string]any{
				"type": "object", "required": required, "properties": properties,
			}}},
		}
		responses["404"] = map[string]any{"description": "Brand is unavailable to the employee"}
		delete(responses, "409")
		delete(responses, "422")
	case "/api/core/v1/brand-toolkits/{brand_id}/{component}/content", "/api/core/v1/application-toolkits/{brand_id}/{application_id}/{component}/content":
		op["description"] = "Employee session and current Bior茅 P4 view permission. Verify and stream the published Core NAS installation package."
		if path == "/api/core/v1/application-toolkits/{brand_id}/{application_id}/{component}/content" {
			op["description"] = "Employee session and current P4 view permission. Verify and stream the published ANF, HCO or BAPE installation package for the brand and application."
		}
		responses["200"] = map[string]any{
			"description": "Verified ZIP attachment",
			"content":     map[string]any{"application/zip": map[string]any{"schema": map[string]string{"type": "string", "format": "binary"}}},
			"headers": map[string]any{
				"Content-Length": map[string]any{"schema": map[string]any{"type": "integer", "minimum": 1}},
				"X-File-SHA256":  map[string]any{"schema": map[string]any{"type": "string", "pattern": "^[0-9a-f]{64}$"}},
			},
		}
		responses["404"] = map[string]any{"description": "Brand is unavailable to the employee or component is unpublished"}
		delete(responses, "409")
		delete(responses, "422")
	case "/api/core/v1/automation/my-review-session-grants":
		op["description"] = "Opt-in P4 pilot: employee session and CSRF approve a challenge for one queued task owned by the employee."
		responses["200"] = reviewSessionResponse(false)
		responses["404"] = map[string]any{"description": "Feature unavailable or task missing for this employee"}
		responses["409"] = map[string]any{"description": "Task is no longer queued or challenge already corresponds to another approval"}
	case "/api/core/v1/automation/review-session-grants/redeem":
		op["description"] = "Opt-in P4 pilot: the local executable proves possession of the verifier over TLS. No employee cookies. Repeating the same verifier within the approval window returns the same scoped credential."
		responses["200"] = reviewSessionResponse(true)
		responses["404"] = map[string]any{"description": "No approval for this verifier, or the feature is unavailable"}
		responses["410"] = map[string]any{"description": "Approval window expired"}
		responses["409"] = map[string]any{"description": "Task is no longer queued"}
	case "/api/core/v1/automation/my-review-executions":
		op["description"] = "Employee session and CSRF, active binding and execute permission. Idempotently dispatch the employee's own review in an admitted P4 scope."
		op["requestBody"] = map[string]any{"required": true, "content": map[string]any{"application/json": map[string]any{"schema": map[string]any{"$ref": "./execution-envelope.schema.json"}}}}
		delete(responses, "200")
		responses["202"] = map[string]any{"description": "Execution receipt"}
	case "/api/core/v1/automation/my-review-resources", "/api/core/v1/automation/my-review-executions/{task_id}":
		op["description"] = "Employee session: online brand-scoped paired P4 agents and portable_review_available for the exact current brand and application."
		if path == "/api/core/v1/automation/my-review-executions/{task_id}" {
			op["description"] = "Employee session: fetch the persisted execution receipt for this authorized, bound P4 review task."
		}
		for _, field := range []string{"brand_id", "application_id"} {
			params = append(params, map[string]any{"name": field, "in": "query", "required": true, "schema": map[string]string{"type": "string"}})
		}
		op["parameters"] = params
	case "/api/core/v1/automation/executions/{execution_id}/lease-checks":
		op["description"] = "Resource identity only. Read-only verification of current assignment, active employee binding, generation, lease, fencing token, account lock and current permissions."
	case "/api/core/v1/service-task-intents":
		op["description"] = "Shared workload bearer only. Register a task owner derived by P4 from its authenticated task. Conflicting owner or scope returns 409."
		op["requestBody"] = map[string]any{"required": true, "content": map[string]any{"application/json": map[string]any{"schema": map[string]any{
			"type": "object", "additionalProperties": false, "required": []string{"employee_id", "task_id", "module_id", "brand_id", "application_id"}, "properties": map[string]any{"employee_id": map[string]string{"type": "string"}, "task_id": map[string]string{"type": "string"}, "module_id": map[string]string{"type": "string"}, "brand_id": map[string]string{"type": "string"}, "application_id": map[string]string{"type": "string"}, "report": map[string]string{"type": "string"}},
		}}}}
	case "/api/core/v1/service-task-bindings/{task_id}":
		op["description"] = "Employee session and CSRF. Confirm the workload-registered owner and scope for seven days. Replay preserves the current revision; after expiry, reauthorize with the same scope."
	case "/api/core/v1/service-task-bindings/{binding_id}/revocations":
		op["description"] = "Employee owner or Core superadmin session and CSRF. Revoke with expected_revision and reason. Already issued task credentials are invalidated."
	case "/api/core/v1/service-credentials":
		op["description"] = "Exchange a credential from the approved workload trust adapter for a five-minute bearer bound to one task. Disabled until initial trust is configured."
		responses["200"] = map[string]any{"description": "Scoped access_token, token_type and expires_at"}
		delete(responses, "409")
	case "/api/core/v1/service-file-uploads/{operation_id}",
		"/api/core/v1/service-task-workspaces/{module_id}/{application_id}/{brand_id}/tasks/{task_id}/files/{operation_id}":
		op["description"] = "P4 task bearer required. Use a different stable operation ID for each file and replay the same ID after an uncertain outcome."
		if path != "/api/core/v1/service-file-uploads/{operation_id}" {
			op["description"] = "Dedicated P1 workspace bearer and current owner file.upload and execute permissions. Use one stable operation ID per original or result and query its receipt before replaying."
		}
		if method == "put" {
			for _, header := range []string{"Content-Disposition", "X-File-Role", "X-File-Size", "X-File-SHA256"} {
				params = append(params, map[string]any{"name": header, "in": "header", "required": true, "schema": map[string]any{"type": "string"}})
			}
			op["parameters"] = params
			op["requestBody"] = map[string]any{"required": true, "content": map[string]any{
				"application/octet-stream": map[string]any{"schema": map[string]any{"type": "string", "format": "binary"}},
			}}
			responses["201"] = map[string]any{"description": http.StatusText(http.StatusCreated) + ". Receipt includes file_id, scope, file_role, size and sha256"}
			responses["200"] = map[string]any{"description": "Existing matching receipt"}
			responses["413"] = map[string]any{"description": "File exceeds limit"}
		} else {
			responses["200"] = map[string]any{"description": "Receipt for the authorized task"}
			responses["404"] = map[string]any{"description": "No committed receipt visible for the authorized task"}
			delete(responses, "409")
		}
	case "/api/core/v1/service-file-uploads/{operation_id}/content",
		"/api/core/v1/service-task-workspaces/{module_id}/{application_id}/{brand_id}/tasks/{task_id}/files/{operation_id}/content":
		op["description"] = "Scoped P4 task bearer required. Reads only the original in the committed receipt for that task and rechecks the current binding and the employee's file.upload and execute permissions."
		if path != "/api/core/v1/service-file-uploads/{operation_id}/content" {
			op["description"] = "Dedicated P1 workspace bearer required. Verify and return only the original file of this workspace, following a committed receipt and current owner authorization."
		}
		responses["200"] = map[string]any{
			"description": "Verified original for the authorized task",
			"content":     map[string]any{"application/octet-stream": map[string]any{"schema": map[string]string{"type": "string", "format": "binary"}}},
			"headers": map[string]any{
				"Content-Length": map[string]any{"schema": map[string]any{"type": "integer", "minimum": 0}},
				"X-File-SHA256":  map[string]any{"schema": map[string]any{"type": "string", "pattern": "^[0-9a-f]{64}$"}},
			},
		}
		responses["404"] = map[string]any{"description": "No original receipt visible for this authorized task"}
		delete(responses, "409")
	case "/api/core/v1/me/platform-tasks", "/api/core/v1/admin/platform-task-summary":
		field := map[string]any{"type": "string"}
		count := map[string]any{"type": "integer", "minimum": 0}
		date := map[string]any{"type": "string", "format": "date"}
		admin := path == "/api/core/v1/admin/platform-task-summary"
		properties := map[string]any{"source": map[string]any{"const": "core_executions"}}
		row := map[string]any{"brand_id": field, "application_id": field, "state": field}
		keys := []string{"brand_id", "application_id"}
		if admin {
			keys = append(keys, "from", "to")
			properties["from"] = date
			properties["to"] = date
			properties["total"] = count
			row["count"] = count
			op["description"] = "Active Core superadmin only. Counts dispatch records by creation date (inclusive Asia/Shanghai) and current raw state, excluding unknown sources or missing scope."
		} else {
			keys = append(keys, "cursor")
			properties["next_cursor"] = field
			row["execution_id"] = field
			row["created_at"] = map[string]string{"type": "string", "format": "date-time"}
			row["task_id"] = field
			op["description"] = "Employee-owned authorized dispatch records, descending by creation time and execution ID; up to 50 rows. Empty cursor ends pagination."
		}
		for _, key := range keys {
			isDate := key == "from" || key == "to"
			s := field
			if isDate {
				s = date
			}
			params = append(params, map[string]any{"in": "query", "name": key, "required": isDate, "schema": s})
		}
		op["parameters"] = params
		makeObject := func(p map[string]any) map[string]any {
			req := []string{}
			for k := range p {
				req = append(req, k)
			}
			sort.Strings(req)
			return map[string]any{"type": "object", "properties": p, "additionalProperties": false, "required": req}
		}
		properties["items"] = map[string]any{"type": "array", "items": makeObject(row)}
		responses["200"] = map[string]any{"description": "Core execution projection", "content": map[string]any{"application/json": map[string]any{"schema": makeObject(properties)}}}
		responses["422"] = map[string]string{"description": "Invalid query parameters"}
		delete(responses, "409")
	case "/api/core/v1/admin/execution-timing":
		op["description"] = "Active Core superadmin only. Aggregates scoped workspace measurements independently by completion date in Asia/Shanghai. No task or employee details are returned."
		date := map[string]any{"type": "string", "format": "date"}
		op["parameters"] = []any{
			map[string]any{"name": "from", "in": "query", "required": true, "description": "Inclusive start date", "schema": date},
			map[string]any{"name": "to", "in": "query", "required": true, "description": "Inclusive end date", "schema": date},
			map[string]any{"name": "brand_id", "in": "query", "required": false, "schema": map[string]any{"type": "string"}},
		}
		count := map[string]any{"type": "integer", "minimum": 0}
		mean := map[string]any{"type": []string{"integer", "null"}, "minimum": 0, "description": "Rounded mean in milliseconds, null when no samples qualify"}
		result := map[string]any{"type": "object", "additionalProperties": false, "required": []string{"execution_count", "execution_avg_ms", "delivery_count", "delivery_avg_ms", "source"}, "properties": map[string]any{
			"execution_count": count, "execution_avg_ms": mean, "delivery_count": count, "delivery_avg_ms": mean, "source": map[string]any{"type": "string"},
		}}
		responses["200"] = map[string]any{"description": "Scoped timing samples", "content": map[string]any{"application/json": map[string]any{"schema": result}}}
		responses["422"] = map[string]string{"description": "Invalid date range, brand identifier, repeated or unknown parameter"}
		delete(responses, "409")
	case "/api/core/v1/statistics/task-summary":
		op["description"] = "Employee session and active Core superadmin required. P1 and P4 observations carry separate time, scope and coverage. Zero is observed zero. Null is unknown."
		responses["200"] = map[string]any{"description": "At least one source returned a verifiable snapshot; check its coverage and freshness"}
		responses["503"] = map[string]any{"description": "No verifiable source snapshot"}
		delete(responses, "409")
	}
}

func reviewSessionResponse(redeem bool) map[string]any {
	properties := map[string]any{"expires_at": map[string]any{"type": "string", "format": "date-time"}}
	required := []string{"expires_at"}
	description := "Approved challenge expiry"
	if redeem {
		description = "No-store resource credential scoped to a single task and current employee login"
		for _, key := range []string{"device_bearer", "resource_id", "brand_id", "application_id", "task_id"} {
			properties[key] = map[string]any{"type": "string"}
			required = append(required, key)
		}
		properties["resource_generation"] = map[string]any{"type": "integer", "minimum": 1}
		required = append(required, "resource_generation")
	}
	result := map[string]any{"type": "object", "required": required, "properties": properties}
	return map[string]any{"description": description, "content": map[string]any{
		"application/json": map[string]any{"schema": result},
	}}
}
