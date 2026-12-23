package core

import (
	"encoding/json"
	"errors"
	"strings"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/logger"
)

var (
	errSITHistoryRead      = errors.New("SIT_HISTORY_READ")
	errSITHistoryUpload    = errors.New("SIT_HISTORY_UPLOAD")
	errSITHistoryOperation = errors.New("SIT_HISTORY_OPERATION")
	errSITHistoryNotify    = errors.New("SIT_HISTORY_NOTIFICATION")
	errSITHistoryExecution = errors.New("SIT_HISTORY_EXECUTION")
	errSITHistoryUnknown   = errors.New("SIT_HISTORY_UNKNOWN")
	errSITHistoryBinding   = errors.New("SIT_HISTORY_BINDING")
	errSITHistoryGrant     = errors.New("SIT_HISTORY_GRANT")
	errSITHistoryResource  = errors.New("SIT_HISTORY_RESOURCE")
	errSITHistoryFreeze    = errors.New("SIT_HISTORY_FREEZE")
)

// The caller holds the deployment and write-table locks through commit.
// This check never resolves an outcome, acknowledges a receipt or releases a fence.
func sitHistoryIdle(tx *gorm.DB, at time.Time) error {
	if tx == nil || at.IsZero() {
		return errSITHistoryRead
	}
	tx = tx.Session(&gorm.Session{Logger: logger.Discard})
	waiting := []string{"QUEUED", "SCHEDULED"}
	allowed := []string{"QUEUED", "SCHEDULED", "EXECUTION_COMPLETED", "FAILED", "CANCELLED", "EXPIRED", "OUTCOME_UNKNOWN"}
	// A worker can still send closure evidence after reporting a terminal state.
	unclosed := tx.Model(&Execution{}).Where("state <> ? AND (state IN ? OR COALESCE(closure_state, '') <> ?)", "OUTCOME_UNKNOWN", waiting, "RECEIVED")
	for _, check := range []struct {
		query *gorm.DB
		err   error
	}{
		{tx.Model(&FileUploadIntent{}), errSITHistoryUpload},
		{tx.Model(&TaskNotification{}).Where("status = ?", "CLAIMED"), errSITHistoryNotify},
		{tx.Model(&OperationReceipt{}).Where("state NOT IN ?", []string{receiptCommitted, receiptNotApplied}), errSITHistoryOperation},
		{tx.Model(&Execution{}).Where("state IS NULL OR state NOT IN ? OR closure_state = ?", allowed, "CLEANUP_PENDING"), errSITHistoryExecution},
		{tx.Model(&Execution{}).Where("state IN ? AND (resource_id <> '' OR lease_id <> '' OR lease_expires_at IS NOT NULL OR fence <> 0)", waiting), errSITHistoryExecution},
		{unclosed.Session(&gorm.Session{}).Where("lease_expires_at >= ?", at), errSITHistoryExecution},
		{tx.Model(&Resource{}).Where("state = ?", "BUSY"), errSITHistoryResource},
		{tx.Model(&reviewSessionGrant{}).Where("execution_id IN (?) AND expires_at > ? AND (credential_hash IS NOT NULL OR redeem_by > ?)",
			unclosed.Session(&gorm.Session{}).Select("id"), at, at), errSITHistoryGrant},
	} {
		var hit int
		if check.query.Select("1").Limit(1).Find(&hit).Error != nil {
			return errSITHistoryRead
		}
		if hit != 0 {
			return check.err
		}
	}

	// Committed receipts keep the employee gate until the user acknowledges them.
	var gates []OperationEmployeeGate
	if tx.Where("operation_id_hash IS NOT NULL OR lease_expires_at IS NOT NULL").Find(&gates).Error != nil {
		return errSITHistoryRead
	}
	for _, g := range gates {
		var r OperationReceipt
		if g.OperationIDHash == nil || g.LeaseExpiresAt != nil ||
			tx.Select("operation_id_hash, employee_id, generation, state, acknowledgement_state").
				Take(&r, "operation_id_hash = ?", *g.OperationIDHash).Error != nil ||
			!gateOwnsReceipt(g, r) || r.State != receiptCommitted || r.AcknowledgementState != receiptUnacknowledged {
			return errSITHistoryOperation
		}
	}

	var unknown []Execution
	if tx.Where("state = ?", "OUTCOME_UNKNOWN").Order("id").Find(&unknown).Error != nil {
		return errSITHistoryRead
	}
	for _, x := range unknown {
		if err := sitHistoryUnknown(tx, x, at); err != nil {
			return err
		}
	}
	return sitHistoryFreezes(tx, at)
}

