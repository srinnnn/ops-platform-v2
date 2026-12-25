package core

import (
	"bytes"
	"encoding/json"
	"errors"
	"regexp"
	"strings"
	"time"
	"unicode/utf16"

	"gorm.io/gorm"
)

const reviewInputLimit = 16 * 1024
const reviewInputRuleVersion = "paired-review-rules-v1"

var reviewInputActivity = regexp.MustCompile(`^P[0-9]{1,79}$`)
var reviewInputProtocol = regexp.MustCompile(`^[0-9]{1,8}\.[0-9]{1,8}\.[0-9]{1,8}$`)

func reviewInputUnavailable(state string) map[string]any {
	return map[string]any{"source_state": state}
}

func reviewInputKeys(value map[string]any, required []string, optional ...string) bool {
	for _, key := range required {
		if _, ok := value[key]; !ok {
			return false
		}
	}
	for key := range value {
		if !contains(required, key) && !contains(optional, key) {
			return false
		}
	}
	return true
}

func reviewInputText(value any, maximum int) bool {
	text, ok := value.(string)
	if !ok || text == "" || len(utf16.Encode([]rune(text))) > maximum {
		return false
	}
	for _, character := range text {
		if character < 32 || character == 127 {
			return false
		}
	}
	return true
}

func reviewInputStrings(value any, minimum, maximum, width int) ([]string, bool) {
	items, ok := value.([]any)
	if !ok || items == nil || len(items) < minimum || len(items) > maximum {
		return nil, false
	}
	seen := map[string]bool{}
	out := make([]string, 0, len(items))
	for _, item := range items {
		if !reviewInputText(item, width) || seen[item.(string)] {
			return nil, false
		}
		seen[item.(string)] = true
		out = append(out, item.(string))
	}
	return out, true
}

func validReviewInputParameters(value any) bool {
	parameters, ok := value.(map[string]any)
	if !ok || !reviewInputKeys(parameters, []string{"activity_id", "sheets", "filters", "product_source"}, "baseline_sheet") {
		return false
	}
	activity, ok := parameters["activity_id"].(string)
	if !ok || !reviewInputActivity.MatchString(activity) || !contains([]string{"DATA_QUERY", "PAGE"}, mapString(parameters, "product_source")) {
		return false
	}
	sheets, ok := reviewInputStrings(parameters["sheets"], 1, 255, 31)
	if !ok {
		return false
	}
	if baseline := parameters["baseline_sheet"]; baseline != nil {
		if !reviewInputText(baseline, 31) || contains(sheets, baseline.(string)) {
			return false
		}
		sheets = append(sheets, baseline.(string))
	}
	filters, ok := parameters["filters"].([]any)
	if !ok {
		return false
	}
	seenSheets := map[string]bool{}
	for _, value := range filters {
		filter, ok := value.(map[string]any)
		if !ok || !reviewInputKeys(filter, []string{"sheet_name", "price_flags", "columns"}) ||
			!reviewInputText(filter["sheet_name"], 31) || !contains(sheets, mapString(filter, "sheet_name")) || seenSheets[mapString(filter, "sheet_name")] {
			return false
		}
		seenSheets[mapString(filter, "sheet_name")] = true
		if _, ok := reviewInputStrings(filter["price_flags"], 0, 100, 2048); !ok {
			return false
		}
		columns, ok := filter["columns"].([]any)
		if !ok || len(columns) > 30 {
			return false
		}
		seenColumns := map[int64]bool{}
		for _, value := range columns {
			column, ok := value.(map[string]any)
			if !ok || !reviewInputKeys(column, []string{"column_index", "values"}) {
				return false
			}
			number, ok := column["column_index"].(json.Number)
			if !ok {
				return false
			}
			index, err := number.Int64()
			if err != nil || index < 0 || index > 9007199254740991 || seenColumns[index] {
				return false
			}
			seenColumns[index] = true
			values, ok := reviewInputStrings(column["values"], 1, 20000, 2048)
			if !ok {
				return false
			}
			for _, value := range values {
				if !strings.HasPrefix(value, "s:") && !strings.HasPrefix(value, "n:") && !strings.HasPrefix(value, "d:") && !strings.HasPrefix(value, "b:") && !strings.HasPrefix(value, "null:") {
					return false
				}
			}
		}
	}
	return true
}

