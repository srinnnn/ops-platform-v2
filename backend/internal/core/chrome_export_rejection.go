package core

import (
	"encoding/json"
	"regexp"
	"time"

	"gorm.io/gorm"
)

const exportRejectedCode = "EXPORT_REJECTED"

var exportJobID = regexp.MustCompile("^[1-9][0-9]{0,29}$")

// An explicitly recorded empty list is valid for a merchant with no prior
// exports. Missing data must never be reconstructed after an export began.
func (t exportChromeTask) baselineDigest(exclude string) string {
	var raw map[string]json.RawMessage
	var ids []string
	var hash string
	if !t.ExportConfirmed || !t.Started || !validSHA256(t.Intent) || !validSHA256(t.Snapshot) ||
		!strictReceiptJSON(t.Baseline) || json.Unmarshal(t.Baseline, &raw) != nil || len(raw) != 2 ||
		json.Unmarshal(raw["ids"], &ids) != nil || ids == nil || len(mustJSON(ids)) >= 64512 ||
		json.Unmarshal(raw["sha256"], &hash) != nil || hash != digest([]any{t.Intent, ids}) {
		return ""
	}
	seen := make(map[string]bool, len(ids))
	for _, id := range ids {
		if !exportJobID.MatchString(id) || id == exclude || seen[id] {
			return ""
		}
		seen[id] = true
	}
	return hash
}

func exportBaselineTransition(b, n exportChromeTask) bool {
	if b.Baseline == nil && n.Baseline == nil {
		return b.Started || !n.Started || n.Snapshot == ""
	}
	hash := n.baselineDigest("")
	if !b.Started {
		return b.Baseline == nil && hash != ""
	}
	return hash != "" && hash == b.baselineDigest("")
}

func exportFailureCode(code string) bool {
	return code == "EXPORT_UNAVAILABLE" || code == exportRejectedCode
}

func (t exportChromeTask) exportRejected() bool {
	return t.Failure == exportRejectedCode || t.Rejection != nil
}

type exportRejection struct {
	Reason    string `json:"reason"`
	Intent    string `json:"intent_sha256"`
	ExportID  string `json:"export_id"`
	ExportSHA string `json:"export_sha256"`
	After     string `json:"after_sha256"`
}

type exportProcessing struct {
	Binding   string `json:"binding"`
	At        string `json:"at"`
	Rejected  bool   `json:"rejected"`
	ExportID  string `json:"export_id"`
	ExportSHA string `json:"export_sha256"`
}

// An explicit P4 rejection, a finished merchant export, and a stopped browser
// are distinct facts. No HTTP error, timeout or empty result certifies them.
func (t exportChromeTask) rejectionEvidence(payload workspaceJSON) (exportRejection, exportProcessing, bool) {
	var r exportRejection
	var p exportProcessing
	if !t.ExportConfirmed || !t.Started || t.Binding == nil || t.State != "FAILED" || t.Failure != exportRejectedCode ||
		!validSHA256(t.Stop) || !validSHA256(t.Inventory) || !validSHA256(t.Intent) || !strictReceiptJSON(t.Rejection) ||
		json.Unmarshal(t.Rejection, &r) != nil || r.Intent != t.Intent || !exportJobID.MatchString(r.ExportID) || !validSHA256(r.ExportSHA) {
		return r, p, false
	}
	// Require all five exact fields, including an explicit empty after_sha256
	// for a rejected capture. JSON null and a missing digest aren't equivalent.
	var raw map[string]any
	if json.Unmarshal(t.Rejection, &raw) != nil || len(raw) != 5 || raw["reason"] != r.Reason ||
		raw["intent_sha256"] != r.Intent || raw["export_id"] != r.ExportID || raw["export_sha256"] != r.ExportSHA || raw["after_sha256"] != r.After {
		return r, p, false
	}
	if (r.Reason == "INVENTORY_CHANGED" || t.Baseline != nil) && t.baselineDigest(r.ExportID) == "" {
		return r, p, false
	}
	valid := r.matchesEvidence(payload, t.Snapshot, &p)
	return r, p, valid
}

