package core

import (
	"encoding/json"
	"regexp"
	"time"
	"unicode/utf8"
)

// Only P4's bounded business result is exposed. Execution and archive states
// remain separate; missing or contradictory results can never project PASS.
func publicReviewResult(value any, present bool, outcome any) map[string]any {
	unknown := func(source string) map[string]any {
		return map[string]any{"source_state": source, "outcome": "UNKNOWN"}
	}
	if !present {
		return unknown("NOT_CONNECTED")
	}
	raw, ok := value.(map[string]any)
	if !ok || raw["schema_version"] != json.Number("1") || !validID(resultText(raw, "review_id")) {
		return unknown("UNAVAILABLE")
	}
	complete, ok := raw["complete"].(bool)
	if !ok {
		return unknown("UNAVAILABLE")
	}
	products, pok := resultProducts(raw["products"])
	labels, lok := resultLabels(raw["labels"])
	if !pok || !lok {
		return unknown("UNAVAILABLE")
	}
	expected := "UNKNOWN"
	if complete {
		if products["complete"] != true || labels["complete"] != true {
			return unknown("UNAVAILABLE")
		}
		expected = "PASS"
		if products["status"] == "MISMATCH" || labels["status"] == "CONFLICT" {
			expected = "FAIL"
		}
	}
	if raw["outcome"] != expected || outcome != expected {
		return unknown("UNAVAILABLE")
	}
	return map[string]any{"source_state": "AVAILABLE", "schema_version": 1, "review_id": raw["review_id"], "complete": complete, "outcome": expected, "products": products, "labels": labels}
}

