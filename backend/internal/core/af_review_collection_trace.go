package core

import (
	"errors"
	"strconv"
	"time"
	"unicode"
	"unicode/utf8"

	"gorm.io/gorm"
)

const reviewTraceLimit = 20

func reviewTracePart(state string) map[string]any {
	return map[string]any{"source_state": state, "items": []map[string]any{}, "truncated": false}
}

// This is deliberately not a receipt detail reader. It publishes only proven
// online links; archived hashes cannot reconstruct an original operation ID.
func afReviewCollectionTrace(db *gorm.DB, scope workspaceScope, row serviceTaskWorkspace) map[string]any {
	out := map[string]any{"coverage": "CONFIRMED_ONLINE_LINKS_ONLY", "operation_receipts": reviewTracePart("NOT_CONNECTED"), "audit_events": reviewTracePart("NOT_CONNECTED")}
	trusted, err := trustedReviewCollectionRow(db, scope, row)
	if err != nil || !trusted {
		out["operation_receipts"], out["audit_events"] = reviewTracePart("UNAVAILABLE"), reviewTracePart("UNAVAILABLE")
		return out
	}
	var binding serviceTaskBinding
	if err := db.Take(&binding, "id = ?", bindingID(scope.service, row.TaskID)).Error; err != nil {
		out["operation_receipts"], out["audit_events"] = reviewTracePart("UNAVAILABLE"), reviewTracePart("UNAVAILABLE")
		return out
	}
	out["operation_receipts"] = reviewCollectionReceiptTrace(db, scope, row, binding.ExecutionID)
	out["audit_events"] = reviewCollectionAuditTrace(db, scope, row, binding)
	return out
}

func reviewCollectionReceiptTrace(db *gorm.DB, scope workspaceScope, row serviceTaskWorkspace, executionID string) map[string]any {
	missing, invalid := reviewTracePart("NOT_CONNECTED"), reviewTracePart("UNAVAILABLE")
	// Exact replay scopes can prove a pending/unknown operation belongs to the
	// trusted execution even before its committed result reference exists.
	named := db.Where("1 = 0")
	if executionID != "" {
		for pattern, route := range receiptRoutes {
			if pattern != "PUT /api/core/v1/me/executions/{execution_id}/display-name" && pattern != "POST /api/core/v1/me/executions/{execution_id}/notifications" && pattern != "POST /api/core/v1/me/executions/{execution_id}/notifications/retry" && pattern != "POST /api/core/v1/me/executions/{execution_id}/notifications/cancellations" {
				continue
			}
			named = named.Or("(operation_receipts.operation_type = ? AND EXISTS (SELECT 1 FROM operation_replay_keys k WHERE k.operation_id_hash = operation_receipts.operation_id_hash AND k.employee_id = operation_receipts.employee_id AND k.operation_type = operation_receipts.operation_type AND k.legacy_scope_hash = ? AND k.scope_hash = ?))", route.operationType, textHash(route.scope+":"+executionID), textHash(string(appendReceiptJCS(nil, []string{executionID}))))
		}
	}
	files := db.Where("operation_receipts.operation_type = ? AND operation_receipts.result_type = ? AND operation_receipts.result_brand_id = ? AND operation_receipts.result_module_id = ? AND operation_receipts.result_application_id = ? AND EXISTS (SELECT 1 FROM file_records f WHERE f.id = operation_receipts.result_id AND f.task_id = ? AND f.created_by = operation_receipts.employee_id AND f.brand_id = ? AND f.module_id = ? AND f.application_id = ?)", "file.upload", "file", scope.brand, scope.module, scope.app, row.TaskID, scope.brand, scope.module, scope.app)
	var receipts []OperationReceipt
	// No evidence, storage key, error detail, request body or credential is read.
	columns := "operation_receipts.operation_id_hash, operation_receipts.operation_id, operation_receipts.employee_id, operation_receipts.operation_type, operation_receipts.state, operation_receipts.acknowledgement_state, operation_receipts.created_at, operation_receipts.result_type, operation_receipts.result_id, operation_receipts.result_employee_id, operation_receipts.result_brand_id, operation_receipts.result_module_id, operation_receipts.result_application_id, operation_receipts.result_revision"
	err := db.Model(&OperationReceipt{}).Select(columns).Where("operation_receipts.employee_id = ?", row.EmployeeID).Where(named.Or(files)).Order("operation_receipts.created_at DESC, operation_receipts.operation_id DESC").Limit(reviewTraceLimit + 1).Find(&receipts).Error
	if err != nil {
		return invalid
	}
	items := []map[string]any{}
	for _, receipt := range receipts {
		id, valid := normalizeReceiptOperationID(receipt.OperationID)
		if !valid || id != receipt.OperationID || receipt.OperationIDHash != receiptOperationHash(id) || receipt.CreatedAt.IsZero() || !contains([]string{receiptPending, receiptUnknown, receiptCommitted, receiptNotApplied}, receipt.State) || !contains([]string{receiptUnacknowledged, receiptAcknowledged}, receipt.AcknowledgementState) {
			return invalid
		}
		ref := receiptResultReference(receipt)
		if receipt.State == receiptCommitted || ref.Type != "" || ref.ID != "" || ref.EmployeeID != "" || ref.BrandID != "" || ref.ModuleID != "" || ref.ApplicationID != "" || receipt.ResultRevision != nil {
			if ref.Type != receiptResultType(receipt.OperationType) || !validID(ref.ID) || ref.BrandID != scope.brand || ref.ModuleID != scope.module || ref.ApplicationID != scope.app || receipt.ResultRevision == nil || *receipt.ResultRevision < 1 {
				return invalid
			}
			switch ref.Type {
			case "execution-display-name":
				if ref.ID != executionID || ref.EmployeeID != row.EmployeeID {
					return invalid
				}
			case "task-notification":
				var count int64
				if ref.EmployeeID != row.EmployeeID || db.Model(&TaskNotification{}).Where("id = ? AND execution_id = ? AND employee_id = ?", ref.ID, executionID, row.EmployeeID).Count(&count).Error != nil || count != 1 {
					return invalid
				}
			case "file": // The exact owner/task/scope relationship was checked in SQL.
				if ref.EmployeeID != "" && ref.EmployeeID != row.EmployeeID {
					return invalid
				}
			default:
				return invalid
			}
		}
		items = append(items, map[string]any{"operation_id": id, "operation_type": receipt.OperationType, "state": receipt.State, "acknowledgement_state": receipt.AcknowledgementState})
	}
	if len(items) == 0 {
		return missing
	}
	truncated := len(items) > reviewTraceLimit
	if truncated {
		items = items[:reviewTraceLimit]
	}
	return map[string]any{"source_state": "AVAILABLE", "items": items, "truncated": truncated}
}

