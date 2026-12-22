package main

import "maps"

type fields = map[string]any

func dateBasisParameter(values ...string) fields {
	return fields{"name": "date_basis", "in": "query", "required": false, "schema": fields{"type": "string", "enum": values}, "description": "Explicit basis selects the Core review task projection. Omit to retain the legacy query semantics."}
}

func reviewCoverageSchema(basis string) fields {
	scope := fields{"type": "object", "additionalProperties": false, "required": []string{"brand_id", "module_id", "application_id"}, "properties": fields{
		"brand_id": fields{"type": "string", "minLength": 1}, "application_id": fields{"type": "string", "minLength": 1},
		"module_id": fields{"enum": []string{"P1", "P2", "P3", "P4"}},
	}}
	var variants []fields
	for _, state := range []string{"FULL", "PARTIAL", "NOT_CONNECTED"} {
		bound := fields{"minItems": 1}
		if basis == "business_activity" && state == "FULL" {
			bound = fields{"minItems": 0}
		}
		if state == "NOT_CONNECTED" {
			bound = fields{"maxItems": 0}
		}
		variants = append(variants, fields{"properties": fields{"state": fields{"const": state}, "missing_scope": fields{"const": state != "FULL"}, "covered_scopes": bound}})
	}
	return fields{"type": "object", "additionalProperties": false, "required": []string{"state", "date_basis", "covered_scopes", "missing_scope"}, "properties": fields{
		"state": fields{"enum": []string{"FULL", "PARTIAL", "NOT_CONNECTED"}}, "date_basis": fields{"const": basis},
		"covered_scopes": fields{"type": "array", "uniqueItems": true, "items": scope}, "missing_scope": fields{"type": "boolean"},
	}, "oneOf": variants}
}

// Extend a closed legacy response for the explicit date-basis request without changing its wire contract.
func extendObject(original fields, additions fields, required ...string) fields {
	obj := maps.Clone(original)
	props := maps.Clone(original["properties"].(fields))
	maps.Copy(props, additions)
	obj["properties"] = props
	obj["required"] = append(append([]string{}, original["required"].([]string)...), required...)
	obj["additionalProperties"] = false
	return obj
}

func nativeReviewCounts(original, coverage fields, brand bool) fields {
	counts := []string{"total", "completed", "pending", "failed", "unknown", "confirmed_terminal_count"}
	extra := fields{"state": fields{"enum": []string{"AVAILABLE", "PARTIAL", "NOT_CONNECTED"}}, "coverage": coverage}
	required := []string{"coverage"}
	if brand {
		extra["pending"] = original["properties"].(fields)["total"]
		required = append(required, "pending")
	}
	obj := extendObject(original, extra, required...)
	// Coverage determines whether the numbers are known, including a measured zero.
	var variants []fields
	for _, pair := range [][2]string{{"FULL", "AVAILABLE"}, {"PARTIAL", "PARTIAL"}, {"NOT_CONNECTED", "NOT_CONNECTED"}} {
		props := fields{"coverage": fields{"properties": fields{"state": fields{"const": pair[0]}}}, "state": fields{"const": pair[1]}}
		kind := "integer"
		if pair[0] == "NOT_CONNECTED" {
			kind = "null"
		}
		for _, k := range counts {
			props[k] = fields{"type": kind}
		}
		variants = append(variants, fields{"properties": props})
	}
	obj["oneOf"] = variants
	return obj
}

func managementReadSchema(op, legacy fields, kind string) fields {
	basis := "task_created"
	if kind == "business-outcome-trend" {
		basis = "business_completed"
	}
	op["parameters"] = append(op["parameters"].([]any), dateBasisParameter(basis))
	op["description"] = op["description"].(string) + " Omitting date_basis retains the legacy contract. The explicit basis returns CORE_REVIEW_TASK_PROJECTION. PARTIAL covers only the listed enrolled business scopes."
	legacy["additionalProperties"] = false
	coverage := reviewCoverageSchema(basis)
	extra := fields{"date_basis": fields{"const": basis}, "source": fields{"const": "CORE_REVIEW_TASK_PROJECTION"}}
	required := []string{"date_basis", "source"}
	if kind != "brand-business-outcomes" {
		extra["coverage"] = coverage
		required = append(required, "coverage")
	}
	props := legacy["properties"].(fields)
	stringField := fields{"type": "string"}
	switch kind {
	case "business-outcomes", "brand-business-outcomes":
		arrayKey := "items"
		brand := kind == "brand-business-outcomes"
		if !brand {
			arrayKey = "domains"
			extra["totals"] = nativeReviewCounts(props["totals"].(fields), coverage, false)
			extra["module_id"] = fields{"const": ""}
			required = append(required, "module_id")
		}
		array := maps.Clone(props[arrayKey].(fields))
		array["items"] = nativeReviewCounts(array["items"].(fields), coverage, brand)
		extra[arrayKey] = array
	case "business-outcome-trend":
		array := maps.Clone(props["items"].(fields))
		array["items"] = extendObject(array["items"].(fields), fields{"state": fields{"enum": []string{"AVAILABLE", "NOT_CONNECTED"}}})
		extra["items"] = array
	case "business-exceptions":
		extra["state"] = fields{"enum": []string{"AVAILABLE", "NOT_CONNECTED"}}
		op["description"] = op["description"].(string) + " A native P4 FAILED exception denotes a complete review report with differences."
	case "execution-timing":
		// The legacy timing response already requires source.
		required = []string{"date_basis", "coverage"}
		op["parameters"] = append(op["parameters"].([]any), fields{"name": "application_id", "in": "query", "schema": fields{"type": "string", "minLength": 1}, "description": "Accepted only with date_basis=task_created."})
		extra["from"] = fields{"anyOf": []fields{{"type": "string", "format": "date"}, {"const": ""}}}
		extra["to"] = fields{"type": "string", "format": "date"}
		for _, key := range []string{"brand_id", "module_id", "application_id"} {
			extra[key] = stringField
		}
		required = append(required, "from", "to", "brand_id", "application_id", "module_id")
		op["description"] = op["description"].(string) + " Native execution samples measure collection duration, grouped by task creation date."
	}
	return fields{"oneOf": []fields{legacy, extendObject(legacy, extra, required...)}}
}