func (r exportRejection) matchesEvidence(payload workspaceJSON, snapshot string, p *exportProcessing) bool {
	fields := exportWithoutOutput(payload)
	if fields == nil || fields["no_export_proof"] != nil || fields["export_not_sent_proof"] != nil || fields["export_not_sent_intent_sha256"] != nil {
		return false
	}
	upload, processing := fields["_chrome_export_upload_started"], fields["_chrome_export_processing"]
	switch r.Reason {
	case "INVENTORY_CHANGED":
		return upload == nil && processing == nil && validSHA256(snapshot) && validSHA256(r.After) && r.After != snapshot
	case "CAPTURE_REJECTED":
		if string(upload) != "true" || r.After != "" || !strictReceiptJSON(processing) || json.Unmarshal(processing, p) != nil {
			return false
		}
		at, err := time.Parse(time.RFC3339Nano, p.At)
		return err == nil && !at.IsZero() && p.Rejected && validSHA256(p.Binding) && p.ExportID == r.ExportID && p.ExportSHA == r.ExportSHA
	}
	return false
}

func (t exportChromeTask) validRejection(payload workspaceJSON) bool {
	_, _, ok := t.rejectionEvidence(payload)
	return ok
}

func validExportRejectionTransition(previous, next workspaceJSON, b, n exportChromeTask) bool {
	r, p, valid := n.rejectionEvidence(next)
	if !valid || !b.Started || b.Binding == nil || b.ExecutionID != n.ExecutionID {
		return false
	}
	if b.exportRejected() {
		old, prior, ok := b.rejectionEvidence(previous)
		return ok && old == r && prior == p && b.Stop == n.Stop
	}
	// P4 must have durably rejected this very upload before its signed stop.
	// An inventory change must predate every upload or processing attempt.
	var prior exportProcessing
	return b.Failure == "" && b.Stop == "" && (r.Reason == "INVENTORY_CHANGED" && b.State == "RUNNING" ||
		r.Reason == "CAPTURE_REJECTED" && b.State == "UNKNOWN") &&
		r.matchesEvidence(previous, b.Snapshot, &prior) && prior == p
}

// A FAILED event alone is not a signed rejection. Do not let a later store
// assignment hide this receipt or make its current lease look released.
func (a *App) verifiedExportRejection(tx *gorm.DB, ex Execution, scope workspaceScope) (string, error) {
	mismatch := fail("REVIEW_CLOSURE_RESULT_MISMATCH", 409)
	task := mapString(ex.Envelope, "task_id")
	shop, _ := a.registeredPilotShop(ex.BrandID, reviewProfiles["export"].ApplicationID)
	if shop == "" || ex.State != "FAILED" || ex.ErrorCode != exportRejectedCode || ex.ClosureState != "RECEIVED" || ex.RecoveryRef != "" ||
		ex.ResultRef != "" || ex.Kind != "EMPLOYEE_AGENT" || ex.SourceApplication != "ops-p4-review" || ex.AccountRef != digest([]string{ex.BrandID, shop}) {
		return "", mismatch
	}
	row, ok := a.registeredPilotWorkspace(tx, ex.BrandID, reviewProfiles["export"].ApplicationID, task, ex.EmployeeID)
	if !ok {
		return "", mismatch
	}
	g := reviewSessionGrant{TaskID: task, ExecutionID: ex.ID, EmployeeID: ex.EmployeeID, BrandID: ex.BrandID, ApplicationID: reviewProfiles["export"].ApplicationID, ResourceID: ex.ResourceID}
	in, err := reviewAssignment(tx, g)
	if err != nil {
		return "", err
	}
	if !in.validChromeScope() || !in.ChromeExportPrice {
		return "", mismatch
	}
	res := Resource{ID: ex.ResourceID, Generation: 1}
	var saved IdempotencyRecord
	if err := authorizationLookup(tx.Take(&saved, "key_hash = ?", a.registeredClosureKey(ex, res)).Error, "REVIEW_CLOSURE_RESULT_MISMATCH", 409); err != nil {
		return "", err
	}
	var proof reviewClosureProof
	if json.Unmarshal([]byte(saved.Response), &proof) != nil || !proof.valid() || !proof.matches(ex, res) || saved.RequestHash != digest(proof) || proof.Failure != ex.ErrorCode {
		return "", mismatch
	}
	if err := a.verifyExportStopWorkspace(tx, ex, proof, in, scope, row); err != nil {
		return "", err
	}
	var doc struct {
		Task struct {
			Rejection exportRejection `json:"_chrome_export_rejection"`
		} `json:"task"`
	}
	if err := json.Unmarshal([]byte(row.Payload), &doc); err != nil {
		return "", mismatch
	}
	return doc.Task.Rejection.Reason, checkExportTerminalEvent(tx, ex)
}
