package main

func metricHeader(name, value, description string) fields {
	return fields{"name": name, "in": "header", "required": false, "schema": fields{"type": "string", "const": value}, "description": description}
}

func employeeActivityRead(op, legacy fields) fields {
	op["parameters"] = append(op["parameters"].([]any), metricHeader("X-Ops-Activity-Metrics", "business", "Return distinct business activity by Shanghai activity date. An exact authoritative row takes precedence. Otherwise the count covers only evidenced Core business operations and executions."))
	props := legacy["properties"].(fields)
	list := props["items"].(fields)
	row := extendObject(list["items"].(fields), fields{"source": fields{"enum": []string{"CORE_BUSINESS_ACTIVITY", "AUTHORITATIVE_VIEW"}}, "coverage": reviewCoverageSchema("business_activity"), "state": fields{"enum": []string{"AVAILABLE", "PARTIAL", "NOT_CONNECTED", "UNAVAILABLE"}}}, "source", "coverage")
	var variants []fields
	for _, v := range [][3]string{{"AVAILABLE", "FULL", "AUTHORITATIVE_VIEW"}, {"UNAVAILABLE", "NOT_CONNECTED", "AUTHORITATIVE_VIEW"}, {"PARTIAL", "PARTIAL", "CORE_BUSINESS_ACTIVITY"}, {"NOT_CONNECTED", "NOT_CONNECTED", "CORE_BUSINESS_ACTIVITY"}} {
		count := "integer"
		if v[1] == "NOT_CONNECTED" {
			count = "null"
		}
		variants = append(variants, fields{"properties": fields{"source": fields{"const": v[2]}, "state": fields{"const": v[0]}, "active_employee_count": fields{"type": count}, "coverage": fields{"properties": fields{"state": fields{"const": v[1]}}}}})
	}
	row["oneOf"] = variants
	native := extendObject(legacy, fields{"date_basis": fields{"const": "business_activity"}, "source": fields{"const": "CORE_BUSINESS_ACTIVITY"}, "items": fields{"type": "array", "minItems": 1, "maxItems": 100, "items": row}}, "source", "date_basis")
	return fields{"oneOf": []fields{legacy, native}}
}

func employeeDirectoryRead(op, responses fields) {
	op["parameters"] = []any{
		fields{"name": "limit", "in": "query", "schema": fields{"type": "integer", "minimum": 1, "maximum": 100, "default": 20}},
		fields{"name": "cursor", "in": "query", "schema": fields{"type": "string"}},
		metricHeader("X-Ops-Employee-Metrics", "authorization", "Include current distinct authorized employees, independent of pagination."),
	}
	text := fields{"type": "string"}
	employee := fields{"type": "object", "additionalProperties": false, "required": []string{"employee_id", "name", "status", "is_superadmin", "revision"}, "properties": fields{
		"employee_id": text, "name": text, "status": text, "is_superadmin": fields{"type": "boolean"}, "revision": fields{"type": "integer"},
	}}
	auth := fields{"type": "object", "additionalProperties": false, "required": []string{"state", "as_of", "authorized_employee_count"}, "properties": fields{
		"state": fields{"const": "AVAILABLE"}, "as_of": fields{"type": "string", "format": "date-time"}, "authorized_employee_count": fields{"type": "integer", "minimum": 0},
	}}
	page := fields{"type": "object", "additionalProperties": false, "required": []string{"items", "next_cursor"}, "properties": fields{
		"items": fields{"type": "array", "items": employee}, "next_cursor": fields{"type": []string{"string", "null"}}, "authorization_snapshot": auth,
	}}
	responses["200"] = fields{"description": "Current employee directory page, with an authorization snapshot when requested.", "content": fields{"application/json": fields{"schema": page}}}
}

func unknownOperationsSchema() fields {
	return fields{"type": "object", "additionalProperties": false, "required": []string{"state", "as_of", "count", "time_basis"}, "properties": fields{
		"state": fields{"enum": []string{"AVAILABLE", "NOT_CONNECTED", "UNATTRIBUTABLE"}}, "count": fields{"type": []string{"integer", "null"}, "minimum": 0}, "time_basis": fields{"const": "CURRENT"}, "as_of": fields{"type": "string", "format": "date-time"},
	}, "if": fields{"properties": fields{"state": fields{"const": "AVAILABLE"}}}, "then": fields{"properties": fields{"count": fields{"type": "integer"}}}, "else": fields{"properties": fields{"count": fields{"type": "null"}}}}
}
