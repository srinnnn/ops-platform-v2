package core

import (
	"bytes"
	"encoding/json"
	"errors"
	"time"

	"gorm.io/gorm"
)

// P4 workspace and file writers already serialize on the task binding. Do not
// take the resource/account locks in reverse order. The final release also
// holds this binding until the event, release and audit have committed.
func (a *App) bapeArchiveWriterAccess(db *gorm.DB, scope workspaceScope, task string) (*bapeArchiveAccess, error) {
	// The caller's service authorization has already taken the binding
	// lock. Drop its query clauses, not its transaction. PostgreSQL rejects
	// FOR UPDATE on the aggregate probes used to verify the original.
	db = db.Session(&gorm.Session{NewDB: true})
	var b serviceTaskBinding
	err := db.Take(&b, "id = ?", bindingID(scope.service, task)).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if b.ExecutionID == "" || !a.bapeArchiveIncident(task, b.ExecutionID) {
		return nil, nil
	}
	g, err := readBapeArchive(db, b.ExecutionID)
	if err != nil {
		return nil, err
	}
	if g == nil && a.syntheticBapeArchive() {
		return nil, nil
	}
	if g == nil || !validSHA256(g.Credential) {
		return nil, fail("TASK_BINDING_CONFLICT", 409)
	}
	var ex Execution
	var res Resource
	var account AccountLock
	if db.Take(&ex, "id = ?", b.ExecutionID).Error != nil || db.Take(&res, "id = ?", ex.ResourceID).Error != nil ||
		db.Take(&account, "account_ref = ?", ex.AccountRef).Error != nil {
		return nil, fail("TASK_BINDING_CONFLICT", 409)
	}
	return a.activeBapeArchive(db, ex, res, account, b, g)
}

type bapeArchiveDocument struct {
	Task struct {
		bapeChromeTask
		Processing *bapeProcessing `json:"_chrome_bape_processing"`
		Result     struct {
			Hash     string              `json:"output_sha256"`
			Size     int64               `json:"output_size"`
			Snapshot *bapeExportSnapshot `json:"export_snapshot"`
		} `json:"result"`
	} `json:"task"`
	Archive struct {
		Output struct {
			State string
			Files []struct {
				Operation          string `json:"operation_id"`
				Name, SHA256, Role string
				Size               int64
			}
		}
	} `json:"archive"`
}

// P4 owns the calculation. Core only accepts the complete, time-scoped
// result on this authorization and freezes it with the file receipt.
type bapeExportSnapshot struct {
	ExportID             string    `json:"export_id"`
	ExportedAt           time.Time `json:"exported_at"`
	ObservedAt           time.Time `json:"observed_at"`
	OnSaleDelta          *int64    `json:"on_sale_delta"`
	SKUDelta             *int64    `json:"sku_delta"`
	ChangedItemsVerified *bool     `json:"changed_items_verified"`
	Products             int64     `json:"catalog_products"`
	SKUs                 int64     `json:"catalog_skus"`
}

func (d bapeArchiveDocument) matchesSnapshot(g bapeArchiveGrant) bool {
	s := d.Task.Result.Snapshot
	if d.Task.Capture == "" || g.PreviousSHA256 == "" {
		return s == nil
	}
	return s != nil && validID(s.ExportID) && !s.ExportedAt.IsZero() && s.ObservedAt.After(s.ExportedAt) &&
		s.OnSaleDelta != nil && s.SKUDelta != nil && s.ChangedItemsVerified != nil && !*s.ChangedItemsVerified &&
		s.Products > 0 && s.SKUs > 0
}

func (a *App) guardBapeArchiveFile(db *gorm.DB, access serviceArchiveAccess, input serviceArchiveInput, operation string) error {
	s := input.Scope
	scope := workspaceScope{service: access.principal.Subject, module: s.ModuleID, app: s.ApplicationID, brand: s.BrandID}
	x, err := a.bapeArchiveWriterAccess(db, scope, s.TaskID)
	if err != nil || x == nil {
		return err
	}
	conflict := fail("CAPTURE_BINDING_MISMATCH", 409)
	var doc bapeArchiveDocument
	if json.Unmarshal([]byte(x.row.Payload), &doc) != nil || !doc.matchesSnapshot(x.grant) || !validSHA256(doc.Task.Capture) || doc.Task.ArchiveRef != x.grant.Ref ||
		doc.Task.Stop != "" || doc.Task.Receipt == nil || input.Role != "result" || input.Filename != bapeResultFilename ||
		doc.Task.Result.Hash != input.SHA256 || doc.Task.Result.Size != input.Size ||
		doc.Archive.Output.State != "PENDING" || len(doc.Archive.Output.Files) != 1 {
		return conflict
	}
	f := doc.Archive.Output.Files[0]
	if f.Role != "audit_package" || f.Operation != operation || f.SHA256 != input.SHA256 || f.Size != input.Size || f.Name != input.Filename {
		return conflict
	}
	return nil
}

