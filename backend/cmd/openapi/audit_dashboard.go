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
		map[string]any{"name": "X-Ops-Audit-Metrics", "in": "header", "description": "Opt in to management and permission change totals", "schema": map[string]any{"type": "string", "enum": []string{"management"}}},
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
		"totals": object(totals, "audit_event_count", "audited_employee_count", "failed_audit_event_count"),
		"hourly": map[string]any{"type": "array", "minItems": 24, "maxItems": 24, "items": object(hour, "start_at", "is_partial", "audit_event_count", "audited_employee_count", "failed_audit_event_count")},
	}, "date", "timezone", "window_start", "window_end", "as_of", "coverage", "totals", "hourly")
	responses := op["responses"].(map[string]any)
	delete(responses, "409")
	responses["200"] = map[string]any{"description": "Read-only, snapshot-consistent Core audit counts for current superadmins", "content": map[string]any{"application/json": map[string]any{"schema": response}}}
}
