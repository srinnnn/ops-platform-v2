package core

import (
	"encoding/json"
	"time"
)

// Collection facts are produced by P4, not inferred from execution or receipt
// status. Only this versioned, credential-free projection may reach Portal.
func publicReviewCollection(value any, present bool) map[string]any {
	unknown := func(source string) map[string]any {
		return map[string]any{"source_state": source, "state": "UNKNOWN"}
	}
	if !present {
		return unknown("NOT_CONNECTED")
	}
	stored, ok := value.(map[string]any)
	if !ok || stored["schema_version"] != json.Number("1") {
		return unknown("UNAVAILABLE")
	}
	out := map[string]any{"source_state": "AVAILABLE", "schema_version": 1}
	for key, allowed := range map[string][]string{
		"state":  {"NOT_STARTED", "RUNNING", "WAITING_LOGIN", "COMPLETED", "INCOMPLETE", "FAILED", "UNKNOWN"},
		"phase":  {"WORKBOOK", "PRODUCTS", "ACTIVITIES", "ARCHIVE"},
		"source": {"DATA_QUERY", "PAGE"},
	} {
		text, ok := stored[key].(string)
		if !ok || !contains(allowed, text) {
			return unknown("UNAVAILABLE")
		}
		out[key] = text
	}
	for _, key := range []string{"updated_at", "started_at", "finished_at"} {
		item, exists := stored[key]
		if !exists {
			return unknown("UNAVAILABLE")
		}
		if item == nil && key != "updated_at" {
			out[key] = nil
			continue
		}
		text, ok := item.(string)
		if _, err := time.Parse(time.RFC3339Nano, text); !ok || err != nil {
			return unknown("UNAVAILABLE")
		}
		out[key] = text
	}
	errorCode, exists := stored["error_code"]
	if !exists {
		return unknown("UNAVAILABLE")
	}
	if errorCode != nil {
		text, ok := errorCode.(string)
		if !ok || !contains([]string{"INVALID_INPUT", "INCOMPLETE_SOURCE", "WAITING_FOR_OPERATOR", "BROWSER_READ_FAILED", "INTERNAL_ERROR", "EVIDENCE_WRITE_FAILED", "RECORD_WRITE_FAILED", "LOG_WRITE_FAILED"}, text) {
			return unknown("UNAVAILABLE")
		}
	}
	out["error_code"] = errorCode
	for phase, counts := range map[string][]string{
		"products":   {"records", "total", "pages"},
		"activities": {"records", "total", "details_read", "details_total"},
	} {
		item, ok := stored[phase].(map[string]any)
		if !ok {
			return unknown("UNAVAILABLE")
		}
		result := map[string]any{}
		for _, key := range counts {
			value, exists := item[key]
			if !exists {
				return unknown("UNAVAILABLE")
			}
			if value == nil {
				result[key] = nil
				continue
			}
			number, ok := value.(json.Number)
			if !ok {
				return unknown("UNAVAILABLE")
			}
			integer, err := number.Int64()
			if err != nil || integer < 0 || integer > 9007199254740991 {
				return unknown("UNAVAILABLE")
			}
			result[key] = integer
		}
		complete, exists := item["complete"]
		if _, valid := complete.(bool); !exists || complete != nil && !valid {
			return unknown("UNAVAILABLE")
		}
		result["complete"] = complete
		if phase == "activities" {
			if value, exists := item["details_failed"]; exists {
				result["details_failed"] = nil
				if value != nil {
					number, ok := value.(json.Number)
					if !ok {
						return unknown("UNAVAILABLE")
					}
					failed, err := number.Int64()
					if err != nil || failed < 0 || failed > 9007199254740991 || complete == true && failed > 0 {
						return unknown("UNAVAILABLE")
					}
					if total, ok := result["details_total"].(int64); ok {
						if failed > total {
							return unknown("UNAVAILABLE")
						}
						if read, ok := result["details_read"].(int64); ok && read > total-failed {
							return unknown("UNAVAILABLE")
						}
					}
					result["details_failed"] = failed
				}
			}
		}
		out[phase] = result
	}
	return out
}
