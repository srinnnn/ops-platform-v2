package core

import (
	"encoding/json"
	"strings"
	"time"

	"gorm.io/gorm"
)

const chromeExportScope = "chrome_export_price"

func exportScope(brand, app string) bool {
	if brand == "" || app == "" {
		return false
	}
	return brand == reviewProfiles["export"].BrandID && app == reviewProfiles["export"].ApplicationID
}

func chromeCapability(brand, app string) string {
	if couponScope(brand, app) {
		return chromeCouponScope
	}
	if exportScope(brand, app) {
		return chromeExportScope
	}
	return ""
}

func (in reviewStart) isChrome() bool { return in.ChromeExportPrice || in.ChromeCoupon }
func (in reviewStart) validChromeScope() bool {
	return in.ChromeExportPrice != in.ChromeCoupon &&
		(in.ChromeExportPrice && exportScope(in.BrandID, in.ApplicationID) ||
			in.ChromeCoupon && couponScope(in.BrandID, in.ApplicationID) && !in.ScheduledReviews && in.DueAt == "")
}

func (a *App) denyLegacyExportPickup(tx *gorm.DB, brand, app, task, employee string) error {
	if !exportScope(brand, app) || !a.registeredPilotScope(brand, app) {
		return nil
	}
	row, ok := a.registeredPilotWorkspace(tx, brand, app, task, employee)
	var doc exportChromeDocument
	if !ok || json.Unmarshal([]byte(row.Payload), &doc) != nil || doc.Task.ExportConfirmed {
		return fail("PERMISSION_DENIED", 403)
	}
	return nil
}

type exportChromeTask struct {
	registeredPilotTask
	Brand          string          `json:"brand"`
	Version        string          `json:"summary_version"`
	Started        bool            `json:"export_export_started"`
	Intent         string          `json:"export_intent_sha256"`
	Inventory      string          `json:"export_inventory_sha256"`
	Snapshot       string          `json:"export_snapshot_sha256"`
	Baseline       json.RawMessage `json:"_chrome_export_baseline"`
	Rejection      json.RawMessage `json:"_chrome_export_rejection"`
	SubmittedAfter string          `json:"export_submitted_after"`
	RegisteredAt   string          `json:"export_intent_registered_at"`
	NotSentIntent  string          `json:"export_not_sent_intent_sha256"`
	NotSentProof   string          `json:"export_not_sent_proof"`
	ExecutionID    string          `json:"execution_id"`
	IssuedAt       string          `json:"dispatch_issued_at"`
	Submission     struct {
		Attempted bool       `json:"attempted"`
		Key       string     `json:"key"`
		Due       *time.Time `json:"due_at"`
	} `json:"_execution_submission"`
	Binding        *chromeBinding          `json:"_chrome_export_binding"`
	Stop           string                  `json:"_chrome_export_stop"`
	NoExport       string                  `json:"no_export_proof"`
	Failure        string                  `json:"failure_reason"`
	Capture        string                  `json:"capture_sha256"`
	CaptureBinding string                  `json:"export_capture_binding"`
	Fact           *reviewCollectionResult `json:"review_result"`
	Receipt        *struct {
		TaskID      string `json:"task_id"`
		ExecutionID string `json:"execution_id"`
		ResultID    string `json:"result_id"`
		Hash        string `json:"result_sha256"`
	} `json:"result_receipt"`
}

type exportChromeDocument struct {
	Task    exportChromeTask        `json:"task"`
	Archive reviewCollectionArchive `json:"archive"`
}

// A later workspace revision may record an export or its stop proof,
// but cannot turn an old Windows order into a confirmed Chrome order.
func guardExportConfirmation(previous, next workspaceJSON) error {
	var before, after exportChromeDocument
	if json.Unmarshal([]byte(previous), &before) != nil || json.Unmarshal([]byte(next), &after) != nil ||
		before.Task.ExportConfirmed != after.Task.ExportConfirmed || before.Task.Binding != nil && (after.Task.Binding == nil || *before.Task.Binding != *after.Task.Binding) ||
		before.Task.Started && (!after.Task.Started || before.Task.Intent != after.Task.Intent) ||
		before.Task.Stop != "" && before.Task.Stop != after.Task.Stop {
		return fail("CAPTURE_BINDING_MISMATCH", 409)
	}
	b, n := before.Task, after.Task
	if !exportBaselineTransition(b, n) {
		return fail("CAPTURE_BINDING_MISMATCH", 409)
	}
	if b.ExportConfirmed && b.Started && (b.Inventory != n.Inventory || b.Snapshot != n.Snapshot || b.SubmittedAfter != n.SubmittedAfter || b.RegisteredAt != n.RegisteredAt ||
		b.NotSentProof != "" && (b.NotSentProof != n.NotSentProof || b.NotSentIntent != n.NotSentIntent || b.NoExport != n.NoExport) ||
		b.RegisteredAt != "" && !exportUncollected(previous) && exportUncollected(next)) {
		return fail("CAPTURE_BINDING_MISMATCH", 409)
	}
	if (b.exportRejected() || n.exportRejected()) && !validExportRejectionTransition(previous, next, b, n) {
		return fail("CAPTURE_BINDING_MISMATCH", 409)
	}
	if n.ExportConfirmed && n.notSent() {
		if !b.Started || b.Binding == nil || b.ExecutionID != n.ExecutionID || !exportUncollected(previous) ||
			(b.NotSentProof == "" && (!contains([]string{"RUNNING", "WAITING_FOR_USER", "AUTH_EXPIRED"}, b.State) || b.NoExport != "" || b.Stop != "" || b.Failure != "")) ||
			!n.validNotSent(next, now()) {
			return fail("CAPTURE_BINDING_MISMATCH", 409)
		}
	}
	return nil
}

