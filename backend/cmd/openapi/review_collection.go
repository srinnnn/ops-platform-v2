package main

import "strings"

func reviewCollectionOperation(op map[string]any, method, path string, params []any) {
	const base = "/api/core/v1/admin/review-collections"
	const employee = "/api/core/v1/me/review-collections"
	if method == "get" && (path == employee || path == employee+"/{task_id}") {
		responses := op["responses"].(map[string]any)
		afReviewCollectionOperation(op, responses, path, params)
		responses["200"] = reviewCollectionSchemaResponse(afReviewCollectionResponseSchema(path))
		return
	}
	if method != "get" || path != base && path != base+"/summary" && path != base+"/{task_id}" {
		return
	}
	op["description"] = "Read only authenticated, explicitly registered P4 task workspace summaries. Require administrator and current brand/application view permission. Rituals distinguishes INCOMPLETE from UNKNOWN in review outcomes and summary counts. Merchant-global coupon scope remains UNKNOWN independently of the original algorithm result."
	for _, name := range []string{"brand_id", "application_id", "employee_id", "state", "operation", "from", "to"} {
		value := map[string]any{"type": "string"}
		if name == "from" || name == "to" {
			value["format"] = "date"
		}
		params = append(params, map[string]any{"name": name, "in": "query", "required": name == "brand_id" || name == "application_id", "schema": value})
	}
	item := schema(types["reviewCollectionItem"], 0)
	delete(item["properties"].(map[string]any), "executionID")
	capture := schema(types["reviewCollectionCapture"], 0)
	properties := capture["properties"].(map[string]any)
	for field, value := range map[string]string{"identity_source": "COLLECTOR_OBSERVED", "context_kind": "MERCHANT_GLOBAL", "coupon_shop_scope": "UNKNOWN", "coupon_brand_scope": "UNKNOWN"} {
		properties[field] = map[string]any{"type": "string", "enum": []string{value}}
	}
	item["properties"].(map[string]any)["collection"] = map[string]any{"anyOf": []any{capture, map[string]any{"type": "null"}}}
	var result map[string]any
	switch {
	case path == base:
		params = append(params, map[string]any{"name": "limit", "in": "query", "schema": map[string]any{"type": "integer", "minimum": 1, "maximum": 100, "default": 20}}, map[string]any{"name": "cursor", "in": "query", "schema": map[string]any{"type": "string"}})
		result = map[string]any{"type": "object", "properties": map[string]any{"source_state": map[string]any{"type": "string"}, "items": map[string]any{"type": "array", "items": item}, "next_cursor": map[string]any{"anyOf": []any{map[string]any{"type": "string"}, map[string]any{"type": "null"}}}}}
	case strings.HasSuffix(path, "/summary"):
		props := map[string]any{"source_state": map[string]any{"type": "string"}}
		for _, field := range []string{"total", "result_count", "collection_complete", "collection_incomplete", "collection_unknown", "archive_verified", "archive_pending", "archive_unknown", "exception_count", "technical_failure_count", "business_difference_count"} {
			props[field] = map[string]any{"anyOf": []any{map[string]any{"type": "integer", "minimum": 0}, map[string]any{"type": "null"}}}
		}
		for _, field := range []string{"states", "outcomes"} {
			props[field] = map[string]any{"anyOf": []any{map[string]any{"type": "object", "additionalProperties": map[string]any{"type": "integer", "minimum": 0}}, map[string]any{"type": "null"}}}
		}
		result = map[string]any{"type": "object", "properties": props}
	default:
		result = item
	}
	// The existing AF reader and registered collector reader share admin URLs;
	// application_id selects the original response contract, never its producer.
	if path != base+"/summary" {
		if path == base {
			result["required"] = []string{"source_state", "items", "next_cursor"}
		} else {
			result["required"] = []string{"task_id", "application_id"}
			result["properties"].(map[string]any)["application_id"] = map[string]any{"type": "string", "not": map[string]any{"const": "p4-anf-hco-review"}}
		}
		result = map[string]any{"oneOf": []any{result, afReviewCollectionResponseSchema(path)}}
		op["description"] = op["description"].(string) + " Exact application_id=p4-anf-hco-review retains the original AF/HCO v1 response; its bounded input and result never use the registered collector FUNCTIONS producer contract."
	}
	op["parameters"] = append(params,
		map[string]any{"name": "date_basis", "in": "query", "required": false, "schema": map[string]any{"type": "string", "enum": []string{"task_created"}}},
		map[string]any{"name": "exception", "in": "query", "required": false, "schema": map[string]any{"type": "string", "enum": []string{"true", "technical_failure", "business_difference"}}},
	)
	op["responses"].(map[string]any)["200"] = reviewCollectionSchemaResponse(result)
}

func reviewCollectionSchemaResponse(value map[string]any) map[string]any {
	return map[string]any{"description": "Scoped task facts; null means unknown or disconnected, not zero or confirmed", "content": map[string]any{"application/json": map[string]any{"schema": value}}}
}

func afReviewCollectionResponseSchema(path string) map[string]any {
	item := map[string]any{"type": "object", "required": []string{"task_id", "employee_id", "application_id", "state", "review_input", "review_result"}, "properties": map[string]any{
		"collection_source_mode": map[string]any{"type": "string", "const": "SIT_SYNTHETIC_ACCEPTANCE", "description": "Optional trusted historical source classification; absent without an issued source receipt. DATA_QUERY is a reading method and does not prove a real merchant source."},
		"task_id":                map[string]any{"type": "string"}, "employee_id": map[string]any{"type": "string"},
		"application_id": map[string]any{"const": "p4-anf-hco-review"}, "brand_id": map[string]any{"enum": []string{"e4df136a99874a164cf5910e8f8921c9", "ac21743329a6a4f80f7be4438c19c5ef"}},
		"state": map[string]any{"type": "string"}, "collection": map[string]any{"type": "object", "description": "Original AF/HCO schema_version=1 collection; missing or invalid facts stay UNKNOWN."},
		"review_result": map[string]any{"type": "object", "description": "Original bounded AF/HCO v1 product and label result; not the three-brand FUNCTIONS hash projection."},
		"review_input":  map[string]any{"type": "object", "description": "Original af-hco-review-rules-v1 input, bounded to 16 KiB; absent or oversized input stays disconnected or unavailable."},
	}}
	item["properties"].(map[string]any)["execution_id"] = map[string]any{"type": "string"}
	if path == "/api/core/v1/admin/review-collections" {
		item["properties"].(map[string]any)["recovery"] = schema(types["reviewRecoverySummary"], 0)
	}
	if path == "/api/core/v1/me/review-collections/{task_id}" {
		item["properties"].(map[string]any)["start_status"] = map[string]any{
			"type": "string", "enum": []string{"MANUAL", "AUTO", "AUTHORIZED", "STORE_BUSY", "EXPIRED", "UNAVAILABLE"},
			"description": "Employee detail only. Only QUEUED and MANUAL may offer manual launch. Authorization is checked again on approval.",
		}
	}
	if strings.HasSuffix(path, "/{task_id}") {
		return item
	}
	return map[string]any{"type": "object", "required": []string{"source", "items", "next_cursor"}, "properties": map[string]any{
		"source": map[string]any{"const": "core_service_task_workspaces"}, "items": map[string]any{"type": "array", "items": item},
		"next_cursor": map[string]any{"anyOf": []any{map[string]any{"type": "string"}, map[string]any{"type": "null"}}},
	}}
}