func resultText(raw map[string]any, key string) string { v, _ := raw[key].(string); return v }
func resultString(value any, maximum int, empty bool) bool {
	text, ok := value.(string)
	return ok && utf8.ValidString(text) && (empty || text != "") && utf8.RuneCountInString(text) <= maximum
}
func resultCounts(raw, out map[string]any, keys ...string) bool {
	for _, key := range keys {
		value, present := raw[key]
		if !present {
			return false
		}
		if value == nil {
			out[key] = nil
			continue
		}
		number, ok := value.(json.Number)
		if !ok {
			return false
		}
		n, err := number.Int64()
		if err != nil || n < 0 || n > 9007199254740991 {
			return false
		}
		out[key] = n
	}
	return true
}
func resultList(raw any, maximum int) ([]any, bool) {
	rows, ok := raw.([]any)
	return rows, ok && len(rows) <= maximum
}
func resultTruncated(raw map[string]any, total any, shown int) bool {
	truncated, ok := raw["truncated"].(bool)
	if !ok {
		return false
	}
	if total == nil {
		return true
	}
	n := total.(int64)
	return n >= int64(shown) && truncated == (n > int64(shown))
}
func resultDifference(value any) (map[string]any, bool) {
	raw, ok := value.(map[string]any)
	if !ok {
		return nil, false
	}
	out := map[string]any{}
	if !resultCounts(raw, out, "total") {
		return nil, false
	}
	rows, ok := resultList(raw["items"], 10)
	if !ok || !resultTruncated(raw, out["total"], len(rows)) {
		return nil, false
	}
	items := []string{}
	for _, row := range rows {
		if !resultString(row, 128, false) {
			return nil, false
		}
		items = append(items, row.(string))
	}
	out["items"] = items
	out["truncated"] = raw["truncated"]
	return out, true
}
func resultDuplicates(value any) (map[string]any, bool) {
	raw, ok := value.(map[string]any)
	if !ok {
		return nil, false
	}
	out := map[string]any{}
	if !resultCounts(raw, out, "total") {
		return nil, false
	}
	rows, ok := resultList(raw["items"], 10)
	if !ok || !resultTruncated(raw, out["total"], len(rows)) {
		return nil, false
	}
	items := []map[string]any{}
	for _, row := range rows {
		item, ok := row.(map[string]any)
		if !ok || !resultString(item["code"], 128, false) {
			return nil, false
		}
		safe := map[string]any{"code": item["code"]}
		if !resultCounts(item, safe, "count") || safe["count"] == nil || safe["count"].(int64) < 2 {
			return nil, false
		}
		items = append(items, safe)
	}
	out["items"] = items
	out["truncated"] = raw["truncated"]
	return out, true
}
func resultSheet(value any) (map[string]any, bool) {
	raw, ok := value.(map[string]any)
	if !ok || !resultString(raw["sheet_name"], 128, false) || !contains([]string{"MATCH", "MISMATCH", "UNKNOWN"}, resultText(raw, "status")) {
		return nil, false
	}
	out := map[string]any{"sheet_name": raw["sheet_name"], "status": raw["status"]}
	keys := []string{"file_product_rows", "file_unique_count", "backend_record_count", "backend_unique_count", "matched_count", "file_duplicate_count", "backend_duplicate_count"}
	if !resultCounts(raw, out, keys...) {
		return nil, false
	}
	for _, key := range []string{"missing_in_activity", "extra_in_activity"} {
		item, valid := resultDifference(raw[key])
		if !valid {
			return nil, false
		}
		out[key] = item
	}
	for _, key := range []string{"file_duplicates", "backend_duplicates"} {
		item, valid := resultDuplicates(raw[key])
		if !valid {
			return nil, false
		}
		out[key] = item
	}
	stage, exists := raw["stage"]
	if !exists {
		return nil, false
	}
	out["stage"] = nil
	if stage != nil {
		item, ok := stage.(map[string]any)
		if !ok || !resultString(item["baseline_sheet"], 128, false) {
			return nil, false
		}
		safe := map[string]any{"baseline_sheet": item["baseline_sheet"]}
		if !resultCounts(item, safe, "baseline_product_rows", "baseline_unique_count", "added_count") {
			return nil, false
		}
		out["stage"] = safe
	}
	for _, binding := range [][3]string{{"file_duplicates", "file_duplicate_count", "file_unique_count"}, {"backend_duplicates", "backend_duplicate_count", "backend_unique_count"}} {
		item := out[binding[0]].(map[string]any)
		if item["total"] != nil && out[binding[2]] != nil && item["total"].(int64) > out[binding[2]].(int64) {
			return nil, false
		}
		observed := int64(0)
		for _, row := range item["items"].([]map[string]any) {
			observed += row["count"].(int64) - 1
		}
		if extra := out[binding[1]]; extra != nil && (observed > extra.(int64) || item["total"] != nil && item["truncated"] == false && observed != extra.(int64)) {
			return nil, false
		}
	}
	if stage := out["stage"]; stage != nil {
		item := stage.(map[string]any)
		if item["baseline_product_rows"] != nil && item["baseline_unique_count"] != nil && item["baseline_unique_count"].(int64) > item["baseline_product_rows"].(int64) {
			return nil, false
		}
		if item["baseline_unique_count"] != nil && item["added_count"] != nil && out["file_unique_count"] != nil && out["file_unique_count"].(int64) != item["baseline_unique_count"].(int64)+item["added_count"].(int64) {
			return nil, false
		}
	}
	values := []int64{}
	for _, key := range keys {
		if out[key] == nil {
			return out, true
		}
		values = append(values, out[key].(int64))
	}
	missing := out["missing_in_activity"].(map[string]any)["total"]
	extra := out["extra_in_activity"].(map[string]any)["total"]
	if missing == nil || extra == nil {
		return out, true
	}
	rows, unique, records, actual, matched, duplicates, actualDuplicates := values[0], values[1], values[2], values[3], values[4], values[5], values[6]
	status := "MATCH"
	if missing.(int64) > 0 || extra.(int64) > 0 {
		status = "MISMATCH"
	}
	if unique > rows || actual > records || matched > unique || matched > actual || duplicates != rows-unique || actualDuplicates != records-actual || missing != unique-matched || extra != actual-matched || out["status"] != status {
		return nil, false
	}
	return out, true
}
func resultProducts(value any) (map[string]any, bool) {
	raw, ok := value.(map[string]any)
	if !ok || !contains([]string{"MATCH", "MISMATCH", "UNKNOWN"}, resultText(raw, "status")) {
		return nil, false
	}
	complete, ok := raw["complete"].(bool)
	if !ok {
		return nil, false
	}
	out := map[string]any{"status": raw["status"], "complete": complete}
	if !resultCounts(raw, out, "sheets_total") {
		return nil, false
	}
	rows, ok := resultList(raw["sheets"], 10)
	if !ok || !resultTruncated(raw, out["sheets_total"], len(rows)) {
		return nil, false
	}
	hasMismatch := false
	sheets := []map[string]any{}
	for _, row := range rows {
		sheet, valid := resultSheet(row)
		if !valid {
			return nil, false
		}
		sheets = append(sheets, sheet)
		if sheet["status"] == "MISMATCH" {
			hasMismatch = true
		}
		if raw["status"] == "MATCH" && sheet["status"] != "MATCH" {
			return nil, false
		}
		if complete {
			if sheet["status"] == "UNKNOWN" {
				return nil, false
			}
			if sheet["file_product_rows"] == int64(0) || sheet["file_unique_count"] == int64(0) {
				return nil, false
			}
			for _, key := range []string{"file_product_rows", "file_unique_count", "backend_record_count", "backend_unique_count", "matched_count", "file_duplicate_count", "backend_duplicate_count"} {
				if sheet[key] == nil {
					return nil, false
				}
			}
			for _, key := range []string{"missing_in_activity", "extra_in_activity", "file_duplicates", "backend_duplicates"} {
				if sheet[key].(map[string]any)["total"] == nil {
					return nil, false
				}
			}
			if stage := sheet["stage"]; stage != nil {
				item := stage.(map[string]any)
				for _, key := range []string{"baseline_product_rows", "baseline_unique_count", "added_count"} {
					if item[key] == nil {
						return nil, false
					}
				}
			}
		}
	}
	if complete && (raw["status"] == "UNKNOWN" || len(sheets) == 0 || out["sheets_total"] == nil || out["sheets_total"].(int64) < 1) {
		return nil, false
	}
	if complete && raw["truncated"] == false && (raw["status"] == "MISMATCH") != hasMismatch {
		return nil, false
	}
	out["truncated"] = raw["truncated"]
	out["sheets"] = sheets
	return out, true
}

