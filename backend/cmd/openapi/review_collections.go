package main

import "strings"

func afReviewCollectionOperation(op, responses map[string]any, path string, params []any) {
	op["description"] = "Session-only AF/HCO P4 workspace summary projection. Employee reads require current own view permission; admin reads require superadmin. No workspace payload is selected. Valid v1 producer facts are AVAILABLE; missing collection is NOT_CONNECTED/UNKNOWN, invalid collection is UNAVAILABLE/UNKNOWN. Nullable counts remain null. Collection completion, business outcome and archive status are independent. review_result contains bounded product differences, duplicates, cumulative additions and activity-label overlaps; truncation never means a complete result. schedule_id, scheduled_for and schedule_status are read from the original Core-bound schedule and never dispatch on GET. review_input exposes only the bounded original approved parameters and standard SHA under af-hco-review-rules-v1; missing or oversized plans are NOT_CONNECTED or UNAVAILABLE without truncation. execution_source identifies the execution-bound current employee-agent resource and worker protocol version, not an attested installed package or historical runtime version. See API_CONTRACT.md for the full versioned response."
	op["description"] = op["description"].(string) + " Optional top-level collection_source_mode=SIT_SYNTHETIC_ACCEPTANCE is projected only from an independent Core-issued receipt matching the actual resource, employee, brand, application, task, execution, original SHA and dataset. Approval reservations alone are not evidence of use. Historical classification survives configuration expiry/removal without granting access or backfilling legacy records. Damaged evidence is isolated: list omits the entry and detail returns 404; it is never relabelled as a real source."
	text := fields{"type": "string"}
	stamp := fields{"type": "string", "format": "date-time"}
	props := fields{
		"task_created_at": stamp, "scheduled_for": stamp, "module_id": fields{"const": "P4"},
		"application_id": fields{"const": "p4-anf-hco-review"}, "review_outcome": fields{"enum": []string{"PASS", "FAIL", "UNKNOWN"}},
		"collection_source_mode": map[string]any{"type": "string", "const": "SIT_SYNTHETIC_ACCEPTANCE", "description": "Optional trusted historical source classification; absent without an issued source receipt. DATA_QUERY is a reading method and does not prove a real merchant source."},
	}
	for _, key := range []string{"task_id", "employee_id", "brand_id", "state", "shop_id", "standard_sha256", "execution_id", "schedule_id", "schedule_status"} {
		props[key] = text
	}
	for _, key := range []string{"revision", "progress_revision"} {
		props[key] = fields{"type": "integer", "minimum": 0}
	}
	for _, key := range []string{"collection", "review_result", "review_input", "execution_source", "file_archive"} {
		props[key] = fields{"type": "object"}
	}
	props["execution_device"] = fields{"const": "browser"}
	if path == "/api/core/v1/admin/review-collections/{task_id}" {
		props["trace"] = fields{"type": "object"}
		props["employee_name"] = text
	}
	if path == "/api/core/v1/me/review-collections/{task_id}" {
		props["start_status"] = fields{"type": "string", "enum": []string{"MANUAL", "AUTO", "AUTHORIZED", "STORE_BUSY", "EXPIRED", "UNAVAILABLE"}}
	}
	if path == "/api/core/v1/admin/review-collections" {
		props["recovery"] = fields{"type": "object", "additionalProperties": false, "properties": fields{
			"device_suffix": text, "recovery_mode": text, "state": text, "store_held": fields{"type": "boolean"}, "recovery_seconds": fields{"anyOf": []any{fields{"type": "integer"}, fields{"type": "null"}}},
		}}
	}
	item := fields{"type": "object", "additionalProperties": false, "properties": props, "required": []string{"task_id", "employee_id", "brand_id", "application_id", "module_id", "revision", "state", "review_outcome", "collection", "review_result", "execution_source"}}
	var response any = item
	bases := []string{"task_created", "business_completed"}
	op["description"] = op["description"].(string) + " Both list and detail accept the same explicit date_basis for the native projection of bound non-synthetic review tasks. A native item includes execution_id and task_created_at. Detail accepts no date bounds."
	if !strings.HasSuffix(path, "/{task_id}") {
		response = fields{"type": "object", "additionalProperties": false, "required": []string{"source", "items", "next_cursor"}, "properties": fields{
			"items": fields{"type": "array", "items": item}, "source": fields{"enum": []string{"core_service_task_workspaces", "CORE_REVIEW_TASK_PROJECTION"}},
			"date_basis": fields{"enum": bases}, "next_cursor": fields{"type": []string{"string", "null"}},
		}, "if": fields{"properties": fields{"source": fields{"const": "CORE_REVIEW_TASK_PROJECTION"}}}, "then": fields{"required": []string{"date_basis"}, "properties": fields{"items": fields{"items": fields{"required": []string{"task_created_at", "execution_id"}}}}}, "else": fields{"not": fields{"required": []string{"date_basis"}}}}
	}
	params = append(params, dateBasisParameter(bases...))
	responses["200"] = map[string]any{"description": "Permission-filtered review collection projection", "content": map[string]any{"application/json": map[string]any{"schema": response}}}
	params = append(params,
		map[string]any{"name": "brand_id", "in": "query", "required": true, "schema": map[string]any{"enum": []string{"e4df136a99874a164cf5910e8f8921c9", "ac21743329a6a4f80f7be4438c19c5ef"}}},
		map[string]any{"name": "application_id", "in": "query", "required": true, "schema": map[string]any{"const": "p4-anf-hco-review"}},
		map[string]any{"name": "employee_id", "in": "query", "schema": map[string]any{"type": "string"}, "description": "Employee endpoint accepts only the current employee; admin may filter one employee."})
	if !strings.HasSuffix(path, "/{task_id}") {
		params = append(params,
			map[string]any{"name": "limit", "in": "query", "schema": map[string]any{"type": "integer", "default": 20, "minimum": 1, "maximum": 100}},
			map[string]any{"name": "cursor", "in": "query", "schema": map[string]any{"type": "string"}, "description": "Signed, expiring, single-consumption cursor bound to actor, scope and every filter."},
			map[string]any{"name": "state", "in": "query", "schema": map[string]any{"enum": []string{"AWAITING_ORIGINAL", "PREPARED", "SCHEDULED", "BLOCKED", "QUEUED", "CLAIMED", "RUNNING", "WAITING_FOR_USER", "AUTH_EXPIRED", "UPLOAD_PENDING", "VALIDATING", "ARCHIVE_PENDING", "COMPLETED", "INCOMPLETE", "FAILED", "UNKNOWN", "CANCELLED"}}})
		for _, name := range []string{"from", "to"} {
			params = append(params, map[string]any{"name": name, "in": "query", "schema": map[string]any{"type": "string", "format": "date"}, "description": "Provide both dates, inclusive in Asia/Shanghai. Without date_basis filter collection updated_at. task_created uses bound task creation time; business_completed uses the qualified collection finish time."})
		}
	}
	op["parameters"] = params
	responses["404"] = map[string]any{"description": "Task absent or hidden by current scope, ownership or trusted binding"}
	responses["503"] = map[string]any{"description": "REVIEW_COLLECTION_UNAVAILABLE when the exact workspace enrollment or required schema is not available"}
}
