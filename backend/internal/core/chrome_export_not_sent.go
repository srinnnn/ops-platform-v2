package core

import (
	"encoding/json"
	"strings"
	"time"
)

func (t exportChromeTask) notSent() bool {
	return t.Started && t.NoExport != "" || t.NotSentIntent != "" || t.NotSentProof != ""
}

// The P4 task proof covers the original frozen intent, inventory, timestamps
// and binding. Time alone is never a cancellation or proof of non-submission.
func (t exportChromeTask) validNotSent(payload workspaceJSON, at time.Time) bool {
	if !t.ExportConfirmed || !t.Started || t.State != "FAILED" || t.Failure != "EXPORT_UNAVAILABLE" ||
		!validSHA256(t.Inventory) || !validSHA256(t.Intent) || t.NotSentIntent != t.Intent ||
		!validSHA256(t.NoExport) || t.Stop != t.NoExport || t.NotSentProof != t.NoExport || t.Binding == nil {
		return false
	}
	parseUTC := func(value string) (time.Time, bool) {
		d, err := time.Parse(time.RFC3339Nano, value)
		return d, err == nil && !d.IsZero() && (strings.HasSuffix(value, "Z") || strings.HasSuffix(value, "+00:00"))
	}
	submitted, ok1 := parseUTC(t.SubmittedAfter)
	registered, ok2 := parseUTC(t.RegisteredAt)
	issued, ok3 := parseUTC(t.IssuedAt)
	cutoff := at.Add(-120 * time.Second)
	return ok1 && ok2 && ok3 && !registered.Before(issued) && !submitted.Before(issued.Add(-5*time.Second)) &&
		!submitted.After(registered.Add(30*time.Second)) && submitted.Before(cutoff) && registered.Before(cutoff) && exportUncollected(payload)
}

// The private workspace omits these keys until the corresponding step has
// begun. Even a partial or rejected upload makes this shortcut unsafe.
func exportUncollected(payload workspaceJSON) bool {
	fields := exportWithoutOutput(payload)
	return fields != nil && fields["_chrome_export_upload_started"] == nil && fields["_chrome_export_processing"] == nil
}

func exportWithoutOutput(payload workspaceJSON) map[string]json.RawMessage {
	var raw struct {
		Task    map[string]json.RawMessage `json:"task"`
		Archive map[string]json.RawMessage `json:"archive"`
	}
	if json.Unmarshal([]byte(payload), &raw) != nil || raw.Task == nil || raw.Archive == nil || raw.Archive["output"] != nil {
		return nil
	}
	for _, key := range []string{"export_capture_binding", "capture_sha256", "result", "review_result", "result_receipt", "collection", "review_started", "timing", "executionFinishedAt", "deliveryFinishedAt"} {
		if _, ok := raw.Task[key]; ok {
			return nil
		}
	}
	if value := raw.Task["review_outcome"]; value != nil && string(value) != "null" {
		return nil
	}
	return raw.Task
}

func exportFailureSummary(s reviewCollectionPublic) bool {
	c, r, a := s.Collection, s.ReviewResult, s.FileArchive
	return s.State == "FAILED" && s.ExportConfirmed && s.CaptureSHA256 == "" && s.ExecutionFinishedAt == nil && s.DeliveryFinishedAt == nil &&
		(c == nil || c.State == "NOT_COLLECTED" && c.Complete == nil && c.RecordCount == nil && c.FileCount == nil) &&
		r != nil && !r.Complete && r.Outcome == "UNKNOWN" && r.ResultSHA256 == "" && r.CaptureSHA256 == "" &&
		a != nil && a.State == "PENDING" && a.Output.State == "NOT_STAGED" && len(a.Output.Files) == 0
}
