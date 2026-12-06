package main

import (
	"sort"
	"strings"
)

func requireRuntimeStatusFields(value map[string]any) {
	if props, ok := value["properties"].(map[string]any); ok {
		fields := make([]string, 0, len(props))
		for name, field := range props {
			fields = append(fields, name)
			requireRuntimeStatusFields(field.(map[string]any))
		}
		sort.Strings(fields)
		value["required"] = fields
	}
	if items, ok := value["items"].(map[string]any); ok {
		requireRuntimeStatusFields(items)
	}
}

func runtimeStatusOperation(op, responses map[string]any, params []any) {
	op["description"] = "Read the responding Core instance, a successful database connection probe, and the database connection pool. Historical observations without a connected source contain null metrics."
	date := map[string]any{"type": "string", "format": "date"}
	for _, name := range []string{"from", "to"} {
		params = append(params, map[string]any{"name": name, "in": "query", "required": true, "schema": date,
			"description": "Inclusive Asia/Shanghai date; the requested range may span up to 90 days."})
	}
	op["parameters"] = params
	result := schema(types["runtimeStatus"], 0)
	requireRuntimeStatusFields(result)
	top := result["properties"].(map[string]any)
	top["from"], top["to"] = date, date
	top["event_ingest_lag_ms"] = map[string]any{"type": []string{"number", "null"}, "minimum": 0, "description": "Window P95 milliseconds from event occurrence to first durable log ingestion; null when not observed."}
	instance := top["instance"].(map[string]any)["properties"].(map[string]any)
	instance["source_version"] = map[string]any{"type": []string{"string", "null"}, "pattern": "^[0-9a-f]{40}$"}
	instance["functions_gate"] = map[string]any{"enum": []string{"BLOCKED", "NOT_REPORTED"}}
	for _, group := range []string{"api_metrics", "database_query_metrics"} {
		fields := top[group].(map[string]any)["properties"].(map[string]any)
		fields["state"] = map[string]any{"enum": []string{"NOT_CONNECTED", "NO_DATA", "AVAILABLE", "UNAVAILABLE"}}
		for name, property := range fields {
			if name == "request_count" {
				fields[name] = map[string]any{"type": []string{"integer", "null"}, "minimum": 0, "maximum": 1<<53 - 1}
				continue
			}
			if name == "state" {
				continue
			}
			number := map[string]any{"type": "number", "minimum": 0}
			if strings.HasSuffix(name, "_ratio") {
				number["maximum"] = 1
			}
			property.(map[string]any)["anyOf"] = []any{number, map[string]any{"type": "null"}}
		}
	}
	top["alerts"].(map[string]any)["properties"].(map[string]any)["state"] = map[string]any{"enum": []string{"NOT_CONNECTED", "NO_DATA", "AVAILABLE", "UNAVAILABLE"}, "description": "Exact Shanghai-date window. NO_DATA is an explicitly covered empty window. Missing coverage is NOT_CONNECTED; a failed or invalid source is UNAVAILABLE."}
	infrastructure := top["infrastructure"].(map[string]any)["properties"].(map[string]any)
	for name := range infrastructure {
		infrastructure[name] = map[string]any{"enum": []string{"NOT_CONNECTED", "NO_DATA", "AVAILABLE", "UNAVAILABLE", "HEALTHY", "DEGRADED", "DOWN"}}
	}
	responses["200"] = map[string]any{
		"description": "Current instance snapshot with historical metric and alert data-source connection states",
		"headers":     map[string]any{"Cache-Control": map[string]any{"schema": map[string]any{"const": "no-store"}}},
		"content":     map[string]any{"application/json": map[string]any{"schema": result}},
	}
	delete(responses, "409")
}
