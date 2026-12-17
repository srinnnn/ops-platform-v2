package core

import "encoding/json"

type bioreOriginal struct {
	FileID string `json:"file_id"`
	SHA256 string
	Name   string
	Size   int64
}
type bioreStandard struct {
	ID     string `json:"standard_id"`
	SHA256 string
}
type bioreFrozenInput struct {
	Task struct {
		Owner     string `json:"calculation_owner"`
		Source    bioreOriginal
		Standard  bioreStandard
		Manifest  string `json:"input_manifest_ref"`
		Confirmed string `json:"confirmed_at"`
	}
	Preview struct {
		Standard bioreStandard
		Manifest string `json:"input_manifest_ref"`
		Plan     struct {
			Shop string `json:"shop_name"`
		}
	}
}

// The original workbook and the confirmed, parsed plan have distinct digests.
// Reading an unconfirmed draft is required for preview, never for dispatch.
func bioreInput(raw workspaceJSON, t registeredPilotTask) (bioreOriginal, bool) {
	var doc bioreFrozenInput
	if json.Unmarshal([]byte(raw), &doc) != nil || doc.Task.Owner != "functions" {
		return bioreOriginal{}, false
	}
	src := doc.Task.Source
	if !validSHA256(src.SHA256) || src.Size <= 0 || src.Name == "" {
		return src, false
	}
	if t.StandardSHA256 == "" {
		return src, doc.Task.Manifest == "" && doc.Task.Confirmed == "" && (t.State == "AWAITING_UPLOAD" || t.State == "AWAITING_CONFIRMATION")
	}
	return src, validID(src.FileID) && validSHA256(t.StandardSHA256) && doc.Task.Confirmed != "" &&
		doc.Preview.Plan.Shop == "碧柔官方旗舰店" && doc.Task.Standard == doc.Preview.Standard &&
		doc.Task.Standard.ID == src.SHA256 && doc.Task.Standard.SHA256 == t.StandardSHA256 &&
		doc.Task.Manifest == digest([]string{"task:" + t.TaskID, t.StandardSHA256}) && doc.Preview.Manifest == doc.Task.Manifest
}

func bioreInputTransition(before, after workspaceJSON, old, next registeredPilotTask) bool {
	a, ok := bioreInput(before, old)
	if !ok {
		return false
	}
	b, ok := bioreInput(after, next)
	if !ok {
		return false
	}
	if a.FileID == "" && old.State == "AWAITING_UPLOAD" {
		a.FileID = b.FileID
	}
	if a != b {
		return false
	}
	if old.StandardSHA256 != "" {
		return old.StandardSHA256 == next.StandardSHA256
	}
	if next.StandardSHA256 != "" {
		return old.State == "AWAITING_CONFIRMATION" && next.State == "PREPARED"
	}
	return next.State == old.State || old.State == "AWAITING_UPLOAD" && next.State == "AWAITING_CONFIRMATION" && validID(b.FileID)
}
