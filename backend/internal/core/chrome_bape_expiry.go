package core

import (
	"encoding/json"
	"strconv"
	"strings"
	"time"

	"gorm.io/gorm"
)

// This is an administrator's freeze receipt, never a worker report. Rebuild
// the evidence on the original device's status poll before clearing its job.
type bapeExpiryEvidence struct {
	OriginalBrowser                                       string `json:",omitempty"`
	Recovery, Assignment, Event, Workspace, Standard      string
	BindingRevision, WorkspaceRevision, ExecutionRevision int64
}

func (e bapeExpiryEvidence) freeze(id string) IdempotencyRecord {
	return IdempotencyRecord{KeyHash: reviewSourceKeyFor(reviewFreezeWriteScope, id), Owner: id, RequestHash: digest(e), Response: string(mustJSON(e)), CreatedAt: now()}
}

func (a *App) verifyExpiredBapeRelease(tx *gorm.DB, ex Execution, res Resource, binding serviceTaskBinding) bool {
	if !validID(ex.RecoveryRef) {
		return false
	}
	evidence := a.bapeExpiredBeforeExport(tx, ex, res, binding, nil)
	return matchesBapeFreeze(tx, ex, evidence)
}

func matchesBapeFreeze(tx *gorm.DB, ex Execution, evidence *bapeExpiryEvidence) bool {
	if evidence == nil {
		return false
	}
	evidence.Recovery = ex.RecoveryRef
	evidence.ExecutionRevision--
	expected := evidence.freeze(ex.ID)
	var saved IdempotencyRecord
	return tx.Take(&saved, "key_hash = ?", expected.KeyHash).Error == nil && saved.Owner == ex.ID && saved.RequestHash == expected.RequestHash && saved.Response == expected.Response
}

// Recovery holds resource, execution, account and binding in that order.
// The one-off grant cannot be redeemed or renewed, the resource is isolated,
// and any waiting/resumed pair must match the original exported assignment.
func (a *App) bapeExpiredBeforeExport(tx *gorm.DB, ex Execution, res Resource, binding serviceTaskBinding, original *bapeOriginalBrowser) *bapeExpiryEvidence {
	return a.bapeStoppedBeforeUpload(tx, ex, res, binding, original, false)
}

