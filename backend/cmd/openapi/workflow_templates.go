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
	item["properties"].(map[string]any)["preset"] = workflowPresetSchema()
	result := item
	responses["404"] = map[string]any{"description": "Template or brand not found or not visible to the caller"}
	if method == "get" {
		item["required"] = append(item["required"].([]string), "can_use")
		item["properties"].(map[string]any)["can_use"] = map[string]any{"type": "boolean", "description": "Current employee holds view and execute in this exact brand/module/application scope, plus file.upload when required by the workbench entry; business execution release is separately gated."}
		op["description"] = "Employee's private templates and permitted company templates, newest first."
		if strings.Contains(path, "workflow-template-submissions/") {
			op["description"] = "Read the original employee-owned create idempotency key only; FOUND returns the current original template including archive/use state. NOT_FOUND does not prove an in-flight create was not applied. No writes or retries."
			result = object([]string{"status", "template"}, map[string]any{"status": map[string]any{"type": "string", "enum": []string{"FOUND", "NOT_FOUND"}}, "template": map[string]any{"anyOf": []any{item, map[string]any{"type": "null"}}}})
		} else if strings.HasSuffix(path, "/{template_id}") {
			op["description"] = "Read the current template including archived state. Private templates require ownership; company templates require current view permission. Archived templates cannot be used. A missing template is not archive confirmation."
			result = item
		} else {
			for _, name := range []string{"brand_id", "application_id", "cursor"} {
				params = append(params, map[string]any{"in": "query", "name": name, "schema": text})
			}
			params = append(params, map[string]any{"in": "query", "name": "scope", "schema": scope},
				map[string]any{"in": "query", "name": "limit", "schema": map[string]any{"type": "integer", "default": 20, "minimum": 1, "maximum": 100}})
			result = object([]string{"items", "next_cursor"}, map[string]any{"items": map[string]any{"type": "array", "items": item}, "next_cursor": map[string]any{"type": []string{"string", "null"}}})
		}
		delete(responses, "409")
	} else {
		params = append(params, map[string]any{"in": "header", "name": "Idempotency-Key", "required": true, "schema": text})
		var request map[string]any
		if strings.HasSuffix(path, "/archives") {
			op["description"] = "Archive a personal template as its owner, or a company template as an active superadmin."
			request = object([]string{"expected_revision"}, map[string]any{"expected_revision": map[string]any{"type": "integer", "minimum": 1}})
			result = object([]string{"template_id", "archived", "revision"}, map[string]any{"template_id": text, "archived": map[string]any{"const": true}, "revision": map[string]any{"type": "integer"}})
		} else {
			op["description"] = "Create template metadata and optional AF/HCO review preset, limited to 64 KiB UTF-8 JSON and exact AF/HCO brand/P4/application scope. No file, credential, permission, schedule or recipient is saved. Personal scope is default; company requires an active superadmin. Existing idempotency covers the canonical preset."
			request = object([]string{"name", "brand_id", "application_id"}, map[string]any{
				"name": map[string]any{"type": "string", "minLength": 1, "maxLength": 60}, "description": map[string]any{"type": "string", "maxLength": 500},
				"brand_id": text, "application_id": text, "scope": scope,
				"preset": map[string]any{"anyOf": []any{workflowPresetSchema(), map[string]any{"type": "null"}}},
			})
		}
		op["requestBody"] = map[string]any{"required": true, "content": jsonContent(request)}
	}
	op["parameters"] = params
	responses["200"] = map[string]any{"description": "Workflow template result", "content": jsonContent(result)}
}

func workflowPresetSchema() map[string]any {
	object := func(required []string, properties map[string]any) map[string]any {
		return map[string]any{"type": "object", "additionalProperties": false, "required": required, "properties": properties}
	}
	array := func(item map[string]any, min, max int) map[string]any {
		return map[string]any{"type": "array", "items": item, "minItems": min, "maxItems": max, "uniqueItems": true}
	}
	sheet := map[string]any{"type": "string", "minLength": 1, "maxLength": 31}
	column := map[string]any{"type": "integer", "minimum": 0, "maximum": 9007199254740991}
	values := array(map[string]any{"type": "string", "minLength": 1, "maxLength": 2048, "pattern": "^(s:|n:|d:|b:|null:)"}, 1, 20000)
	filterColumn := object([]string{"column_index", "values"}, map[string]any{"column_index": column, "values": values})
	priceFlags := array(map[string]any{"type": "string", "minLength": 1, "maxLength": 2048}, 0, 100)
	priceFlags["description"] = "An empty array skips price filtering for this sheet. A nonempty array preserves the selected price flags."
	filter := object([]string{"sheet_name", "price_flags", "columns"}, map[string]any{"sheet_name": sheet, "price_flags": priceFlags, "columns": array(filterColumn, 0, 30)})
	parameters := object([]string{"activity_id", "sheets", "filters", "product_source"}, map[string]any{
		"activity_id": map[string]any{"type": "string", "pattern": "^P[0-9]{1,79}$"}, "sheets": array(sheet, 1, 255), "baseline_sheet": map[string]any{"anyOf": []any{sheet, map[string]any{"type": "null"}}},
		"filters": array(filter, 0, 256), "product_source": map[string]any{"type": "string", "enum": []string{"DATA_QUERY", "PAGE"}},
	})
	header := object([]string{"sheet_name", "column_index", "label"}, map[string]any{"sheet_name": sheet, "column_index": column, "label": map[string]any{"type": "string", "minLength": 1, "maxLength": 256}})
	result := object([]string{"kind", "schema_version", "parameters", "column_headers"}, map[string]any{
		"kind": map[string]any{"const": "af-hco-review"}, "schema_version": map[string]any{"const": 1}, "parameters": parameters, "column_headers": array(header, 0, 7680),
	})
	result["description"] = "64 KiB maximum UTF-8 JSON; exact AF/HCO scope only. Unique filter sheet names and column indices, an independent baseline, and exactly one header for every selected filter column are checked by Core. No unknown/duplicate JSON fields."
	return result
}
