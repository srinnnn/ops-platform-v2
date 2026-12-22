package main

func auditDashboardOperation(op map[string]any, path string) {
	const summaryPath = "/api/core/v1/statistics/audit-summary"
	if path != summaryPath && path != "/api/core/v1/audit-events" {
		return
	}
	param := func(name, description string, schema map[string]any) any {
		return map[string]any{"name": name, "in": "query", "description": description, "schema": schema}
	}
	text := func() map[string]any { return map[string]any{"type": "string"} }
	params := []any{
		param("brand_id", "Exact brand filter", text()),
		param("actor_id", "Exact actor filter", text()),
		param("application_id", "Exact application filter", text()),
	}
	if path != summaryPath {
		params = append(params,
			param("sort", "Opt in to chronological keyset pagination", map[string]any{"type": "string", "enum": []string{"occurred_at_desc"}}),
			param("occurred_from", "Inclusive UTC-convertible timestamp; required in chronological mode", map[string]any{"type": "string", "format": "date-time"}),
			param("occurred_to", "Exclusive timestamp; required in chronological mode", map[string]any{"type": "string", "format": "date-time"}),
			param("status", "Result filter in chronological mode", map[string]any{"type": "string", "enum": []string{"success", "failed", "cancelled", "partial"}}),
			param("limit", "Default 20 in legacy mode and 50 in chronological mode", map[string]any{"type": "integer", "minimum": 1, "maximum": 100}),
			param("cursor", "Opaque cursor for the selected query mode", text()),
		)
		op["parameters"] = params
		return
	}
	op["parameters"] = append(params,
		param("date", "Shanghai calendar date; defaults to the date of as_of", map[string]any{"type": "string", "format": "date"}),
		map[string]any{"name": "X-Ops-Audit-Metrics", "in": "header", "description": "Include management and permission change totals for the selected date, plus current UNKNOWN operation receipts in unknown_operations. Actor filtering is supported for receipts; brand/application filters cannot attribute current receipts. Include separately observed Core API 401/403 responses for the Shanghai date. Denials cannot be attributed to any actor, brand or application filter.", "schema": map[string]any{"type": "string", "enum": []string{"management"}}},
	)
	number := map[string]any{"type": "integer", "minimum": 0}
	nullableNumber := map[string]any{"type": []string{"integer", "null"}, "minimum": 0}
	timestamp := map[string]any{"type": "string", "format": "date-time"}
	counts := func(event, failed map[string]any) map[string]any {
		return map[string]any{
			"audit_event_count": event, "audited_employee_count": nullableNumber, "failed_audit_event_count": failed,
		}
	}
	hour := counts(nullableNumber, nullableNumber)
	hour["start_at"], hour["is_partial"] = timestamp, map[string]any{"type": "boolean"}
	object := func(fields map[string]any, required ...string) map[string]any {
		return map[string]any{"type": "object", "properties": fields, "required": required, "additionalProperties": false}
	}
	totals := counts(number, number)
	totals["management_event_count"] = map[string]any{"type": "integer", "minimum": 0, "description": "Recorded management events; present only when opted in"}
	totals["permission_change_event_count"] = map[string]any{"type": "integer", "minimum": 0, "description": "Recorded successful permission changes; present only when opted in"}
	response := object(map[string]any{
		"date": map[string]any{"type": "string", "format": "date"}, "timezone": map[string]any{"const": "Asia/Shanghai"},
		"window_start": timestamp, "window_end": timestamp, "as_of": timestamp,
		"coverage": object(map[string]any{
			"source": map[string]any{"const": "CORE_STORED_AUDIT"}, "employee_scope": map[string]any{"enum": []string{"VERIFIED_BUSINESS_ACTORS", "UNVERIFIED"}},
			"complete": map[string]any{"const": false},
		}, "source", "employee_scope", "complete"),
		"unknown_operations": unknownOperationsSchema(),
		"access_denials":     accessDenialsSchema(),
		"totals":             object(totals, "audit_event_count", "audited_employee_count", "failed_audit_event_count"),
		"hourly":             map[string]any{"type": "array", "minItems": 24, "maxItems": 24, "items": object(hour, "start_at", "is_partial", "audit_event_count", "audited_employee_count", "failed_audit_event_count")},
	}, "date", "timezone", "window_start", "window_end", "as_of", "coverage", "totals", "hourly")
	responses := op["responses"].(map[string]any)
	delete(responses, "409")
	responses["200"] = map[string]any{"description": "Read-only, snapshot-consistent Core audit counts for current superadmins", "content": map[string]any{"application/json": map[string]any{"schema": response}}}
}

func accessDenialsSchema() fields {
	nullCount := fields{"type": "null"}
	stamps := func(kind string) fields {
		return fields{"properties": fields{"first_observed_at": fields{"type": kind}, "last_observed_at": fields{"type": kind}}}
	}
	return fields{"type": "object", "additionalProperties": false, "required": []string{"source", "state", "date", "count"},
		"description": "Recorded Core API HTTP 401/403 responses. A partial zero requires actual HTTP samples. Missing coverage or filtered requests have no count.",
		"properties": fields{
			"source": fields{"const": "CORE_HTTP_OBSERVATIONS"}, "date": fields{"type": "string", "format": "date"},
			"state": fields{"enum": []string{"PARTIAL", "NOT_CONNECTED", "UNATTRIBUTABLE", "UNAVAILABLE"}},
			"count": fields{"type": []string{"integer", "null"}, "minimum": 0}, "observation": runtimeObservationSchema("api_metrics"),
		},
		"oneOf": []fields{
			{"required": []string{"observation"}, "properties": fields{"state": fields{"const": "PARTIAL"}, "count": fields{"type": "integer"}, "observation": stamps("string")}},
			{"properties": fields{"state": fields{"enum": []string{"NOT_CONNECTED", "UNAVAILABLE"}}, "count": nullCount, "observation": stamps("null")}},
			{"not": fields{"required": []string{"observation"}}, "properties": fields{"state": fields{"const": "UNATTRIBUTABLE"}, "count": nullCount}},
		},
	}
}
