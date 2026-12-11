package main

import "strings"

func afReviewCollectionOperation(op, responses map[string]any, path string, params []any) {
	op["description"] = "Session-only AF/HCO P4 workspace summary projection. Employee reads require current own view permission; admin reads require superadmin. No workspace payload is selected. Valid v1 producer facts are AVAILABLE; missing collection is NOT_CONNECTED/UNKNOWN, invalid collection is UNAVAILABLE/UNKNOWN. Nullable counts remain null. Collection completion, business outcome and archive status are independent. review_result contains bounded product differences, duplicates, cumulative additions and activity-label overlaps; truncation never means a complete result. schedule_id, scheduled_for and schedule_status are read from the original Core-bound schedule and never dispatch on GET. review_input exposes only the bounded original approved parameters and standard SHA under af-hco-review-rules-v1; missing or oversized plans are NOT_CONNECTED or UNAVAILABLE without truncation. execution_source identifies the execution-bound current employee-agent resource and worker protocol version, not an attested installed package or historical runtime version. See API_CONTRACT.md for the full versioned response."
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
			params = append(params, map[string]any{"name": name, "in": "query", "schema": map[string]any{"type": "string", "format": "date"}, "description": "Provide both dates, inclusive in Asia/Shanghai, filtering collection updated_at. Undated historical records are excluded; this is not task creation time."})
		}
	}
	op["parameters"] = params
	responses["404"] = map[string]any{"description": "Task absent or hidden by current scope, ownership or trusted binding"}
	responses["503"] = map[string]any{"description": "REVIEW_COLLECTION_UNAVAILABLE when the exact workspace enrollment or required schema is not available"}
}