// Call only after the existing workspace scope/owner/binding authorization.
// A budget violation returns no partial plan; the original ZIP remains intact.
func publicReviewInput(value any, present bool, scope workspaceScope, standard, contract any) map[string]any {
	if !present {
		return reviewInputUnavailable("NOT_CONNECTED")
	}
	invalid := reviewInputUnavailable("UNAVAILABLE")
	if scope.module != "P4" || scope.app != reviewProfiles["primary"].ApplicationID || (scope.brand != reviewProfiles["primary"].BrandID && scope.brand != reviewProfiles["partner"].BrandID) || contract != releasedReviewContract {
		return invalid
	}
	stored, ok := value.(map[string]any)
	if !ok {
		return invalid
	}
	if len(stored) == 1 && (stored["source_state"] == "NOT_CONNECTED" || stored["source_state"] == "UNAVAILABLE") {
		return reviewInputUnavailable(stored["source_state"].(string))
	}
	if !reviewInputKeys(stored, []string{"source_state", "schema_version", "rule_version", "standard_sha256", "parameters"}) ||
		stored["source_state"] != "AVAILABLE" || stored["schema_version"] != json.Number("1") || stored["rule_version"] != reviewInputRuleVersion {
		return invalid
	}
	digest, ok := standard.(string)
	if !ok || !validSHA256(digest) || stored["standard_sha256"] != digest {
		return invalid
	}
	var encoded bytes.Buffer
	encoder := json.NewEncoder(&encoded)
	encoder.SetEscapeHTML(false)
	if encoder.Encode(stored) != nil || encoded.Len()-1 > reviewInputLimit || !validReviewInputParameters(stored["parameters"]) {
		return invalid
	}
	// Decode a fresh, bounded copy rather than returning storage-owned nesting.
	var out map[string]any
	decoder := json.NewDecoder(&encoded)
	decoder.UseNumber()
	if decoder.Decode(&out) != nil {
		return invalid
	}
	return out
}

// This is a current Core resource registration, not an installed GUI version,
// package attestation or historical browser/runtime version.
func reviewExecutionSource(db *gorm.DB, binding serviceTaskBinding, row serviceTaskWorkspace, scope workspaceScope) (map[string]any, error) {
	missing, invalid := reviewInputUnavailable("NOT_CONNECTED"), reviewInputUnavailable("UNAVAILABLE")
	if scope.module != "P4" || scope.app != reviewProfiles["primary"].ApplicationID || (scope.brand != reviewProfiles["primary"].BrandID && scope.brand != reviewProfiles["partner"].BrandID) {
		return invalid, nil
	}
	if binding.ExecutionID == "" {
		return missing, nil
	}
	if binding.Revoked || binding.ServiceID != scope.service || binding.ModuleID != scope.module || binding.BrandID != scope.brand || binding.ApplicationID != scope.app || binding.TaskID != row.TaskID || binding.EmployeeID != row.EmployeeID {
		return invalid, nil
	}
	var execution Execution
	if err := db.Take(&execution, "id = ?", binding.ExecutionID).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return invalid, nil
		}
		return nil, err
	}
	if !binding.matchesExecution(execution) || execution.Kind != "EMPLOYEE_AGENT" {
		return invalid, nil
	}
	if execution.ResourceID == "" {
		return missing, nil
	}
	if !validID(execution.ResourceID) {
		return invalid, nil
	}
	var resource Resource
	if err := db.Take(&resource, "id = ?", execution.ResourceID).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return invalid, nil
		}
		return nil, err
	}
	if resource.EmployeeID != row.EmployeeID || resource.OwnerSubject != row.EmployeeID || resource.Kind != "EMPLOYEE_AGENT" || resource.Generation < 1 || !reviewInputProtocol.MatchString(resource.RuntimeVersion) {
		return invalid, nil
	}
	out := map[string]any{"source_state": "AVAILABLE", "resource_id": resource.ID, "resource_kind": resource.Kind,
		"worker_protocol_version": resource.RuntimeVersion, "version_source": "CURRENT_CORE_RESOURCE"}
	if resource.LastHeartbeat != nil {
		out["observed_at"] = resource.LastHeartbeat.UTC().Format(time.RFC3339Nano)
	}
	return out, nil
}