func sitHistoryBinding(tx *gorm.DB, x Execution) (serviceTaskBinding, bool) {
	var rows []serviceTaskBinding
	if tx.Where("execution_id = ?", x.ID).Limit(2).Find(&rows).Error != nil || len(rows) != 1 {
		return serviceTaskBinding{}, false
	}
	b := rows[0]
	return b, b.ServiceID != "" && b.ID == bindingID(b.ServiceID, b.TaskID) && b.Report == "" &&
		b.matchesExecution(x)
}

func (b serviceTaskBinding) sitHistoryInactive(at time.Time) bool {
	return b.Revoked || b.ExpiresAt != nil && !b.ExpiresAt.IsZero() && b.ExpiresAt.Before(at)
}

func sitHistoryUnknown(tx *gorm.DB, x Execution, at time.Time) error {
	task, app := mapString(x.Envelope, "task_id"), mapString(x.Envelope, "application_id")
	// A quarantined one-off session cannot run again once its grant and lease
	// have expired. The task and its service binding can outlive that session.
	stopped := x.ClosureState == "" && x.ErrorCode == "LEASE_EXPIRED" && strings.HasPrefix(x.ResourceID, reviewStartPrefix)
	if x.Kind != "EMPLOYEE_AGENT" || x.SourceApplication != "ops-p4-review" ||
		mapString(x.Envelope, "task_type") != "review" || !validID(task) || !validID(app) || !validID(x.BrandID) ||
		!validID(x.ID) || !validID(x.ResourceID) || !validID(x.EmployeeID) || !validID(x.LeaseID) || x.Fence < 1 ||
		x.Revision < 1 || x.ResultRef != "" || x.RecoveryRef != "" || x.LeaseExpiresAt == nil ||
		x.LeaseExpiresAt.IsZero() || !x.LeaseExpiresAt.Before(at) || x.ExpiresAt.IsZero() ||
		!stopped && (x.ClosureState != "REVIEW_REQUIRED" || !x.ExpiresAt.Before(at)) {
		return errSITHistoryUnknown
	}
	if stopped {
		var held AccountLock
		if x.AccountRef == "" || tx.Take(&held, "account_ref = ?", x.AccountRef).Error != nil ||
			held.ExecutionID != x.ID || held.Fence != x.Fence {
			return errSITHistoryUnknown
		}
	}
	b, ok := sitHistoryBinding(tx, x)
	if !ok || !b.sitHistoryInactive(at) && (!stopped || b.Revision < 1 || b.ExpiresAt == nil || b.ExpiresAt.IsZero()) {
		return errSITHistoryBinding
	}
	if stopped && !sitStoppedWorkspaceIdle(tx, b, x, at) {
		return errSITHistoryOperation
	}

	// Each approval can allocate its own temporary resource. Only the grant
	// for the claimed resource must have been redeemed. Never read credentials.
	var grants []struct {
		EmployeeID, BrandID, ApplicationID, TaskID, ResourceID string
		RedeemBy, ExpiresAt                                    time.Time
		Redeemed                                               bool
	}
	if tx.Model(&reviewSessionGrant{}).Select("employee_id, brand_id, application_id, task_id, resource_id, redeem_by, expires_at, credential_hash IS NOT NULL AS redeemed").
		Where("execution_id = ?", x.ID).Order("resource_id").Find(&grants).Error != nil {
		return errSITHistoryRead
	}
	claimed := false
	for _, g := range grants {
		if g.EmployeeID != x.EmployeeID || g.BrandID != x.BrandID || g.ApplicationID != app || g.TaskID != task ||
			!validID(g.ResourceID) || g.ExpiresAt.IsZero() || !g.ExpiresAt.Before(at) ||
			g.RedeemBy.IsZero() || !g.RedeemBy.Before(at) || g.RedeemBy.After(g.ExpiresAt) {
			return errSITHistoryGrant
		}
		final := g.ResourceID == x.ResourceID
		if final && g.Redeemed {
			claimed = true
		}
		var n int64
		if tx.Model(&reviewSessionGrant{}).Where("resource_id = ? AND execution_id <> ?", g.ResourceID, x.ID).Count(&n).Error != nil || n != 0 ||
			tx.Model(&Execution{}).Where("resource_id = ? AND id <> ? AND COALESCE(closure_state, '') <> ?", g.ResourceID, x.ID, "RECEIVED").Count(&n).Error != nil || n != 0 {
			return errSITHistoryResource
		}
		var r Resource
		result := tx.Where("id = ?", g.ResourceID).Limit(1).Find(&r)
		if result.Error != nil {
			return errSITHistoryRead
		}
		if !final && !g.Redeemed && result.RowsAffected == 0 {
			continue
		}
		if result.RowsAffected != 1 || r.EmployeeID != x.EmployeeID || r.OwnerSubject != x.EmployeeID || r.Kind != x.Kind || r.Generation != 1 ||
			(r.LastHeartbeat != nil && (r.LastHeartbeat.IsZero() || !r.LastHeartbeat.Before(at.Add(-reviewSessionApprovalTTL)))) {
			return errSITHistoryResource
		}
		isolated := contains([]string{"QUARANTINED", "OFFLINE", "REVOKED"}, r.State)
		if stopped && final && (r.State != "QUARANTINED" || r.LastHeartbeat == nil || r.LastHeartbeat.After(*x.LeaseExpiresAt) ||
			!contains(r.Capabilities, "p4-session") || !reviewResourceEligible(r, x.BrandID, app)) {
			return errSITHistoryResource
		}
		if final && (r.LastHeartbeat == nil || !isolated) || !final && !isolated && !reviewResourceMatches(r, reviewSessionGrant{EmployeeID: x.EmployeeID}) {
			return errSITHistoryResource
		}
	}
	if !claimed {
		return errSITHistoryGrant
	}
	return nil
}