func (a *App) bapeStoppedBeforeUpload(tx *gorm.DB, ex Execution, res Resource, binding serviceTaskBinding, original *bapeOriginalBrowser, archive bool) *bapeExpiryEvidence {
	if !bapeScope(ex.BrandID, binding.ApplicationID) || (a.Config.Mode != "test" && !a.shanghaiPortalConfigured()) ||
		binding.ExecutionID != ex.ID || binding.Report != "" || binding.Revision < 1 || binding.ExpiresAt == nil ||
		!strings.HasPrefix(res.ID, reviewStartPrefix) || res.Generation != 1 || !reviewResourceEligible(res, ex.BrandID, bapeToolkitApp) ||
		!archive && ex.EventRevision != 1 || ex.Fence < 1 || !validID(ex.LeaseID) || ex.LeaseExpiresAt == nil || ex.LeaseExpiresAt.IsZero() ||
		res.LastHeartbeat == nil || res.LastHeartbeat.IsZero() || res.LastHeartbeat.After(*ex.LeaseExpiresAt) || a.Config.HeartbeatSeconds <= 0 ||
		res.LastHeartbeat.After(now().Add(-time.Duration(a.Config.HeartbeatSeconds)*time.Second)) {
		return nil
	}
	var grants []reviewSessionGrant
	if lock(tx).Where("execution_id = ? OR resource_id = ?", ex.ID, res.ID).Limit(2).Find(&grants).Error != nil || len(grants) != 1 {
		return nil
	}
	g := grants[0]
	if g.EmployeeID != ex.EmployeeID || g.ResourceID != res.ID || g.ExecutionID != ex.ID || !validReviewSessionProof(g.Challenge) ||
		g.CredentialHash == nil || !validSHA256(*g.CredentialHash) || g.ExpiresAt.IsZero() || g.ExpiresAt.After(now()) || g.RedeemBy.IsZero() || g.RedeemBy.After(now()) {
		return nil
	}
	in, err := reviewAssignment(tx, g)
	if err != nil || !in.ChromeBapePrice || !in.validChromeScope() || in.ScheduledReviews || in.DueAt != "" {
		return nil
	}
	var browser string
	if archive {
		if !a.bapeArchiveIncident(g.TaskID, ex.ID) || !a.expiredBapeBrowser(tx, g, in, "0.2.10", original) {
			return nil
		}
		browser = original.identity()
	} else if _, err := a.reviewStartDevice(tx, g); err != nil {
		if !a.originalBapeBrowser(tx, g, in, original) {
			return nil
		}
		browser = original.identity()
	}
	eventHash := bapeStoppedEvents(lock(tx), ex, archive, false)
	if eventHash == "" {
		return nil
	}

	// The export intent must be durably registered before the merchant call.
	// guardBapeConfirmation prevents a later write from erasing it.
	scope := workspaceScope{service: binding.ServiceID, module: "P4", brand: ex.BrandID, app: bapeToolkitApp}
	row, ok := a.registeredPilotWorkspace(lock(tx).Session(&gorm.Session{}), ex.BrandID, scope.app, g.TaskID, ex.EmployeeID)
	if !ok || validateChromeDispatch(row.Payload, ex, &in) != nil || !registeredPilotOriginal(tx, scope, row) ||
		(archive && !bapePreArchiveWorkspace(row, ex)) || (!archive && !bapePreExportWorkspace(row, ex.ID)) {
		return nil
	}
	var doc bapeChromeDocument
	if json.Unmarshal([]byte(row.Payload), &doc) != nil || len(doc.Archive.Inputs.Files) != 1 {
		return nil
	}
	var files []string
	if lock(tx).Model(&FileRecord{}).Where("brand_id = ? AND module_id = ? AND application_id = ? AND task_id = ?", ex.BrandID, "P4", scope.app, g.TaskID).Limit(2).Pluck("id", &files).Error != nil ||
		len(files) != 1 || files[0] != doc.Archive.Inputs.Files[0].FileID {
		return nil
	}
	access := serviceArchiveAccess{principal: Principal{Kind: "service", Subject: binding.ServiceID}, receiptScope: reviewResultArchiveScope}
	if result, err := lookupServiceArchive(tx, access, files[0]); err != nil || result != nil {
		return nil
	}
	var receipts []IdempotencyRecord
	if lock(tx).Where("key_hash = ?", a.registeredClosureKey(ex, res)).Find(&receipts).Error != nil || len(receipts) != 0 {
		return nil
	}
	if ex.RecoveryRef == "" {
		// Upload intents have no task key. As in the existing recovery path,
		// an unresolved upload cannot be attributed safely.
		var uploads []FileUploadIntent
		var notices []TaskNotification
		var others []Execution
		if lock(tx).Limit(1).Find(&uploads).Error != nil || len(uploads) != 0 ||
			lock(tx).Where("execution_id = ?", ex.ID).Limit(1).Find(&notices).Error != nil || len(notices) != 0 ||
			lock(tx).Where("resource_id = ? AND id <> ?", res.ID, ex.ID).Limit(1).Find(&others).Error != nil || len(others) != 0 {
			return nil
		}
		if frozen, err := reviewWriteFrozen(tx, binding); err != nil || frozen {
			return nil
		}
	}
	return stoppedBapeEvidence(ex, res, binding, row, in, g, browser, eventHash, doc.Task.StandardSHA256)
}

func stoppedBapeEvidence(ex Execution, res Resource, binding serviceTaskBinding, row serviceTaskWorkspace, in reviewStart, g reviewSessionGrant, browser, eventHash, standard string) *bapeExpiryEvidence {
	return &bapeExpiryEvidence{OriginalBrowser: browser, Assignment: digest([]any{in, ex.EmployeeID, ex.AccountRef, res.ID, res.Generation, ex.LeaseID, ex.Fence, g.ExpiresAt.UTC(), ex.LeaseExpiresAt.UTC(), res.LastHeartbeat.UTC()}),
		Event: eventHash, Workspace: digest([]string{string(row.Payload), string(row.Summary)}), Standard: standard,
		BindingRevision: binding.Revision, WorkspaceRevision: row.Revision, ExecutionRevision: ex.Revision}
}