// Preserve the original parameters, column mappings, dispatch and input file.
// Only P4's staged capture, its result receipt, delivery and stop may advance.
func archiveInputDigest(payload []byte) string {
	var raw struct {
		Task    map[string]any `json:"task"`
		Archive map[string]any `json:"archive"`
	}
	decoder := json.NewDecoder(bytes.NewReader(payload))
	decoder.UseNumber()
	if decoder.Decode(&raw) != nil || raw.Task == nil || raw.Archive == nil {
		return ""
	}
	for _, key := range []string{"updated_at", "state", "_chrome_bape_upload_started", "_chrome_bape_archive_ref", "_chrome_bape_processing",
		"bape_capture_binding", "capture_sha256", "result", "review_outcome", "result_receipt", "collection", "review_result",
		"executionFinishedAt", "deliveryFinishedAt", "timing", "_chrome_bape_stop"} {
		delete(raw.Task, key)
	}
	delete(raw.Archive, "output")
	return digest(raw)
}

func (a *App) guardBapeArchiveWrite(db *gorm.DB, s workspaceScope, row serviceTaskWorkspace, in replaceWorkspaceRequest) error {
	mismatch := fail("CAPTURE_BINDING_MISMATCH", 409)
	var next bapeArchiveDocument
	var summary map[string]json.RawMessage
	if json.Unmarshal(in.Payload, &next) != nil || json.Unmarshal(in.Summary, &summary) != nil || summary["_chrome_bape_archive_ref"] != nil {
		return mismatch
	}
	x, err := a.bapeArchiveWriterAccess(db, s, row.TaskID)
	if err != nil {
		return err
	}
	n := next.Task
	if x == nil {
		if n.ArchiveRef != "" {
			return mismatch
		}
		return nil
	}
	old := x.doc.Task
	if x.row.Revision != in.ExpectedRevision || old.Stop != "" || n.ArchiveRef != x.grant.Ref || !n.UploadStarted || !next.matchesSnapshot(x.grant) ||
		!a.validArchiveCapture(n.Capture) || n.Failure != "" || n.notSent() || n.exportRejected() ||
		archiveInputDigest([]byte(x.row.Payload)) != archiveInputDigest(in.Payload) {
		return mismatch
	}
	if old.ArchiveRef == "" && (n.Processing != nil || n.Capture != "" || n.State != "RUNNING" || bapeWithoutOutput(workspaceJSON(in.Payload)) == nil) {
		return mismatch
	}
	if old.Capture != "" && (n.Capture != old.Capture || n.CaptureBinding != old.CaptureBinding || digest(n.Receipt) != digest(old.Receipt) ||
		digest(n.Fact) != digest(old.Fact)) {
		return mismatch
	}
	var previous bapeArchiveDocument
	if json.Unmarshal([]byte(x.row.Payload), &previous) != nil {
		return mismatch
	}
	if n.Capture != "" && old.Capture == "" && (previous.Task.Processing == nil || previous.Task.Processing.Rejected ||
		previous.Task.Processing.Binding != n.CaptureBinding || next.Archive.Output.State != "PENDING" || len(next.Archive.Output.Files) != 1) {
		return mismatch
	}
	if old.Capture != "" && (digest(previous.Archive.Output.Files) != digest(next.Archive.Output.Files) ||
		digest(previous.Task.Result) != digest(n.Result) || previous.Archive.Output.State == "VERIFIED" && next.Archive.Output.State != "VERIFIED") {
		return mismatch
	}
	if n.Capture != "" && (!validSHA256(n.CaptureBinding) || n.Fact == nil || n.Fact.CaptureSHA256 != n.Capture || n.Receipt == nil ||
		n.Receipt.ExecutionID != x.ex.ID || n.Receipt.TaskID != row.TaskID || n.Receipt.ResultID != row.TaskID ||
		n.Receipt.Hash != n.Fact.ResultSHA256 || !validSHA256(n.Receipt.Hash) || !validSHA256(n.Result.Hash) || n.Result.Size < 1) {
		return mismatch
	}
	if n.Stop != "" && (!validSHA256(n.Stop) || old.Capture == "" || x.doc.Archive.Output.State != "VERIFIED" || n.Processing != nil) {
		return mismatch
	}
	return nil
}