// Only extract the three exact linkage identifiers, never arbitrary audit
// details. A malformed JSON/query source is unavailable, not an empty success.
func reviewTraceJSON(db *gorm.DB, key string) string {
	if db.Dialector.Name() == "postgres" {
		return "(CAST(details AS jsonb)->>'" + key + "')"
	}
	return "json_extract(details, '$." + key + "')"
}

func reviewCollectionAuditTrace(db *gorm.DB, scope workspaceScope, row serviceTaskWorkspace, binding serviceTaskBinding) map[string]any {
	executionID := binding.ExecutionID
	missing, invalid := reviewTracePart("NOT_CONNECTED"), reviewTracePart("UNAVAILABLE")
	if db.Dialector.Name() != "sqlite" && db.Dialector.Name() != "postgres" {
		return invalid
	}
	eid, task, file := reviewTraceJSON(db, "execution_id"), reviewTraceJSON(db, "task_id"), reviewTraceJSON(db, "file_id")
	linked := db.Where(task+" = ? AND application_id = ?", row.TaskID, scope.app)
	if executionID != "" {
		linked = linked.Or(eid+" = ? AND (application_id = ? OR application_id = '')", executionID, scope.app)
	}
	// The ordinary file upload/download writers record file_id, not task
	// or execution IDs. Follow that exact FileRecord relationship while keeping
	// the audit owner/brand/source gate and the file's complete task scope.
	linked = linked.Or("action IN ? AND application_id = ? AND EXISTS (SELECT 1 FROM file_records f WHERE f.id = "+file+" AND f.task_id = ? AND f.created_by = ? AND f.brand_id = ? AND f.module_id = ? AND f.application_id = ?)", []string{"file.upload", "file.download"}, scope.app, row.TaskID, row.EmployeeID, scope.brand, scope.module, scope.app)
	// A system principal is not the employee. Bind its actions before pagination.
	systemActions := []string{"automation.schedule.dispatch", "automation.schedule.block"}
	const releaseAction = "automation.review_recovery.release"
	const browserAction = "automation.execution.browser"
	actors := db.Where("actor_id = ? AND action <> ?", row.EmployeeID, releaseAction)
	if executionID != "" {
		actors = actors.Or("actor_id = ? AND source = ? AND category = ? AND application_id = ? AND action IN ? AND "+eid+" = ? AND "+task+" = ? AND "+reviewTraceJSON(db, "employee_id")+" = ? AND "+reviewTraceJSON(db, "module_id")+" = ?",
			"ops-core", "ops-core", "MANAGEMENT", scope.app, append(systemActions, "automation.expiry"), executionID, row.TaskID, row.EmployeeID, scope.module)
		if anfActivityScope(scope.brand, scope.app) {
			actors = actors.Or("actor_id = ? AND source = ? AND category = ? AND application_id = ? AND action = ? AND "+eid+" = ? AND "+task+" = ? AND "+reviewTraceJSON(db, "employee_id")+" = ? AND "+reviewTraceJSON(db, "module_id")+" = ?",
				scope.service, "ops-p4-review", "MANAGEMENT", scope.app, browserAction, executionID, row.TaskID, row.EmployeeID, scope.module)
		}
		actors = actors.Or("action = ? AND source = ? AND category = ? AND application_id = ? AND "+eid+" = ?", releaseAction, "ops-core", "MANAGEMENT", scope.app, executionID)
	}
	type linkedAudit struct {
		Proof, ReleaseRevision                              *string
		ActorID                                             string
		ScheduleID                                          *string
		ID, Action, Status, ApplicationID, Source, Category string
		ModuleID, EmployeeID                                *string
		OccurredAt                                          time.Time
		ExecutionID, TaskID, FileID                         *string
	}
	var rows []linkedAudit
	query := db.Model(&AuditEvent{}).Select("id, action, status, application_id, source, category, actor_id, occurred_at, "+reviewTraceJSON(db, "proof_sha256")+" AS proof, "+reviewTraceJSON(db, "revision")+" AS release_revision, "+reviewTraceJSON(db, "schedule_id")+" AS schedule_id, "+reviewTraceJSON(db, "module_id")+" AS module_id, "+reviewTraceJSON(db, "employee_id")+" AS employee_id, "+eid+" AS execution_id, "+task+" AS task_id, "+file+" AS file_id").Where("brand_id = ? AND source IN ?", scope.brand, []string{"ops-core", "ops-p4-review"}).Where(actors).Where(linked)
	if err := query.Order("occurred_at DESC, id DESC").Limit(reviewTraceLimit + 1).Scan(&rows).Error; err != nil {
		return invalid
	}
	items := []map[string]any{}
	for _, event := range rows {
		// The assignment writers always have both IDs. Never use the legacy
		// execution-only fallback or an external business event for these links.
		system := contains(systemActions, event.Action)
		schedule := system || event.Action == "automation.schedule.cancel"
		systemExpiry := event.Action == "automation.expiry" && event.ActorID == "ops-core"
		if systemExpiry && event.Status != "partial" {
			return invalid
		}
		assignment := systemExpiry || schedule || contains([]string{"automation.review_start.approve", "automation.review_start.poll", "automation.review_session.approve", "automation.review_session.redeem", "automation.execution.claim"}, event.Action)
		if assignment && (event.Category != "MANAGEMENT" || event.Source != "ops-core" || event.ApplicationID != scope.app ||
			executionID == "" || event.ExecutionID == nil || event.TaskID == nil ||
			event.ModuleID == nil || *event.ModuleID != scope.module || event.EmployeeID == nil || *event.EmployeeID != row.EmployeeID) {
			return invalid
		}
		// Core authorized the administrator when it recorded the release.
		// Verify the original transition independently of subsequent role changes.
		release := event.Action == releaseAction
		if release {
			var ex Execution
			if event.Status != "success" || event.Proof == nil || !validSHA256(*event.Proof) || event.ReleaseRevision == nil ||
				event.EmployeeID != nil && *event.EmployeeID != row.EmployeeID || event.ModuleID != nil && *event.ModuleID != scope.module ||
				!validID(event.ActorID) || event.ActorID == "ops-core" ||
				db.Take(&ex, "id = ?", executionID).Error != nil || ex.Kind != "EMPLOYEE_AGENT" || !binding.matchesExecution(ex) ||
				!contains([]string{"FAILED", "CANCELLED"}, ex.State) || ex.ErrorCode != "REVIEW_INCOMPLETE" || ex.ClosureState != "RECEIVED" ||
				ex.RecoveryRef != *event.Proof || ex.Revision < 1 || strconv.FormatInt(ex.Revision, 10) != *event.ReleaseRevision {
				return invalid
			}
		}
		browser := event.Action == browserAction && event.Source == "ops-p4-review" && event.ActorID == scope.service &&
			event.Category == "MANAGEMENT" && event.ApplicationID == scope.app && anfActivityScope(scope.brand, scope.app) &&
			executionID != "" && event.ExecutionID != nil && event.TaskID != nil && event.ModuleID != nil && *event.ModuleID == scope.module &&
			event.EmployeeID != nil && *event.EmployeeID == row.EmployeeID
		if !reviewTraceAuditID(event.ID) || !browser && !release && !assignment && !contains([]string{"execute", "file.upload", "file.download", "execution.display-name.update", "task-notification.create", "task-notification.cancel", "task-notification.delivery", "task-notification.retry", "task-notification.ack", "automation.expiry", "automation.execution.submit", "automation.execution.cancel", "automation.execution.reconciled", "automation.lease.renew", "automation.execution.event", "automation.execution.closure", "automation.review_closure.register", "automation.review_closure.release"}, event.Action) || event.OccurredAt.IsZero() || !contains([]string{"success", "failed", "cancelled", "partial"}, event.Status) || event.ExecutionID != nil && *event.ExecutionID != executionID || event.TaskID != nil && *event.TaskID != row.TaskID {
			return invalid
		}
		if schedule || event.Action == "automation.execution.submit" && event.ScheduleID != nil {
			var count int64
			if system && event.ActorID != "ops-core" || !system && event.ActorID != row.EmployeeID ||
				event.ScheduleID == nil || !validID(*event.ScheduleID) || event.TaskID == nil || event.ExecutionID == nil ||
				db.Model(&reviewSchedule{}).Where("id = ? AND execution_id = ? AND task_id = ? AND employee_id = ? AND brand_id = ? AND application_id = ?", *event.ScheduleID, executionID, row.TaskID, row.EmployeeID, scope.brand, scope.app).Count(&count).Error != nil || count != 1 {
				return invalid
			}
		}
		if event.Action == "file.upload" || event.Action == "file.download" {
			var count int64
			if event.FileID == nil || !validID(*event.FileID) || db.Model(&FileRecord{}).Where("id = ? AND task_id = ? AND created_by = ? AND brand_id = ? AND module_id = ? AND application_id = ?", *event.FileID, row.TaskID, row.EmployeeID, scope.brand, scope.module, scope.app).Count(&count).Error != nil || count != 1 {
				return invalid
			}
		}
		// AuditEvent.ID is the existing globally unique receipt_id; EventID is
		// unique only together with Source and must not identify this UI row.
		items = append(items, map[string]any{"event_id": event.ID, "action": event.Action, "occurred_at": event.OccurredAt.UTC().Format(time.RFC3339Nano), "outcome": event.Status})
	}
	if len(items) == 0 {
		return missing
	}
	truncated := len(items) > reviewTraceLimit
	if truncated {
		items = items[:reviewTraceLimit]
	}
	return map[string]any{"source_state": "AVAILABLE", "items": items, "truncated": truncated}
}

func reviewTraceAuditID(value string) bool {
	if len(value) < 1 || len(value) > 128 {
		return false
	}
	for _, r := range value {
		if !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '_' || r == '-') {
			return false
		}
	}
	return true
}

func reviewCollectionEmployeeName(db *gorm.DB, id string) (string, error) {
	var employee Employee
	if err := db.Select("name").Take(&employee, "id = ?", id).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return "", nil
		}
		return "", err
	}
	if !utf8.ValidString(employee.Name) || !checkName(employee.Name) {
		return "", nil
	}
	for _, r := range employee.Name {
		if unicode.IsControl(r) {
			return "", nil
		}
	}
	return employee.Name, nil
}