// The exported incident had one wait and resume. The workspace progress
// revision stayed at one, while execution reports advanced independently.
// Hash the whole ordered prefix at approval and recheck it through sign-off.
func bapeStoppedEvents(tx *gorm.DB, ex Execution, archive, closed bool) string {
	task := mapString(ex.Envelope, "task_id")
	prefix := ex.EventRevision
	if closed {
		prefix--
	}
	pinned := textHash(task+"/"+ex.ID) == bapeArchivePair
	if prefix != 1 && !(archive && prefix == 3) || pinned && archive && prefix != 3 {
		return ""
	}
	sender := digest([]any{ex.ResourceID, int64(1)})
	var events []ResourceEvent
	if tx.Where("execution_id = ? OR sender = ?", ex.ID, sender).Order("event_id").Limit(5).Find(&events).Error != nil || int64(len(events)) != ex.EventRevision {
		return ""
	}
	if closed {
		tail := events[prefix]
		if tail.Sender != sender || tail.ExecutionID != ex.ID || tail.EventID != bapeEventID(task, ex.EventRevision) || mapInt(tail.Report, "event_revision") != ex.EventRevision {
			return ""
		}
		events = events[:prefix]
	}
	if !validBapeHistory(events, ex, sender, archive, pinned) {
		return ""
	}
	if !archive {
		return digest(events[0])
	} // Preserve existing pre-export freeze receipts.
	return digest(events)
}

func bapeEventID(task string, rev int64) string { return task + "-" + strconv.FormatInt(rev, 10) }

func validBapeHistory(events []ResourceEvent, ex Execution, sender string, archive, pinned bool) bool {
	task := mapString(ex.Envelope, "task_id")
	if len(events) != 1 && !(archive && len(events) == 3) || pinned && archive && len(events) != 3 {
		return false
	}
	var previous int64
	seen := map[string]bool{}
	for i, event := range events {
		r, receipt := event.Report, event.Receipt
		rev, status := int64(i+1), "RUNNING"
		if i == 1 {
			status = "WAITING_FOR_USER"
		}
		if event.Sender != sender || event.ExecutionID != ex.ID || event.EventID != bapeEventID(task, rev) || event.ContentHash != digest(r) ||
			r["event_id"] != event.EventID || r["execution_id"] != ex.ID || r["task_id"] != task || r["status"] != status ||
			r["brand_id"] != ex.BrandID || r["application_id"] != bapeToolkitApp || r["lease_id"] != ex.LeaseID || mapInt(r, "fencing_token") != ex.Fence ||
			mapInt(r, "event_revision") != rev || mapInt(r, "progress") != 1 || r["result_ref"] != nil || r["error_code"] != nil ||
			receipt["event_id"] != event.EventID || receipt["dispatch_state"] != status || receipt["business_validation_required"] != false {
			return false
		}
		if archive {
			sequence := mapInt(receipt, "execution_revision")
			id := mapString(receipt, "receipt_id")
			if !validID(id) || seen[id] || receipt["lease_current"] != true || receipt["duplicate"] != false || receipt["closure_state"] != nil ||
				sequence <= previous || sequence >= ex.Revision || pinned && sequence != [3]int64{4, 115, 117}[i] {
				return false
			}
			previous, seen[id] = sequence, true
		}
	}
	return true
}

func bapePreExportWorkspace(row serviceTaskWorkspace, execution string) bool {
	if !bapeUncollected(row.Payload) {
		return false
	}
	fields := bapeWithoutOutput(row.Payload)
	for name := range fields {
		if strings.HasPrefix(name, "bape_") || strings.HasPrefix(name, "_chrome_bape_") || strings.HasPrefix(name, "progress_") && name != "progress_revision" || name == "no_export_proof" || name == "failure_reason" {
			return false
		}
	}
	var summary reviewCollectionPublic
	var public map[string]json.RawMessage
	if json.Unmarshal([]byte(row.Summary), &summary) != nil || json.Unmarshal([]byte(row.Summary), &public) != nil ||
		string(fields["execution_id"]) != string(mustJSON(execution)) || summary.ExecutionID != execution || !summary.ExportConfirmed ||
		string(fields["state"]) != `"QUEUED"` || summary.State != "QUEUED" || string(public["progress_revision"]) != "0" ||
		fields["progress_revision"] != nil && string(fields["progress_revision"]) != "0" {
		return false
	}
	c, r, a := summary.Collection, summary.ReviewResult, summary.FileArchive
	return summary.CaptureSHA256 == "" && summary.ExecutionFinishedAt == nil && summary.DeliveryFinishedAt == nil &&
		c != nil && c.State == "NOT_COLLECTED" && c.Complete == nil && c.RecordCount == nil && c.FileCount == nil &&
		r != nil && !r.Complete && r.Outcome == "UNKNOWN" && r.ResultSHA256 == "" && r.CaptureSHA256 == "" &&
		a != nil && a.State == "PENDING" && a.Output.State == "NOT_STAGED" && len(a.Output.Files) == 0
}