func (a *App) validateChromeDispatch(payload workspaceJSON, ex Execution, in *reviewStart) error {
	if in != nil && (!in.validChromeScope() || in.BrandID != ex.BrandID || in.ApplicationID != mapString(ex.Envelope, "application_id") ||
		in.TaskID != mapString(ex.Envelope, "task_id") || in.ExecutionID != ex.ID) {
		return fail("PERMISSION_DENIED", 403)
	}
	if couponScope(ex.BrandID, mapString(ex.Envelope, "application_id")) {
		return a.validateCouponDispatch(payload, ex, in)
	}
	if !exportScope(ex.BrandID, mapString(ex.Envelope, "application_id")) {
		return fail("PERMISSION_DENIED", 403)
	}
	var doc exportChromeDocument
	if json.Unmarshal([]byte(payload), &doc) != nil {
		return fail("PERMISSION_DENIED", 403)
	}
	t := doc.Task
	issued, err := time.Parse(time.RFC3339Nano, t.IssuedAt)
	entry := a.registeredPilot(ex.BrandID, reviewProfiles["export"].ApplicationID)
	if !t.ExportConfirmed || !documentTaskID.MatchString(t.TaskID) || t.Operation != "price_review" || t.Brand != reviewProfiles["export"].Code || !entry.matches(t.ShopID, t.Tool, t.Operation) || ex.AccountRef != digest([]string{ex.BrandID, entry.ShopID}) ||
		t.BrandID != ex.BrandID || t.ApplicationID != reviewProfiles["export"].ApplicationID || t.EmployeeID != ex.EmployeeID || t.Version != reviewCollectionVersion ||
		t.TaskID != mapString(ex.Envelope, "task_id") || !t.Submission.Attempted || t.Submission.Key != t.TaskID ||
		t.ExecutionID != "" && t.ExecutionID != ex.ID || err != nil || issued.After(now()) || t.IssuedAt != mapString(ex.Envelope, "issued_at") {
		return fail("PERMISSION_DENIED", 403)
	}
	if in != nil && (in.ScheduledReviews != (t.Submission.Due != nil) || t.Submission.Due != nil && !matchingChromeDue(*in, *t.Submission.Due)) {
		return fail("REVIEW_SCHEDULE_CONFLICT", 409)
	}
	if t.exportRejected() && !t.validRejection(payload) {
		return fail("CAPTURE_BINDING_MISMATCH", 409)
	}
	if t.Started != validSHA256(t.Intent) || t.notSent() && !t.validNotSent(payload, now()) || !t.Started && (t.Intent != "" || t.Capture != "" || t.CaptureBinding != "" || t.Receipt != nil) {
		return fail("CAPTURE_BINDING_MISMATCH", 409)
	}
	if !t.Started && t.Binding == nil && t.Stop == "" && t.NoExport == "" && t.Capture == "" && t.CaptureBinding == "" && t.Receipt == nil {
		return nil
	}
	if t.Binding == nil || t.ExecutionID != ex.ID || !strings.HasPrefix(ex.ResourceID, reviewStartPrefix) || ex.Fence < 1 || ex.LeaseID == "" ||
		in != nil && *t.Binding != (chromeBinding{in.TaskID, ex.EmployeeID, ex.ID, in.BrandID, in.ApplicationID, in.BindingID, in.Generation, ex.ResourceID, 1, ex.LeaseID, ex.Fence}) {
		return fail("CAPTURE_BINDING_MISMATCH", 409)
	}
	return nil
}