var resultActivityID = regexp.MustCompile(`^P[0-9]{1,79}$`)

func resultTimes(start, end any) bool {
	first, ok := start.(string)
	last, lok := end.(string)
	if !ok || !lok {
		return false
	}
	a, ae := time.Parse(time.RFC3339Nano, first)
	b, be := time.Parse(time.RFC3339Nano, last)
	return ae == nil && be == nil && !a.After(b)
}
func resultConflict(value any) (map[string]any, bool) {
	raw, ok := value.(map[string]any)
	if !ok || !resultString(raw["label"], 256, false) || !resultTimes(raw["overlap_start"], raw["overlap_end"]) {
		return nil, false
	}
	ids, ok := resultList(raw["activity_ids"], 2)
	activities, aok := resultList(raw["activities"], 2)
	if !ok || !aok || len(ids) != 2 || len(activities) != 2 || !resultString(ids[0], 80, false) || !resultString(ids[1], 80, false) || ids[0] == ids[1] {
		return nil, false
	}
	safe := []map[string]any{}
	for i, row := range activities {
		item, valid := row.(map[string]any)
		if !valid || !resultActivityID.MatchString(resultText(item, "activity_id")) || ids[i] != item["activity_id"] || !resultString(item["name"], 256, true) || !resultTimes(item["start"], item["end"]) {
			return nil, false
		}
		safe = append(safe, map[string]any{"activity_id": item["activity_id"], "name": item["name"], "start": item["start"], "end": item["end"]})
	}
	start, _ := time.Parse(time.RFC3339Nano, safe[0]["start"].(string))
	end, _ := time.Parse(time.RFC3339Nano, safe[0]["end"].(string))
	otherStart, _ := time.Parse(time.RFC3339Nano, safe[1]["start"].(string))
	otherEnd, _ := time.Parse(time.RFC3339Nano, safe[1]["end"].(string))
	if otherStart.After(start) {
		start = otherStart
	}
	if otherEnd.Before(end) {
		end = otherEnd
	}
	overlapStart, _ := time.Parse(time.RFC3339Nano, raw["overlap_start"].(string))
	overlapEnd, _ := time.Parse(time.RFC3339Nano, raw["overlap_end"].(string))
	if !overlapStart.Equal(start) || !overlapEnd.Equal(end) {
		return nil, false
	}
	return map[string]any{"activity_ids": ids, "label": raw["label"], "overlap_start": raw["overlap_start"], "overlap_end": raw["overlap_end"], "activities": safe}, true
}
func resultLabels(value any) (map[string]any, bool) {
	raw, ok := value.(map[string]any)
	if !ok || !contains([]string{"CLEAR", "CONFLICT", "UNKNOWN"}, resultText(raw, "status")) {
		return nil, false
	}
	complete, ok := raw["complete"].(bool)
	if !ok {
		return nil, false
	}
	out := map[string]any{"status": raw["status"], "complete": complete}
	if !resultCounts(raw, out, "conflicts_total", "observed_conflicts") || out["observed_conflicts"] == nil {
		return nil, false
	}
	rows, ok := resultList(raw["conflicts"], 10)
	if !ok || !resultTruncated(raw, out["observed_conflicts"], len(rows)) {
		return nil, false
	}
	if complete && (raw["status"] == "UNKNOWN" || out["conflicts_total"] != out["observed_conflicts"] || (raw["status"] == "CLEAR") != (out["conflicts_total"] == int64(0))) || !complete && out["conflicts_total"] != nil {
		return nil, false
	}
	conflicts := []map[string]any{}
	for _, row := range rows {
		item, valid := resultConflict(row)
		if !valid {
			return nil, false
		}
		conflicts = append(conflicts, item)
	}
	out["conflicts"] = conflicts
	out["truncated"] = raw["truncated"]
	return out, true
}