// A pending upload or archive can outlive the file service's upload intent.
// Read the locked workspace without accepting or resolving any outcome.
func sitStoppedWorkspaceIdle(tx *gorm.DB, b serviceTaskBinding, ex Execution, at time.Time) bool {
	scope := workspaceScope{service: b.ServiceID, module: b.ModuleID, brand: b.BrandID, app: b.ApplicationID}
	var row serviceTaskWorkspace
	if tx.Take(&row, "task_key = ?", scope.key("task", b.TaskID)).Error != nil ||
		row.TaskID != b.TaskID || row.EmployeeID != b.EmployeeID || row.Revision < 1 ||
		row.EmployeeScope != scope.key("employee", b.EmployeeID) || row.OwnerKey != scope.key("request", b.EmployeeID, row.IdempotencyKey) ||
		!registeredPilotMatches(row.Summary, row.Payload, scope, b.TaskID, b.EmployeeID) {
		return false
	}
	if !bapeScope(b.BrandID, b.ApplicationID) {
		return false
	}
	if textHash(b.TaskID+"/"+ex.ID) == bapeArchivePair {
		return sitBapeArchiveIdle(tx, scope, row, ex, at)
	}
	return bapePreExportWorkspace(row, b.ExecutionID)
}

// Only the pinned Shanghai job can have a registered export with no upload.
// The source transition holds the execution, task and receipt locks. Only
// the consumed, expired first approval may cross with unchanged evidence.
func sitBapeArchiveIdle(tx *gorm.DB, scope workspaceScope, row serviceTaskWorkspace, ex Execution, at time.Time) bool {
	if ex.LeaseExpiresAt == nil || !bapePreArchiveWorkspace(row, ex) || !registeredPilotOriginal(tx, scope, row) {
		return false
	}
	g := reviewSessionGrant{TaskID: row.TaskID, EmployeeID: row.EmployeeID, BrandID: scope.brand, ApplicationID: scope.app, ExecutionID: ex.ID, ResourceID: ex.ResourceID}
	in, err := reviewAssignment(tx, g)
	if err != nil || !in.ChromeBapePrice || in.ScheduledReviews || in.DueAt != "" || validateChromeDispatch(row.Payload, ex, &in) != nil {
		return false
	}
	events := bapeStoppedEvents(tx, ex, true, false)
	previous, err := readBapeArchive(tx, ex.ID)
	if events == "" || err != nil || previous == nil && textHash(row.TaskID+"/"+ex.ID) == bapeArchivePair {
		return false
	}
	if previous != nil {
		var res Resource
		var original bapeOriginalBrowser
		var doc bapeChromeDocument
		var grants []reviewSessionGrant
		b, ok := sitHistoryBinding(tx, ex)
		if !ok || b.TaskID != row.TaskID || b.EmployeeID != row.EmployeeID || b.ServiceID != scope.service ||
			tx.Take(&res, "id = ?", ex.ResourceID).Error != nil || res.State != "QUARANTINED" || res.LastHeartbeat == nil ||
			tx.Where("execution_id = ? OR resource_id = ?", ex.ID, ex.ResourceID).Limit(2).Find(&grants).Error != nil || len(grants) != 1 ||
			grants[0].ResourceID != g.ResourceID || grants[0].ExecutionID != g.ExecutionID || grants[0].TaskID != g.TaskID ||
			grants[0].EmployeeID != g.EmployeeID || grants[0].BrandID != g.BrandID || grants[0].ApplicationID != g.ApplicationID ||
			!readExpiredBapeBrowser(tx, grants[0], in, "0.2.10", &original) || json.Unmarshal([]byte(row.Payload), &doc) != nil {
			return false
		}
		e := stoppedBapeEvidence(ex, res, b, row, in, original.grant, original.identity(), events, doc.Task.StandardSHA256)
		if !stoppedBapeArchive(tx, at, ex, res, b, original, *e, *previous) {
			return false
		}
	}
	key := digest([]any{"service", scope.service, reviewClosureScope, reviewClosureKey(ex, Resource{ID: ex.ResourceID, Generation: 1})})
	var n int64
	return tx.Model(&IdempotencyRecord{}).Where("key_hash IN ?", []string{key, snapshotKey(ex.ID), reviewSourceKeyFor(reviewFreezeWriteScope, ex.ID)}).Count(&n).Error == nil && n == 0 &&
		tx.Model(&TaskNotification{}).Where("execution_id = ?", ex.ID).Count(&n).Error == nil && n == 0 &&
		tx.Model(&FileRecord{}).Where("task_id = ? AND brand_id = ? AND module_id = ? AND application_id = ?", row.TaskID, scope.brand, scope.module, scope.app).Count(&n).Error == nil && n == 1
}

func sitHistoryFreezes(tx *gorm.DB, at time.Time) error {
	var events []AuditEvent
	if tx.Where("action = ?", "automation.review_recovery.freeze").Order("id").Find(&events).Error != nil {
		return errSITHistoryRead
	}
	seen := make(map[string]bool)
	for _, event := range events {
		id := mapString(event.Details, "execution_id")
		var x Execution
		if !validID(id) || seen[id] || event.Status != "success" ||
			tx.Take(&x, "id = ?", id).Error != nil || event.BrandID != x.BrandID || event.ApplicationID != mapString(x.Envelope, "application_id") ||
			x.State != "FAILED" || x.ClosureState != "RECEIVED" || x.ErrorCode != recoveryIncomplete || !validSHA256(x.RecoveryRef) ||
			x.Revision < 2 || event.Details["revision"] != float64(x.Revision-1) {
			return errSITHistoryFreeze
		}
		seen[id] = true
		b, ok := sitHistoryBinding(tx, x)
		if !ok || !b.sitHistoryInactive(at) {
			return errSITHistoryFreeze
		}
		frozen, err := reviewWriteFrozen(tx, b)
		if err != nil || !frozen {
			return errSITHistoryFreeze
		}
	}
	return nil
}
