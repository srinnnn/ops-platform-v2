package main

func notificationIdentityOperation(op, responses map[string]any, path string, params []any) {
	admin := path == "/api/core/v1/me/task-notification-employees"
	op["description"] = "Return only the authenticated employee trusted self binding after validating the requested business scope. No search, no new tables, no Feishu identifier disclosure."
	for _, name := range []string{"brand_id", "application_id"} {
		params = append(params, map[string]any{"name": name, "in": "query", "required": true, "schema": map[string]any{"type": "string"}})
	}
	maximum := 1
	hasMore := map[string]any{"const": false}
	if admin {
		op["description"] = "Search active employees with unique trusted personal bindings. AF/HCO operators can search colleagues with access to that brand and application. Other searches require superadmin status. Returns personal recipient UUIDs and employee names, never Feishu identifiers."
		params = append(params, map[string]any{"name": "q", "in": "query", "required": true, "schema": map[string]any{"type": "string", "minLength": 2, "maxLength": 40}})
		maximum = 20
		hasMore = map[string]any{"type": "boolean"}
	}
	op["parameters"] = params
	item := map[string]any{
		"type": "object", "additionalProperties": false, "required": []string{"recipient_id", "display_name"},
		"properties": map[string]any{"recipient_id": map[string]any{"type": "string", "format": "uuid"}, "display_name": map[string]any{"type": "string"}},
	}
	response := map[string]any{
		"type": "object", "additionalProperties": false, "required": []string{"state", "items", "has_more"},
		"properties": map[string]any{
			"state": map[string]any{"enum": []string{"NOT_CONNECTED", "AVAILABLE", "UNAVAILABLE"}},
			"items": map[string]any{"type": "array", "maxItems": maximum, "items": item}, "has_more": hasMore,
		},
	}
	responses["200"] = map[string]any{"description": "Trusted personal recipient directory", "content": map[string]any{"application/json": map[string]any{"schema": response}}}
	responses["404"] = map[string]any{"description": "Missing or unauthorized business scope"}
	responses["422"] = map[string]any{"description": "Invalid query or business scope"}
	delete(responses, "409")
}
