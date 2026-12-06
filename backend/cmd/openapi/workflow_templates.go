package main

import "strings"

func workflowTemplateOperation(op, responses map[string]any, method, path string, params []any) {
	text := map[string]any{"type": "string"}
	scope := map[string]any{"type": "string", "enum": []string{"personal", "company"}}
	jsonContent := func(value map[string]any) map[string]any {
		return map[string]any{"application/json": map[string]any{"schema": value}}
	}
	object := func(required []string, properties map[string]any) map[string]any {
		return map[string]any{"type": "object", "additionalProperties": false, "required": required, "properties": properties}
	}
	item := schema(types["workflowTemplate"], 0)
	item["required"] = []string{"template_id", "scope", "brand_id", "module_id", "application_id", "name", "description", "archived", "revision", "created_at"}
	item["properties"].(map[string]any)["scope"] = scope
	result := item
	responses["404"] = map[string]any{"description": "Template or brand not found or not visible to the caller"}
	if method == "get" {
		item["required"] = append(item["required"].([]string), "can_use")
		item["properties"].(map[string]any)["can_use"] = map[string]any{"type": "boolean", "description": "Current employee holds view and execute in this exact brand/module/application scope, plus file.upload when required by the workbench entry; business execution release is separately gated."}
		op["description"] = "Employee's private templates and permitted company templates, newest first."
		for _, name := range []string{"brand_id", "application_id", "cursor"} {
			params = append(params, map[string]any{"in": "query", "name": name, "schema": text})
		}
		params = append(params, map[string]any{"in": "query", "name": "scope", "schema": scope},
			map[string]any{"in": "query", "name": "limit", "schema": map[string]any{"type": "integer", "default": 20, "minimum": 1, "maximum": 100}})
		result = object([]string{"items", "next_cursor"}, map[string]any{"items": map[string]any{"type": "array", "items": item}, "next_cursor": map[string]any{"type": []string{"string", "null"}}})
		delete(responses, "409")
	} else {
		params = append(params, map[string]any{"in": "header", "name": "Idempotency-Key", "required": true, "schema": text})
		var request map[string]any
		if strings.HasSuffix(path, "/archives") {
			op["description"] = "Archive a personal template as its owner, or a company template as an active superadmin."
			request = object([]string{"expected_revision"}, map[string]any{"expected_revision": map[string]any{"type": "integer", "minimum": 1}})
			result = object([]string{"template_id", "archived", "revision"}, map[string]any{"template_id": text, "archived": map[string]any{"const": true}, "revision": map[string]any{"type": "integer"}})
		} else {
			op["description"] = "Create metadata only. Personal scope is the default; company scope requires an active superadmin."
			request = object([]string{"name", "brand_id", "application_id"}, map[string]any{
				"name": map[string]any{"type": "string", "minLength": 1, "maxLength": 60}, "description": map[string]any{"type": "string", "maxLength": 500},
				"brand_id": text, "application_id": text, "scope": scope,
			})
		}
		op["requestBody"] = map[string]any{"required": true, "content": jsonContent(request)}
	}
	op["parameters"] = params
	responses["200"] = map[string]any{"description": "Workflow template result", "content": jsonContent(result)}
}
