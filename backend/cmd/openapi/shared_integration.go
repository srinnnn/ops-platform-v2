package main

import (
	"net/http"
	"sort"
	"strings"
)

func sharedIntegrationOperation(op map[string]any, method, path string, params []any) {
	responses := op["responses"].(map[string]any)
	switch path {
	case "/api/core/v1/files/{file_id}/content":
		field := map[string]string{"type": "string"}
		op["parameters"] = append(params,
			map[string]any{"in": "query", "name": "brand_id", "required": true, "schema": field},
			map[string]any{"in": "query", "name": "authorization_id", "required": true, "schema": field},
			map[string]any{"in": "header", "name": "Range", "description": "One inclusive bytes=start-end range for eligible P4 task source workbooks only. The final byte is capped at EOF. Ignored for other files.", "schema": field})
		binary := map[string]any{"application/octet-stream": map[string]any{"schema": map[string]string{"type": "string", "format": "binary"}}}
		rangeHeader := map[string]any{"schema": field}
		responses["200"] = map[string]any{"description": "Complete verified file", "content": binary}
		responses["206"] = map[string]any{"description": "Verified workbook byte range", "content": binary, "headers": map[string]any{
			"Content-Range": rangeHeader, "Accept-Ranges": map[string]any{"schema": map[string]string{"type": "string", "const": "bytes"}},
			"Content-Length": map[string]any{"schema": map[string]any{"type": "integer", "minimum": 1}}}}
		responses["416"] = map[string]any{"description": "Invalid, multiple or unsatisfiable workbook range", "headers": map[string]any{"Content-Range": rangeHeader}}
	case "/api/core/v1/applications":
		op["description"] = "Brand-scoped application catalogue. Check current employee permissions separately."
	case "/api/core/v1/me/workbench-task-entry":
		workbenchTaskEntryOperation(op, responses, params)
	case "/api/core/v1/admin/runtime-status":
		runtimeStatusOperation(op, responses, params)
	case "/api/core/v1/service-task-workspaces/{module_id}/{application_id}/{brand_id}/tasks/{task_id}/report-rules":
		op["description"] = "P1 daily report server workspace bearer and current task owner execute permission required."
		responses["200"] = map[string]any{"description": "Task-pinned immutable UTF-8 rule bundle, version and SHA-256 manifest digest", "content": map[string]any{"application/json": map[string]any{"schema": ruleBundleSchema()}}}
		responses["404"] = map[string]any{"description": "Task workspace not found"}
		responses["409"] = map[string]any{"description": "No rules published for this task"}
		responses["503"] = map[string]any{"description": "Rule store unavailable or integrity check failed"}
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
			params = append(params, map[string]any{"name": "cursor", "in": "query", "schema": id})
			if path == "/api/core/v1/admin/feedback" {
				params = append(params, map[string]any{"name": "status", "in": "query", "description": "Current feedback state; use the same filter when paging.", "schema": record["properties"].(map[string]any)["status"]})
			}
			op["parameters"] = params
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
	case "/api/core/v1/me/workflow-templates", "/api/core/v1/me/workflow-templates/{template_id}", "/api/core/v1/me/workflow-templates/{template_id}/archives", "/api/core/v1/me/workflow-template-submissions/{idempotency_key}":
		workflowTemplateOperation(op, responses, method, path, params)
	case "/api/core/v1/employees/{employee_id}/grants":
		if method == "post" {
			request := op["requestBody"].(map[string]any)["content"].(map[string]any)["application/json"].(map[string]any)["schema"].(map[string]any)
			request["properties"].(map[string]any)["starts_at"] = map[string]any{"type": "string", "format": "date-time", "description": "Required on new grants; omitted only when replaying an existing legacy request."}
		}
	case "/api/core/v1/automation/my-review-schedules", "/api/core/v1/automation/my-review-schedules/{schedule_id}/cancellations":
		op["description"] = "Own confirmed, explicitly enrolled P4 review only. Scheduling atomically reserves the binding and execution. At due_at Core rechecks ownership, grants, original binding revision and validity. Cancel before dispatch. Session and CSRF for writes."
		if method == "post" && path == "/api/core/v1/automation/my-review-schedules" {
			responses["201"] = map[string]string{"description": "Persisted schedule receipt, including stable schedule_id and execution_id"}
			delete(responses, "200")
		}

	case "/api/core/v1/service-task-workspaces/{module_id}/{application_id}/{brand_id}/tasks",
		"/api/core/v1/service-task-workspaces/{module_id}/{application_id}/{brand_id}/tasks/{task_id}":
		workspaceOperation(op, responses, method, path, params)
	case "/api/core/v1/brand-toolkits/{brand_id}", "/api/core/v1/application-toolkits/{brand_id}/{application_id}":
		op["description"] = "Employee session and current P4 view permission for the enrolled scope. Read the Core NAS toolkit catalogue for the brand."
		description := "Toolkit catalogue. Unpublished components have null version, size, sha256 and path."
		properties := map[string]any{
			"brand_id": map[string]any{"type": "string"},
			"items":    map[string]any{"type": "array", "items": schema(types["brandToolkitItem"], 0)},
		}
		required := []string{"brand_id", "items"}
		if path == "/api/core/v1/application-toolkits/{brand_id}/{application_id}" {
			op["description"] = "Employee session and current P4 view permission. Read the enrolled toolkit catalogue scoped to the brand and application."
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
		op["description"] = "Employee session and current P4 view permission for the enrolled scope. Verify and stream the published Core NAS installation package."
		if path == "/api/core/v1/application-toolkits/{brand_id}/{application_id}/{component}/content" {
			op["description"] = "Employee session and current P4 view permission. Verify and stream the published installation package for the brand and application."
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
	case "/api/core/v1/automation/review-recovery/{execution_id}":
		op["description"] = "Employee or administrator checks the original assignment. Only unclaimed work may be cancelled. Unlock requires administrator access, an expired lease, matching ownership and a verified stop before export."
		if method == "get" {
			op["parameters"] = append(params, map[string]any{"name": "brand_id", "in": "query", "required": true, "schema": map[string]any{"type": "string"}})
			props := map[string]any{}
			for _, k := range []string{"execution_id", "task_id", "brand_id", "application_id", "shop_id", "state", "device_suffix", "device_status", "recovery_mode"} {
				props[k] = map[string]any{"type": "string"}
			}
			for _, k := range []string{"store_held", "closure_received", "can_cancel", "can_unlock"} {
				props[k] = map[string]any{"type": "boolean"}
			}
			props["revision"] = map[string]any{"type": "integer"}
			props["last_heartbeat_at"] = map[string]any{"type": []string{"string", "null"}, "format": "date-time"}
			responses["200"] = reviewCollectionSchemaResponse(map[string]any{"type": "object", "properties": props})
		} else {
			body := schema(types["reviewRecoveryAction"], 0)
			body["required"] = []string{"brand_id", "task_id", "expected_revision", "idempotency_key", "action"}
			body["properties"].(map[string]any)["action"] = map[string]any{"enum": []string{"CANCEL", "UNLOCK"}}
			op["requestBody"] = map[string]any{"required": true, "content": map[string]any{"application/json": map[string]any{"schema": body}}}
			responses["200"] = map[string]any{"description": "Recorded action and new revision. Re-read before reporting recovery."}
		}
	case "/api/core/v1/me/device-bindings":
		op["description"] = "List this employee's devices. Use client=chrome for registrations or the exact brand and application for Chrome site readiness in ready_brand_ids."
		for _, name := range []string{"client", "brand_id", "application_id"} {
			params = append(params, map[string]any{"name": name, "in": "query", "schema": map[string]any{"type": "string"}})
		}
		op["parameters"] = params
	case "/api/core/v1/automation/resources/{resource_id}/review-starts":
		op["description"] = "An authorized resource polls using code_challenge and omits enabled. Send enabled=false without a challenge or automatic pickup to stop. Browser pickup and receipt checks use the enrolled project contract. Recheck the original challenge when the outcome is unknown. Do not release or reissue the task."
		poll := op["requestBody"].(map[string]any)["content"].(map[string]any)["application/json"].(map[string]any)
		body := poll["schema"].(map[string]any)
		keepProperties(body, "code_challenge", "enabled", "pilot_auto")
		offer := map[string]any{"type": "object", "required": []string{"available"},
			"properties": map[string]any{
				"available":      map[string]any{"type": "boolean"},
				"brand_id":       map[string]any{"type": "string"},
				"application_id": map[string]any{"type": "string"},
				"task_id":        map[string]any{"type": "string"},
				"execution_id":   map[string]any{"type": "string"},
			},
			"if":   map[string]any{"properties": map[string]any{"available": map[string]any{"const": true}}},
			"then": map[string]any{"required": []string{"brand_id", "application_id", "task_id", "execution_id"}},
		}
		responses["200"] = map[string]any{"description": "Availability and, only for an offer, the original task and execution scope",
			"content": map[string]any{"application/json": map[string]any{"schema": offer}}}
		responses["410"] = expiredOfferResponse()
	case "/api/core/v1/automation/my-review-starts":
		op["description"] = "Employee session and CSRF confirm one original task and device. Scheduled approvals also require scheduled_reviews=true and the exact due_at."
		start := op["requestBody"].(map[string]any)["content"].(map[string]any)["application/json"].(map[string]any)["schema"].(map[string]any)
		commonReviewStart(start)
		responses["200"] = reviewCollectionSchemaResponse(commonReviewStart(schema(types["reviewStart"], 0)))
	case "/api/core/v1/automation/my-review-starts/{execution_id}":
		op["description"] = "Read only the current employee's start status for an enrolled execution, without query parameters. Manual launch requires MANUAL. Reading a device-bound approval is a separate project contract."
		op["parameters"] = params
		status := map[string]any{"type": "object", "required": []string{"execution_id", "task_id", "start_status"}, "properties": map[string]any{
			"execution_id": map[string]any{"type": "string"}, "task_id": map[string]any{"type": "string"},
			"start_status": map[string]any{"enum": []string{"MANUAL", "AUTHORIZED", "AUTO", "EXPIRED", "STORE_BUSY", "UNAVAILABLE"}},
		}}
		responses["200"] = reviewCollectionSchemaResponse(status)
	case "/api/core/v1/automation/my-review-session-grants":
		op["description"] = "Opt-in P4 pilot: employee session and CSRF approve a challenge for one queued task owned by the employee. The registered workflow freezes the approved source and original input per task/execution across challenges; approval alone is not evidence of synthetic collection."
		responses["200"] = reviewSessionResponse(false)
		responses["404"] = map[string]any{"description": "Feature unavailable or task missing for this employee"}
		responses["409"] = map[string]any{"description": "Task is no longer queued, challenge corresponds to another approval, or the frozen task/execution source is missing, damaged or differs from this approval"}
	case "/api/core/v1/automation/review-session-grants/redeem":
		op["description"] = "Redeem an approved, single-use challenge. Both first redemption and replay require the registered protocol for synthetic sources. No credential is issued for an absent or mismatched required protocol."
		request := op["requestBody"].(map[string]any)["content"].(map[string]any)["application/json"].(map[string]any)["schema"].(map[string]any)
		request["properties"].(map[string]any)["collection_source_protocol"] = map[string]any{
			"type": "string", "description": "Optional for ordinary sources. Synthetic sources require the exact registered protocol before any credential is issued, including redemption replay. This is capability negotiation, not authorization.",
		}
		responses["200"] = reviewSessionResponse(true)
		responses["404"] = map[string]any{"description": "No approval for this verifier, or the feature is unavailable"}
		responses["410"] = map[string]any{"description": "Approval window expired"}
		responses["409"] = map[string]any{"description": "任务已被领取、活动列表需要新版设备、设备声明变化，或 REVIEW_SOURCE_PROTOCOL_REQUIRED / REVIEW_SESSION_SOURCE_UNCONFIRMED：来源协议缺失、来源证明缺失/损坏或与批准意图不符；不签发凭据、不降级真实来源"}
	case "/api/core/v1/automation/my-review-executions":
		op["description"] = "Dispatch the employee's own review. Require a session, CSRF, a current task binding, execute permission and the registered device capability and version."
		op["requestBody"] = map[string]any{"required": true, "content": map[string]any{"application/json": map[string]any{"schema": map[string]any{"$ref": "./execution-envelope.schema.json"}}}}
		delete(responses, "200")
		responses["202"] = map[string]any{"description": "Execution receipt"}
	case "/api/core/v1/automation/my-review-resources", "/api/core/v1/automation/my-review-executions/{task_id}":
		op["description"] = "Employee session: online brand-scoped paired P4 agents and portable_review_available for the exact current brand and application."
		if path == "/api/core/v1/automation/my-review-executions/{task_id}" {
			op["description"] = "Read the persisted execution receipt for the employee's authorized, bound P4 review task. Only reconciled completions include closure_state=RECEIVED with result_ref, result_sha256, output_file_id and output_sha256."
		} else {
			params = append(params, map[string]any{"in": "query", "name": "task_type", "required": false, "schema": map[string]any{"type": "string", "enum": []string{"review"}}})
		}
		for _, field := range []string{"brand_id", "application_id"} {
			params = append(params, map[string]any{"name": field, "in": "query", "required": true, "schema": map[string]string{"type": "string"}})
		}
		op["parameters"] = params
	case "/api/core/v1/automation/executions/{execution_id}/lease-checks":
		op["description"] = "Resource identity only. Read-only verification of current assignment, active employee binding, generation, lease, fencing token, account lock and current permissions. Only a verified Chrome assignment includes the original binding_id, positive integer binding_generation and the matching application capability."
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
		op["description"] = "P4 task bearer required. Use a different stable operation ID for each file and replay the original ID after an uncertain outcome. Private originals and results require current ownership and cannot be used as previous_file_id for ordinary uploads."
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
	case "/api/core/v1/me/task-notification-last", "/api/core/v1/me/task-notification-self", "/api/core/v1/me/task-notification-employees":
		notificationIdentityOperation(op, responses, path, params)
	case "/api/core/v1/me/task-notification-recipients":
		op["description"] = "Current employee's authorized legacy directory in the exact brand, module, application and recipient-kind scope. Literal case-insensitive name prefix, maximum 20 results. Reading this directory does not grant permission to send; legacy scoped recipients require superadmin send authorization."
		field := map[string]any{"type": "string"}
		for _, k := range []string{"brand_id", "application_id", "kind", "q"} {
			schema := field
			if k == "kind" {
				schema = map[string]any{"enum": []string{"person", "group"}}
			}
			if k == "q" {
				schema = map[string]any{"type": "string", "minLength": 2, "maxLength": 40}
			}
			params = append(params, map[string]any{"name": k, "in": "query", "required": true, "schema": schema})
		}
		op["parameters"] = params
		item := map[string]any{"type": "object", "additionalProperties": false, "required": []string{"recipient_id", "display_name"}, "properties": map[string]any{"recipient_id": map[string]any{"type": "string", "format": "uuid"}, "display_name": field}}
		responses["200"] = map[string]any{"description": "Directory search", "content": map[string]any{"application/json": map[string]any{"schema": map[string]any{"type": "object", "additionalProperties": false, "required": []string{"state", "items", "has_more"}, "properties": map[string]any{"state": map[string]any{"enum": []string{"NOT_CONNECTED", "AVAILABLE", "UNAVAILABLE"}}, "items": map[string]any{"type": "array", "maxItems": 20, "items": item}, "has_more": map[string]any{"type": "boolean"}, "reason": map[string]any{"const": "DIRECTORY_LIMIT_EXCEEDED"}}}}}}
		responses["404"] = map[string]string{"description": "Invalid or unauthorized scope"}
		responses["422"] = map[string]string{"description": "Invalid search or scope"}
		delete(responses, "409")
	case "/api/core/v1/me/platform-tasks/{execution_id}":
		op["description"] = "Current employee's authorized dispatch detail and independently verified business outcome. Read-only; task completion never implies a business outcome."
		field := map[string]any{"type": "string"}
		props := map[string]any{}
		for _, k := range []string{"execution_id", "task_id", "brand_id", "application_id", "module_id", "state"} {
			props[k] = field
		}
		props["error_code"] = map[string]any{"enum": []any{nil, "LEASE_EXPIRED", "RESOURCE_REVOKED", "EXECUTION_EXPIRED", "HEARTBEAT_EXPIRED"}}
		props["created_at"] = map[string]any{"type": "string", "format": "date-time"}
		props["business_state"] = map[string]any{"enum": []string{"UNKNOWN", "COMPLETED", "FAILED"}}
		props["source_state"] = map[string]any{"enum": []string{"NOT_CONNECTED", "AVAILABLE", "UNAVAILABLE"}}
		props["evidence_ref"] = map[string]any{"type": []string{"string", "null"}}
		props["receipt"] = map[string]any{"type": []string{"object", "null"}, "additionalProperties": false, "required": []string{"operation_id", "state"}, "properties": map[string]any{"operation_id": field, "state": map[string]any{"enum": []string{"PENDING", "UNKNOWN", "NOT_APPLIED", "COMMITTED"}}}}
		keys := []string{}
		for k := range props {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		responses["200"] = map[string]any{"description": "Employee task evidence", "content": map[string]any{"application/json": map[string]any{"schema": map[string]any{"type": "object", "additionalProperties": false, "required": keys, "properties": props}}}}
		responses["404"] = map[string]string{"description": "Missing or not visible to current employee"}
		responses["422"] = map[string]string{"description": "Invalid execution ID or unexpected query"}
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
			row["module_id"] = map[string]any{"type": "string", "enum": []string{"P1", "P2", "P3", "P4"}, "description": "Module mapped from the Core-recorded dispatch source"}
			op["description"] = "Active Core superadmin only. Counts dispatch records by creation date (inclusive Asia/Shanghai), brand, application, source module, and current raw state. Unknown sources and missing scopes are excluded."
		} else {
			params = append(params, map[string]any{"in": "query", "name": "view", "required": false, "schema": map[string]any{"enum": []string{"tasks"}}, "description": "Latest visible dispatch per task before status and text filtering; omitted for dispatch history."}, map[string]any{"in": "query", "name": "include_counts", "required": false, "schema": map[string]any{"type": "boolean", "default": false}, "description": "Task view first page only. Counts distinct authorized tasks across all pages for the selected brand and application, independent of search and status filters."})
			params = append(params, map[string]any{"in": "query", "name": "module_id", "required": false, "description": "Filter by the module bound to the recorded Core source service before pagination and counts.", "schema": map[string]any{"enum": []string{"P1", "P2", "P3", "P4"}}})
			keys = append(keys, "cursor")
			properties["next_cursor"] = field
			row["execution_id"] = field
			row["created_at"] = map[string]string{"type": "string", "format": "date-time"}
			row["task_id"] = field
			op["description"] = "Employee-owned authorized dispatch records, descending by creation time and execution ID; up to 50 rows. The optional status filter applies before pagination. The scheduled filter includes a planned time when Core verifies an existing schedule. Historical delegated reviews in the base image require an enrolled read scope, current employee permissions and the original active task binding. Empty cursor ends pagination."
			params = append(params, map[string]any{"in": "query", "name": "status", "required": false, "schema": map[string]any{
				"type": "string", "enum": []string{"scheduled", "pending", "running", "waiting", "completed", "failed", "unknown", "cancelling", "cancelled", "expired"},
			}}, map[string]any{"in": "query", "name": "q", "required": false,
				"description": "Literal case-insensitive substring of task ID, execution ID or brand display name. Trimmed and matched within authorized records before pagination.",
				"schema":      map[string]any{"type": "string", "minLength": 1, "maxLength": 100},
			})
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
		itemSchema := makeObject(row)
		if !admin {
			row["scheduled_for"] = map[string]any{"type": "string", "format": "date-time", "description": "Existing matching Core schedule time, only returned for the scheduled status filter when known"}
		}
		properties["items"] = map[string]any{"type": "array", "items": itemSchema}
		output := makeObject(properties)
		if !admin {
			properties["counts"] = makeObject(map[string]any{"all": count, "pending": count, "running": count, "waiting": count, "failed": count})
		}
		responses["200"] = map[string]any{"description": "Core execution projection", "content": map[string]any{"application/json": map[string]any{"schema": output}}}
		responses["422"] = map[string]string{"description": "Invalid query parameters"}
		delete(responses, "409")
	case "/api/core/v1/admin/business-exceptions":
		op["description"] = "Active superadmin only. Exact certified Shanghai window and scopes, up to 90 inclusive days. Latest 50 public business exceptions, newest first. Total counts every distinct exception in scope."
		date := map[string]any{"type": "string", "format": "date"}
		field := map[string]any{"type": "string"}
		module := map[string]any{"enum": []string{"P1", "P2", "P3", "P4"}}
		for _, k := range []string{"from", "to", "brand_id", "application_id", "module_id"} {
			schema := field
			required := k == "from" || k == "to"
			if required {
				schema = date
			}
			if k == "module_id" {
				schema = module
			}
			params = append(params, map[string]any{"name": k, "in": "query", "required": required, "schema": schema})
		}
		op["parameters"] = params
		props := map[string]any{"kind": map[string]any{"enum": []string{"FAILED", "UNKNOWN", "DELAYED", "EVENT_COVERAGE"}}, "status": map[string]any{"enum": []string{"OPEN", "RESOLVED"}}, "observed_at": map[string]any{"type": "string", "format": "date-time"}, "module_id": module}
		for _, k := range []string{"exception_id", "brand_id", "application_id", "task_ref", "request_ref", "event_ref", "receipt_ref"} {
			props[k] = field
		}
		props["severity"] = map[string]any{"enum": []string{"INFO", "WARNING", "CRITICAL"}}
		refs := []map[string]any{}
		for _, k := range []string{"task_ref", "request_ref", "event_ref", "receipt_ref"} {
			refs = append(refs, map[string]any{"required": []string{k}})
		}
		item := map[string]any{"type": "object", "additionalProperties": false, "properties": props, "required": []string{"exception_id", "kind", "status", "observed_at", "brand_id", "application_id", "module_id"}, "anyOf": refs}
		attentionProps := map[string]any{}
		attentionKeys := []string{"unknown_results", "p2_delayed_batches", "event_coverage_gaps"}
		for _, k := range attentionKeys {
			attentionProps[k] = map[string]any{"type": []string{"integer", "null"}, "minimum": 0, "maximum": 1<<53 - 1}
		}
		attention := map[string]any{"type": "object", "additionalProperties": false, "required": attentionKeys, "properties": attentionProps}
		result := map[string]any{"type": "object", "additionalProperties": false, "required": []string{"from", "to", "brand_id", "application_id", "module_id", "state", "total", "items", "attention_counts"}, "properties": map[string]any{"attention_counts": attention, "from": date, "to": date, "brand_id": field, "application_id": field, "module_id": field, "state": map[string]any{"enum": []string{"AVAILABLE", "NOT_CONNECTED", "UNAVAILABLE"}}, "total": map[string]any{"type": []string{"integer", "null"}, "minimum": 0, "maximum": 1<<53 - 1}, "items": map[string]any{"type": "array", "maxItems": 50, "items": item}}}
		responses["200"] = map[string]any{"description": "Public business exception summary and coverage", "content": map[string]any{"application/json": map[string]any{"schema": managementReadSchema(op, result, "business-exceptions")}}}
		responses["422"] = map[string]string{"description": "Invalid dates or scope"}
		responses["503"] = map[string]string{"description": "Configured source unavailable"}
		delete(responses, "409")
	case "/api/core/v1/employees":
		if method == "get" {
			employeeDirectoryRead(op, responses)
		}
	case "/api/core/v1/admin/employee-activity":
		op["description"] = "Active superadmin. Count distinct employees with qualifying actual use events across the exact inclusive Shanghai window, brand and application scope. No employee details or inferred counts. When brand_id is omitted the one result is explicitly deduplicated across all brands."
		date := map[string]any{"type": "string", "format": "date"}
		field := map[string]any{"type": "string"}
		for _, key := range []string{"from", "to"} {
			params = append(params, map[string]any{"name": key, "in": "query", "required": true, "schema": date})
		}
		params = append(params, map[string]any{"name": "application_id", "in": "query", "required": false, "schema": field})
		op["parameters"] = append(params, map[string]any{"name": "brand_id", "in": "query", "required": false, "style": "form", "explode": true, "schema": map[string]any{"type": "array", "items": field, "minItems": 1, "maxItems": 100, "uniqueItems": true}})
		item := map[string]any{"type": "object", "additionalProperties": false, "required": []string{"brand_id", "state", "active_employee_count"}, "properties": map[string]any{"brand_id": field, "state": map[string]any{"enum": []string{"AVAILABLE", "NOT_CONNECTED", "UNAVAILABLE"}}, "active_employee_count": map[string]any{"type": []string{"integer", "null"}, "minimum": 0, "maximum": 1<<53 - 1}}}
		result := map[string]any{"type": "object", "additionalProperties": false, "required": []string{"from", "to", "application_id", "items"}, "properties": map[string]any{"from": date, "to": date, "application_id": field, "items": map[string]any{"type": "array", "minItems": 1, "maxItems": 100, "items": item}}}
		responses["200"] = map[string]any{"description": "Distinct employee counts and usage-event coverage", "content": map[string]any{"application/json": map[string]any{"schema": employeeActivityRead(op, result)}}}
		responses["422"] = map[string]string{"description": "Invalid dates, application or brand batch"}
		responses["503"] = map[string]string{"description": "Configured data source unavailable"}
		delete(responses, "409")
	case "/api/core/v1/admin/brand-business-outcomes":
		op["description"] = "Active superadmin. Batch exact-window cross-domain business outcomes by brand, in request order. A malformed brand window yields UNAVAILABLE only for that brand. An absent deduplicated ALL row yields NOT_CONNECTED."
		date := map[string]any{"type": "string", "format": "date"}
		for _, key := range []string{"from", "to"} {
			params = append(params, map[string]any{"name": key, "in": "query", "required": true, "schema": date})
		}
		params = append(params, map[string]any{"name": "application_id", "in": "query", "required": false, "schema": map[string]any{"type": "string"}})
		brands := map[string]any{"type": "array", "items": map[string]any{"type": "string"}, "minItems": 1, "maxItems": 100, "uniqueItems": true}
		op["parameters"] = append(params, map[string]any{"name": "brand_id", "in": "query", "required": true, "style": "form", "explode": true, "schema": brands})
		fields := map[string]any{"brand_id": map[string]any{"type": "string"}, "state": map[string]any{"enum": []string{"AVAILABLE", "NOT_CONNECTED", "UNAVAILABLE"}}}
		keys := []string{"total", "completed", "failed", "unknown", "confirmed_terminal_count"}
		for _, k := range keys {
			fields[k] = map[string]any{"type": []string{"integer", "null"}, "minimum": 0, "maximum": 1<<53 - 1}
		}
		item := map[string]any{"type": "object", "required": append(keys, "brand_id", "state"), "properties": fields, "additionalProperties": false}
		result := map[string]any{"type": "object", "required": []string{"from", "to", "application_id", "items"}, "properties": map[string]any{"from": date, "to": date, "application_id": map[string]any{"type": "string"}, "items": map[string]any{"type": "array", "minItems": 1, "maxItems": 100, "items": item}}}
		responses["200"] = map[string]any{"description": "Batch of brand business outcomes", "content": map[string]any{"application/json": map[string]any{"schema": managementReadSchema(op, result, "brand-business-outcomes")}}}
		responses["422"] = map[string]string{"description": "Invalid dates or brand batch"}
		responses["503"] = map[string]string{"description": "Configured data source unavailable"}
		delete(responses, "409")
	case "/api/core/v1/admin/business-outcome-trend":
		op["description"] = "Active superadmin. Daily business outcomes by Shanghai date of confirmed completion, failure or entry into an unresolved outcome. Exact certified brand/application scope only. Missing days remain gaps; no interpolation from dispatches or multi-day aggregates."
		date := map[string]any{"type": "string", "format": "date"}
		field := map[string]any{"type": "string"}
		for _, k := range []string{"from", "to", "brand_id", "application_id", "module_id"} {
			isDate := k == "from" || k == "to"
			schema := field
			if isDate {
				schema = date
			}
			if k == "module_id" {
				schema = map[string]any{"enum": []string{"P1", "P2", "P3", "P4"}}
			}
			params = append(params, map[string]any{"name": k, "in": "query", "required": isDate, "schema": schema})
		}
		op["parameters"] = params
		count := map[string]any{"type": []string{"integer", "null"}, "minimum": 0, "maximum": 1<<53 - 1}
		item := map[string]any{"type": "object", "additionalProperties": false, "required": []string{"date", "state", "completed", "failed", "unknown"}, "properties": map[string]any{"date": date, "state": map[string]any{"enum": []string{"AVAILABLE", "NOT_CONNECTED", "UNAVAILABLE"}}, "completed": count, "failed": count, "unknown": count}}
		result := map[string]any{"type": "object", "required": []string{"from", "to", "brand_id", "application_id", "module_id", "items"}, "properties": map[string]any{"from": date, "to": date, "brand_id": field, "application_id": field, "module_id": map[string]any{"enum": []string{"", "P1", "P2", "P3", "P4"}}, "items": map[string]any{"type": "array", "minItems": 1, "maxItems": 90, "items": item}}}
		responses["200"] = map[string]any{"description": "Business outcome trend in ascending day order", "content": map[string]any{"application/json": map[string]any{"schema": managementReadSchema(op, result, "business-outcome-trend")}}}
		responses["422"] = map[string]string{"description": "Invalid scope or date range (up to 90 inclusive Shanghai days)"}
		responses["503"] = map[string]string{"description": "Configured daily data source unavailable"}
		delete(responses, "409")
	case "/api/core/v1/admin/business-outcomes":
		op["description"] = "Active Core superadmin. Inclusive Shanghai dates, optional brand and application. Distinct business tasks in the selected scope. Totals require cross-domain deduplication. Confirmed terminal tasks are the denominator of completion rate. Missing complete evidence yields NOT_CONNECTED with null counts."
		date := map[string]any{"type": "string", "format": "date"}
		field := map[string]string{"type": "string"}
		for _, key := range []string{"from", "to", "brand_id", "application_id"} {
			var schema any = date
			if key == "brand_id" || key == "application_id" {
				schema = field
			}
			params = append(params, map[string]any{"name": key, "in": "query", "required": key == "from" || key == "to", "schema": schema})
		}
		op["parameters"] = params
		counts := func(domain bool) map[string]any {
			keys := []string{"total", "completed", "pending", "failed", "unknown", "confirmed_terminal_count"}
			properties := map[string]any{}
			for _, key := range keys {
				properties[key] = map[string]any{"type": []string{"integer", "null"}, "minimum": 0, "maximum": 1<<53 - 1}
			}
			properties["state"] = map[string]any{"enum": []string{"AVAILABLE", "NOT_CONNECTED"}}
			keys = append(keys, "state")
			if domain {
				keys = append(keys, "module_id", "event_coverage", "metrics_state", "metrics")
				properties["event_coverage"] = map[string]any{"enum": []string{"COMPLETE", "PARTIAL", "NOT_CONNECTED", "UNKNOWN"}}
				properties["metrics_state"] = map[string]any{"enum": []string{"AVAILABLE", "NOT_CONNECTED", "UNAVAILABLE"}}
				metric := map[string]any{"type": "object", "additionalProperties": false, "required": []string{"metric_id", "label", "unit", "value"}, "properties": map[string]any{"metric_id": field, "label": field, "unit": map[string]any{"enum": []string{"COUNT", "PERCENT", "MS"}}, "value": map[string]any{"type": []string{"number", "null"}, "minimum": 0, "maximum": 1<<53 - 1}}}
				properties["metrics"] = map[string]any{"type": "array", "maxItems": 32, "items": metric}
				properties["module_id"] = map[string]any{"enum": []string{"P1", "P2", "P3", "P4"}}
			}
			return map[string]any{"type": "object", "required": keys, "properties": properties, "additionalProperties": false}
		}
		result := map[string]any{"type": "object", "additionalProperties": false, "required": []string{"from", "to", "brand_id", "application_id", "domains", "totals"}, "properties": map[string]any{"from": date, "to": date, "brand_id": field, "application_id": field, "domains": map[string]any{"type": "array", "items": counts(true), "minItems": 4, "maxItems": 4}, "totals": counts(false)}}
		responses["200"] = map[string]any{"description": "Scoped business outcomes", "content": map[string]any{"application/json": map[string]any{"schema": managementReadSchema(op, result, "business-outcomes")}}}
		responses["422"] = map[string]string{"description": "Invalid scope or dates"}
		responses["503"] = map[string]string{"description": "Configured outcome view unavailable or contained invalid evidence"}
		delete(responses, "409")
	case "/api/core/v1/admin/effort-operation-samples":
		op["description"] = "Active superadmin only. Up to 50 qualified samples per page, ordered by public task reference. An empty next_cursor ends pagination. Only explicitly public references are returned."
		for _, key := range []string{"from", "to", "brand_id", "module_id", "operation_id", "cursor"} {
			schema := map[string]any{"type": "string", "minLength": 1}
			if key == "from" || key == "to" {
				schema["format"] = "date"
			}
			if key == "module_id" {
				schema["enum"] = []string{"P1", "P2", "P3", "P4"}
			}
			params = append(params, map[string]any{"name": key, "in": "query", "schema": schema, "required": key != "from" && key != "cursor"})
		}
		op["parameters"] = params
		sampleFields := map[string]any{}
		required := []string{"task_ref", "baseline_version", "execution_ref", "result_ref", "measurement_date", "manual_baseline_ms", "human_intervention_ms", "machine_ms"}
		for _, k := range required[:5] {
			sampleFields[k] = map[string]any{"type": "string"}
		}
		sampleFields["measurement_date"] = map[string]any{"type": "string", "format": "date"}
		for _, k := range required[5:] {
			sampleFields[k] = map[string]any{"type": "integer", "minimum": 0, "maximum": 1<<53 - 1}
		}
		sampleFields["machine_ms"] = map[string]any{"type": []string{"integer", "null"}, "minimum": 0, "maximum": 1<<53 - 1}
		item := map[string]any{"type": "object", "properties": sampleFields, "required": required, "additionalProperties": false}
		result := map[string]any{"type": "object", "required": []string{"state", "next_cursor", "items"}, "properties": map[string]any{"state": map[string]any{"enum": []string{"AVAILABLE", "NO_DATA", "NOT_CONNECTED"}}, "next_cursor": map[string]any{"type": "string"}, "items": map[string]any{"type": "array", "maxItems": 50, "items": item}}}
		responses["200"] = map[string]any{"description": "Public operation samples", "content": map[string]any{"application/json": map[string]any{"schema": result}}}
		responses["422"] = map[string]string{"description": "Invalid query scope or cursor"}
		responses["503"] = map[string]string{"description": "Operation samples unavailable"}
		delete(responses, "409")
	case "/api/core/v1/admin/execution-timing":
		op["description"] = "Active Core superadmin only. Aggregates scoped workspace measurements independently by completion date in Asia/Shanghai. Human effort requires a completed business task, comparable scope, a confirmed baseline reference and execution evidence. No task, employee or evidence reference details are returned."
		date := map[string]any{"type": "string", "format": "date"}
		op["parameters"] = []any{
			map[string]any{"name": "from", "in": "query", "required": false, "description": "Inclusive start date in Asia/Shanghai. Omit to include the earliest qualifying sample. An explicit empty value is invalid.", "schema": date},
			map[string]any{"name": "to", "in": "query", "required": true, "description": "Inclusive end date", "schema": date},
			map[string]any{"name": "brand_id", "in": "query", "required": false, "description": "Omit to aggregate all brands. An explicit empty value is invalid.", "schema": map[string]any{"type": "string", "minLength": 1}},
			map[string]any{"name": "module_id", "in": "query", "required": false, "description": "Trusted workspace module. Omit to aggregate all modules. An explicit empty value is invalid.", "schema": map[string]any{"type": "string", "enum": []string{"P1", "P2", "P3", "P4"}}},
		}
		count := map[string]any{"type": "integer", "minimum": 0}
		mean := map[string]any{"type": []string{"integer", "null"}, "minimum": 0, "description": "Rounded mean in milliseconds, null when no samples qualify"}
		state := map[string]any{"type": "string", "enum": []string{"AVAILABLE", "NO_DATA", "NOT_CONNECTED"}}
		duration := map[string]any{"type": []string{"integer", "null"}, "minimum": 0}
		effortGroups := func(weekly bool) map[string]any {
			signed := map[string]any{"type": "integer", "minimum": -(1<<53 - 1), "maximum": 1<<53 - 1}
			fields := map[string]any{"saved_ms": signed, "sample_count": map[string]any{"type": "integer", "minimum": 1, "maximum": 1<<53 - 1}}
			required := []string{"saved_ms", "sample_count"}
			if weekly {
				fields["week_start"] = date
				fields["cumulative_saved_ms"] = signed
				required = append(required, "week_start", "cumulative_saved_ms")
			} else {
				fields["module_id"] = map[string]any{"enum": []string{"P1", "P2", "P3", "P4"}}
				required = append(required, "module_id")
			}
			return map[string]any{"type": "array", "items": map[string]any{"type": "object", "additionalProperties": false, "properties": fields, "required": required}}
		}
		operationKeys := []string{"operation_id", "operation_name", "brand_id", "module_id", "sample_count", "manual_baseline_ms", "human_intervention_ms", "machine_total_ms"}
		operationFields := map[string]any{}
		for _, key := range operationKeys[:4] {
			operationFields[key] = map[string]any{"type": "string"}
		}
		for _, key := range operationKeys[4:] {
			operationFields[key] = map[string]any{"type": "integer", "minimum": 0, "maximum": 1<<53 - 1}
		}
		operationFields["machine_total_ms"] = duration
		operations := map[string]any{"type": "array", "items": map[string]any{"type": "object", "additionalProperties": false, "properties": operationFields, "required": operationKeys}}
		human := map[string]any{"type": "object", "additionalProperties": false,
			"required": []string{"operations", "weekly", "by_module", "state", "manual_baseline_ms", "human_intervention_ms", "saved_ms", "savings_ratio", "sample_count"},
			"properties": map[string]any{"operations": operations, "weekly": effortGroups(true), "by_module": effortGroups(false), "state": map[string]any{"enum": []string{"AVAILABLE", "NO_DATA", "NOT_CONNECTED", "UNAVAILABLE"}}, "manual_baseline_ms": duration, "human_intervention_ms": duration,
				"saved_ms": map[string]any{"type": []string{"integer", "null"}}, "savings_ratio": map[string]any{"type": []string{"number", "null"}},
				"sample_count": map[string]any{"type": []string{"integer", "null"}, "minimum": 0},
			}}
		result := map[string]any{"type": "object", "additionalProperties": false, "required": []string{
			"execution_count", "execution_avg_ms", "execution_total_ms", "delivery_count", "delivery_avg_ms", "source", "timing_state", "human_effort",
		}, "properties": map[string]any{
			"execution_count": count, "execution_avg_ms": mean, "delivery_count": count, "delivery_avg_ms": mean,
			"execution_total_ms": map[string]any{"type": []string{"integer", "null"}, "minimum": 0, "maximum": 1<<53 - 1,
				"description": "Exact sum in milliseconds over the execution samples, null for no samples or a sum outside the JSON safe integer range"},
			"source": map[string]any{"type": "string"}, "timing_state": state, "human_effort": human,
		}}
		responses["200"] = map[string]any{"description": "Scoped timing samples", "content": map[string]any{"application/json": map[string]any{"schema": managementReadSchema(op, result, "execution-timing")}}}
		responses["422"] = map[string]string{"description": "Invalid date range, brand or module identifier, repeated or unknown parameter"}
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
		fields := map[string]any{"mode": map[string]any{"const": "SIT_SYNTHETIC_ACCEPTANCE"}, "dataset_id": map[string]any{"type": "string", "minLength": 1}, "application_id": map[string]any{"type": "string", "minLength": 1}, "standard_sha256": map[string]any{"type": "string", "pattern": "^[a-f0-9]{64}$"}}
		for _, key := range []string{"task_id", "execution_id", "brand_id"} {
			fields[key] = map[string]any{"type": "string"}
		}
		properties["collection_source"] = map[string]any{"type": "object", "additionalProperties": false,
			"required": []string{"mode", "dataset_id", "task_id", "execution_id", "brand_id", "application_id", "standard_sha256"}, "properties": fields,
			"description": "Optional Core-attested synthetic source; ordinary source responses omit this field. Bound to the actual redeemed task and execution; never inferred from current configuration on replay."}
	}
	result := map[string]any{"type": "object", "required": required, "properties": properties}
	return map[string]any{"description": description, "content": map[string]any{
		"application/json": map[string]any{"schema": result},
	}}
}

// Only the shared fields of legacy union types are part of this inventory.
func keepProperties(object map[string]any, names ...string) {
	props := object["properties"].(map[string]any)
	for _, name := range names {
		if _, ok := props[name]; !ok {
			panic("missing common API field: " + name)
		}
	}
	for key := range props {
		if !contains(names, key) {
			delete(props, key)
		}
	}
}

func commonReviewStart(object map[string]any) map[string]any {
	keepProperties(object, "application_id", "binding_id", "brand_id", "due_at", "execution_id", "resource_generation", "scheduled_reviews", "task_id")
	return object
}

func ruleBundleSchema() map[string]any {
	text := map[string]any{"type": "string"}
	return map[string]any{"type": "object", "additionalProperties": false, "properties": map[string]any{
		"application_id": text, "brand_id": text, "files": map[string]any{"type": "object", "additionalProperties": text},
		"sha256": text, "task_id": text, "version": text,
	}}
}

func expiredOfferResponse() map[string]any {
	id := map[string]any{"type": "string"}
	failure := map[string]any{"type": "object", "required": []string{"code", "outcome"}, "properties": map[string]any{
		"code": map[string]any{"const": "REVIEW_SESSION_APPROVAL_EXPIRED"}, "outcome": map[string]any{"const": "NOT_APPLIED"},
	}}
	ordinary := map[string]any{"type": "object", "additionalProperties": false, "required": []string{"error"}, "properties": map[string]any{"error": failure}}
	props := map[string]any{"error": failure, "available": map[string]any{"const": false}, "unclaimed": map[string]any{"const": true},
		"brand_id": id, "application_id": id, "task_id": id, "execution_id": id, "binding_id": id,
		"resource_generation": map[string]any{"type": "integer", "minimum": 1},
		"review_resource_id":  id, "review_resource_generation": map[string]any{"const": 1}}
	terminal := map[string]any{"type": "object", "additionalProperties": false, "properties": props,
		"required":          []string{"error", "available", "unclaimed", "brand_id", "application_id", "task_id", "execution_id", "binding_id", "resource_generation"},
		"dependentRequired": map[string][]string{"review_resource_id": {"review_resource_generation"}, "review_resource_generation": {"review_resource_id"}}}
	return map[string]any{"description": "Ordinary challenge expiry renews the same offer. Only the matching terminal Chrome offer receipt confirms no claim. A redeemed offer also identifies the temporary review resource.",
		"content": map[string]any{"application/json": map[string]any{"schema": map[string]any{"oneOf": []any{ordinary, terminal}}}}}
}

// Project attachment and promotion operations have no implementation in the
// public contract. The generic file and task endpoints remain public.
func projectOnlyOperation(method, path string) bool {
	const prefix = "/api/core/v1/"
	rest, ok := strings.CutPrefix(path, prefix)
	if !ok {
		return false
	}
	if method == "get" {
		group, tail, _ := strings.Cut(rest, "/")
		return tail == "{task_id}/{file_id}/content" &&
			(strings.HasSuffix(group, "-evidence") || strings.HasSuffix(group, "-pdf"))
	}
	if method == "post" {
		suffix, scoped := strings.CutPrefix(rest, "service-task-workspaces/{module_id}/{application_id}/{brand_id}/")
		return scoped && strings.Count(suffix, "/") == 1 && strings.HasSuffix(suffix, "-promotions/{operation}")
	}
	return false
}