func (a *App) verifyBapeArchiveResult(tx *gorm.DB, x *bapeArchiveAccess, proof reviewClosureProof) error {
	conflict := fail("REVIEW_CLOSURE_RESULT_MISMATCH", 409)
	var summary reviewCollectionPublic
	var doc bapeArchiveDocument
	if !proof.valid() || !proof.matches(x.ex, x.res) || proof.Failure != "" || proof.ResultID != x.in.TaskID ||
		!validSHA256(x.grant.Credential) || !x.grant.ExpiresAt.After(now()) || x.doc.Task.ArchiveRef != x.grant.Ref ||
		json.Unmarshal([]byte(x.row.Payload), &doc) != nil || !doc.matchesSnapshot(x.grant) || doc.Task.Processing != nil || doc.Task.Result.Hash != proof.OutputSHA256 ||
		json.Unmarshal([]byte(x.row.Summary), &summary) != nil || summary.Collection == nil || summary.Collection.Complete == nil ||
		!*summary.Collection.Complete || summary.Collection.State != "COMPLETE" || summary.Collection.RecordCount == nil ||
		*summary.Collection.RecordCount < 1 || summary.Collection.FileCount == nil || *summary.Collection.FileCount != 1 {
		return conflict
	}
	b := x.binding
	scope := workspaceScope{service: b.ServiceID, module: "P4", app: b.ApplicationID, brand: b.BrandID}
	if item := projectReviewCollection(x.row, scope, &b); item.ritualsCandidate == nil || item.ritualsCandidate.ResultSHA256 != proof.ResultSHA256 {
		return conflict
	}
	if err := verifyBapeStopWorkspace(tx, x.ex, proof, x.in, scope, x.row); err != nil {
		return err
	}
	claim := sharedCredential{Scope: b.SharedTaskScope, ServiceID: b.ServiceID, EmployeeID: b.EmployeeID}
	if err := a.verifyReviewResultArchive(tx, claim, proof); err != nil {
		return err
	}
	var files []string
	if tx.Model(&FileRecord{}).Where("brand_id = ? AND module_id = ? AND application_id = ? AND task_id = ?", b.BrandID, "P4", b.ApplicationID, b.TaskID).
		Limit(3).Pluck("id", &files).Error != nil || len(files) != 2 || !contains(files, proof.OutputFileID) || !contains(files, x.doc.Archive.Inputs.Files[0].FileID) {
		return conflict
	}
	return nil
}

func (a *App) finishBapeArchive(tx *gorm.DB, p Principal, ex *Execution, res *Resource, event map[string]any) error {
	x := p.archive
	conflict := fail("REVIEW_CLOSURE_RESULT_MISMATCH", 409)
	if ex.ID != x.ex.ID || ex.Revision != x.ex.Revision || ex.EventRevision != x.ex.EventRevision || mapInt(event, "event_revision") != ex.EventRevision+1 ||
		event["event_id"] != bapeEventID(x.in.TaskID, ex.EventRevision+1) || event["status"] != "EXECUTION_COMPLETED" || mapInt(event, "progress") != 100 ||
		event["result_ref"] != x.in.TaskID || event["error_code"] != nil || res.State != "QUARANTINED" {
		return conflict
	}
	var row IdempotencyRecord
	var proof reviewClosureProof
	if tx.Take(&row, "key_hash = ?", a.registeredClosureKey(*ex, *res)).Error != nil || json.Unmarshal([]byte(row.Response), &proof) != nil ||
		row.RequestHash != digest(proof) {
		return fail("REVIEW_CLOSURE_PROOF_REQUIRED", 409)
	}
	if err := a.verifyBapeArchiveResult(tx, x, proof); err != nil {
		return err
	}
	account, err := reviewClosureAccount(tx, *ex)
	if err != nil || account.ExecutionID != ex.ID || account.Fence != ex.Fence || !x.grant.ExpiresAt.After(now()) {
		return conflict
	}
	ex.State, ex.ResultRef, ex.ErrorCode = "EXECUTION_COMPLETED", proof.ResultID, ""
	return releaseReviewAccount(tx, p, ex, res, account, proof, row.CreatedAt, "OFFLINE")
}
