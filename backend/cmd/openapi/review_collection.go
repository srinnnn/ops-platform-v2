package main

import "strings"

func reviewCollectionOperation(op map[string]any, method, path string, params []any) {
	const base = "/api/core/v1/admin/review-collections"
	if method != "get" || path != base && path != base+"/summary" && path != base+"/{task_id}" {
		return
	}
	op["description"] = "Read only authenticated, explicitly registered P4 task workspace summaries. Require administrator and current brand/application view permission. Merchant-global coupon scope remains UNKNOWN independently of the original algorithm result."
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
		for _, field := range []string{"total", "result_count", "collection_complete", "collection_incomplete", "collection_unknown", "archive_verified", "archive_pending", "archive_unknown", "exception_count"} {
			props[field] = map[string]any{"anyOf": []any{map[string]any{"type": "integer", "minimum": 0}, map[string]any{"type": "null"}}}
		}
		for _, field := range []string{"states", "outcomes"} {
			props[field] = map[string]any{"anyOf": []any{map[string]any{"type": "object", "additionalProperties": map[string]any{"type": "integer", "minimum": 0}}, map[string]any{"type": "null"}}}
		}
		result = map[string]any{"type": "object", "properties": props}
	default:
		result = item
	}
	op["parameters"] = params
	op["responses"].(map[string]any)["200"] = map[string]any{"description": "Scoped task facts; null means unknown or disconnected, not zero or confirmed", "content": map[string]any{"application/json": map[string]any{"schema": result}}}
}
