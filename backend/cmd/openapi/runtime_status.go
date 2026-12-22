package main

import (
	"slices"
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

func runtimeObservationSchema(group string) fields {
	source, scope := "CORE_HTTP_OBSERVATIONS", "CORE_API"
	if group == "database_query_metrics" {
		source, scope = "CORE_GORM_OBSERVATIONS", "CORE_GORM"
	}
	stamp := fields{"type": []string{"string", "null"}, "format": "date-time", "pattern": "Z$"}
	obs := fields{"type": "object", "additionalProperties": false, "properties": fields{
		"source": fields{"const": source}, "scope": fields{"const": scope}, "coverage": fields{"const": "PARTIAL"},
		"percentile_method": fields{"const": "BUCKET_UPPER_BOUND"}, "histogram_version": fields{"const": 1},
		"first_observed_at": stamp, "last_observed_at": stamp,
	}}
	requireRuntimeStatusFields(obs)
	return obs
}

func runtimeObservationContract(section fields, group string) {
	props := section["properties"].(fields)
	required := section["required"].([]string)
	section["required"] = slices.DeleteFunc(required, func(name string) bool { return name == "observation" })
	props["observation"] = runtimeObservationSchema(group)
	props["state"] = fields{"enum": []string{"NOT_CONNECTED", "NO_DATA", "AVAILABLE", "UNAVAILABLE", "PARTIAL"}}
	timestamps := func(kind string) fields {
		return fields{"properties": fields{"first_observed_at": fields{"type": kind}, "last_observed_at": fields{"type": kind}}}
	}
	observed := fields{"state": fields{"const": "PARTIAL"}, "observation": timestamps("string")}
	empty := fields{"state": fields{"const": "NOT_CONNECTED"}, "observation": timestamps("null")}
	unavailable := fields{"state": fields{"const": "UNAVAILABLE"}, "observation": fields{"oneOf": []fields{timestamps("null"), timestamps("string")}}}
	for name := range props {
		if name == "state" || name == "observation" {
			continue
		}
		empty[name] = fields{"type": "null"}
		unavailable[name] = fields{"type": "null"}
		if strings.HasSuffix(name, "_ratio") {
			observed[name] = fields{"type": "number"}
		}
		if name == "request_count" {
			observed[name] = fields{"type": "integer", "minimum": 1}
		}
	}
	section["oneOf"] = []fields{
		{"not": fields{"required": []string{"observation"}}, "properties": fields{"state": fields{"enum": []string{"NOT_CONNECTED", "NO_DATA", "AVAILABLE", "UNAVAILABLE"}}}},
		{"required": []string{"observation"}, "properties": observed},
		{"required": []string{"observation"}, "properties": empty},
		{"required": []string{"observation"}, "properties": unavailable},
	}
}

func runtimeStatusOperation(op, responses map[string]any, params []any) {
	op["description"] = "Read the responding Core instance, a successful database connection probe, and the database connection pool. Native HTTP and Core GORM observations cover recorded samples only. Percentiles are estimated histogram bucket upper bounds; an overflowing percentile is null. Native unobserved windows have null metrics. Historical observations without a connected source contain null metrics."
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
		delete(fields, "observation") // Legacy responses omit the native observation metadata.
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
		runtimeObservationContract(top[group].(map[string]any), group)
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
