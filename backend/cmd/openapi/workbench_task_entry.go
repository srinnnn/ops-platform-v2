package main

func workbenchTaskEntryOperation(op, responses map[string]any, params []any) {
	op["description"] = "Read task entry availability for one brand and application under the employee's current view grant. Legacy enrollment does not enable the entry. TB_CHANNEL_WEEKLY requires its verified ToryBurch workspace, execute, dictionary.read and file.upload."
	id := map[string]any{"type": "string", "pattern": "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$"}
	for _, name := range []string{"brand_id", "application_id"} {
		params = append(params, map[string]any{"name": name, "in": "query", "required": true, "schema": id})
	}
	op["parameters"] = params
	response := map[string]any{
		"type":                 "object",
		"additionalProperties": false,
		"required":             []string{"brand_id", "application_id", "module_id", "entry", "reason"},
		"properties": map[string]any{
			"brand_id": id, "application_id": id,
			"module_id": map[string]any{"type": "string", "enum": []string{"P1", "P2", "P3", "P4"}},
			"entry":     map[string]any{"type": "string", "enum": []string{"", "ANF_HCO_REVIEW", "P4_COLLECTOR_REVIEW", "RITUALS_REVIEW", "PLATFORM_VALIDATION", "TB_CHANNEL_WEEKLY"}},
			"reason":    map[string]any{"type": "string", "enum": []string{"AVAILABLE", "NOT_RELEASED", "NO_EXECUTE_PERMISSION", "DEPENDENCY_UNAVAILABLE"}},
		},
	}
	responses["200"] = map[string]any{
		"description": "Entry availability with an empty entry when there is no launch target",
		"content":     map[string]any{"application/json": map[string]any{"schema": response}},
	}
	responses["403"] = map[string]any{"description": "Session is not an employee principal"}
	responses["404"] = map[string]any{"description": "Brand or application is missing or outside the employee's current view grant"}
	delete(responses, "409")
}