// Check both the service receipt and the immutable workspace under the
// original assignment. A verified output file alone cannot release a store.
func (a *App) verifyChromeStop(tx *gorm.DB, ex Execution, proof reviewClosureProof) error {
	app := mapString(ex.Envelope, "application_id")
	if chromeCapability(ex.BrandID, app) == "" {
		return nil
	}
	if !strings.HasPrefix(ex.ResourceID, reviewStartPrefix) {
		if proof.Failure == exportRejectedCode {
			return fail("REVIEW_CLOSURE_RESULT_MISMATCH", 409)
		}
		return nil
	}
	task := mapString(ex.Envelope, "task_id")
	g := reviewSessionGrant{TaskID: task, ExecutionID: ex.ID, EmployeeID: ex.EmployeeID, BrandID: ex.BrandID, ApplicationID: app, ResourceID: ex.ResourceID}
	in, err := reviewAssignment(tx, g)
	if err != nil {
		return err
	}
	if proof.Failure == exportRejectedCode && (!in.ChromeExportPrice || !in.validChromeScope()) {
		return fail("REVIEW_CLOSURE_RESULT_MISMATCH", 409)
	}
	if !in.isChrome() {
		return nil
	}
	if _, err := a.reviewStartDevice(tx, g); err != nil {
		return err
	}
	scope := workspaceScope{service: a.Config.SharedWorkload.ServiceID, module: "P4", brand: ex.BrandID, app: app}
	row, err := findWorkspace(lock(tx), scope, task)
	if err != nil {
		return err
	}
	if in.ChromeCoupon {
		return a.verifyCouponStopWorkspace(tx, ex, proof, in, scope, row)
	}
	return a.verifyExportStopWorkspace(tx, ex, proof, in, scope, row)
}

// The same proof checks apply on both active release and authorized history reads.
// Only the former requires an active browser registration and a live lease.
func (a *App) verifyExportStopWorkspace(tx *gorm.DB, ex Execution, proof reviewClosureProof, in reviewStart, scope workspaceScope, row serviceTaskWorkspace) error {
	task := mapString(ex.Envelope, "task_id")
	var doc exportChromeDocument
	var summary reviewCollectionPublic
	mismatch := fail("REVIEW_CLOSURE_RESULT_MISMATCH", 409)
	if row.EmployeeID != ex.EmployeeID || a.validateChromeDispatch(row.Payload, ex, &in) != nil ||
		json.Unmarshal([]byte(row.Payload), &doc) != nil || json.Unmarshal([]byte(row.Summary), &summary) != nil {
		return mismatch
	}
	t := doc.Task
	if t.Binding == nil || t.Stop != proof.ProofSHA256 || t.ExecutionID != ex.ID || summary.ExecutionID != ex.ID {
		return mismatch
	}
	if (ex.ClosureState == "RECEIVED" || t.notSent() || t.exportRejected()) && !registeredPilotOriginal(tx, scope, row) {
		return mismatch
	}
	if proof.Failure != "" {
		rejected := proof.Failure == exportRejectedCode
		if (!rejected && (proof.Failure != "EXPORT_UNAVAILABLE" || t.NoExport != proof.ProofSHA256)) ||
			t.Failure != proof.Failure || t.State != "FAILED" ||
			!t.Started && t.Intent != "" || t.Capture != "" || t.CaptureBinding != "" || t.Receipt != nil || t.Fact != nil && t.Fact.ResultSHA256 != "" || len(doc.Archive.Output.Files) != 0 ||
			summary.CaptureSHA256 != "" || summary.ReviewResult == nil || summary.ReviewResult.ResultSHA256 != "" {
			return mismatch
		}
		if t.Started || ex.ClosureState == "RECEIVED" {
			// validateChromeDispatch already checked any registered intent
			// against its proof. Also reject output not yet projected by P4.
			if !rejected && !exportUncollected(row.Payload) || !exportFailureSummary(summary) {
				return mismatch
			}
			var outputs int64
			if err := tx.Model(&FileRecord{}).Where("task_id = ? AND brand_id = ? AND module_id = ? AND application_id = ? AND lineage_id LIKE ?", task, ex.BrandID, "P4", reviewProfiles["export"].ApplicationID, exportResultLineage+"%").Count(&outputs).Error; err != nil {
				return err
			}
			if outputs != 0 {
				return mismatch
			}
		}
		return nil
	}
	if !t.Started || t.NoExport != "" || t.Failure != "" || !validSHA256(t.CaptureBinding) || !validSHA256(t.Capture) ||
		t.Receipt == nil || proof.ResultID != task || t.Receipt.TaskID != task || t.Receipt.ResultID != task || t.Receipt.ExecutionID != ex.ID ||
		t.Receipt.Hash != proof.ResultSHA256 || t.Fact == nil || summary.ReviewResult == nil || *summary.ReviewResult != *t.Fact ||
		t.Fact.ResultSHA256 != proof.ResultSHA256 || t.Fact.CaptureSHA256 != t.Capture || t.Capture != summary.CaptureSHA256 ||
		t.Fact.Producer != "FUNCTIONS" || t.Fact.StandardSHA256 != t.StandardSHA256 ||
		summary.FileArchive == nil || summary.FileArchive.State != "VERIFIED" {
		return mismatch
	}
	for _, output := range []reviewCollectionArchivePhase{summary.FileArchive.Output, doc.Archive.Output} {
		if output.State != "VERIFIED" || len(output.Files) != 1 || output.Files[0] != (reviewCollectionArchiveFile{FileID: proof.OutputFileID, SHA256: proof.OutputSHA256}) {
			return mismatch
		}
	}
	return nil
}
