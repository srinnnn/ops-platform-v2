package core

import (
	"time"

	"gorm.io/gorm"
)

// Published archive facts contain no local references, errors, paths or names.
type reviewCollectionArchiveFile struct {
	FileID string `json:"file_id"`
	SHA256 string `json:"sha256"`
}
type reviewCollectionArchivePhase struct {
	State string                        `json:"state"`
	Files []reviewCollectionArchiveFile `json:"files"`
}
type reviewCollectionArchive struct {
	State  string                       `json:"state"`
	Inputs reviewCollectionArchivePhase `json:"inputs"`
	Output reviewCollectionArchivePhase `json:"output"`
}

func verifyReviewArchive(db *gorm.DB, s workspaceScope, item *reviewCollectionItem) error {
	if item.FileArchive == nil {
		return nil
	}
	trusted := item.BindingState == "BOUND" && item.SourceState == "AVAILABLE"
	// Rapido coupon revisions can still be pending with both previous phases verified.
	verified := trusted && item.FileArchive.State == "VERIFIED"
	seen := map[string]bool{}
	for _, phase := range []*reviewCollectionArchivePhase{&item.FileArchive.Inputs, &item.FileArchive.Output} {
		valid := trusted && phase.State == "VERIFIED" && len(phase.Files) > 0
		for _, f := range phase.Files {
			if seen[f.FileID] || !validID(f.FileID) || !validSHA256(f.SHA256) {
				valid = false
				continue
			}
			seen[f.FileID] = true
			var count int64
			if err := db.Model(&FileRecord{}).Where("id = ? AND task_id = ? AND created_by = ? AND brand_id = ? AND module_id = ? AND application_id = ? AND sha256 = ?", f.FileID, item.TaskID, item.EmployeeID, s.brand, s.module, s.app, f.SHA256).Count(&count).Error; err != nil {
				return err
			}
			if count != 1 {
				valid = false
			}
		}
		if !valid {
			phase.State = "UNKNOWN"
			phase.Files = []reviewCollectionArchiveFile{}
		}
		verified = verified && valid
	}
	if verified {
		item.FileArchive.State = "VERIFIED"
	} else {
		item.FileArchive.State = "PENDING"
	}
	return nil
}
func reviewCollectionTracePart(state string) map[string]any {
	return map[string]any{"source_state": state, "items": []map[string]any{}, "truncated": false}
}
func reviewCollectionJSONField(db *gorm.DB, key string) string {
	switch db.Dialector.Name() {
	case "postgres":
		return "(CAST(details AS jsonb)->>'" + key + "')"
	case "mysql":
		return "JSON_UNQUOTE(JSON_EXTRACT(details, '$." + key + "'))"
	default:
		return "json_extract(details, '$." + key + "')"
	}
}

// System audit rows have no employee actor. Only follow an execution already
// verified against this binding. Scheduled actions also require the actual plan.
func reviewSystemAuditLink(db *gorm.DB, s workspaceScope, item reviewCollectionItem, execution string) *gorm.DB {
	task, eid := reviewCollectionJSONField(db, "task_id"), reviewCollectionJSONField(db, "execution_id")
	owner, module := reviewCollectionJSONField(db, "employee_id"), reviewCollectionJSONField(db, "module_id")
	actions := db.Where("action = ? AND status = ?", "automation.expiry", "partial")
	if db.Migrator().HasTable(&reviewSchedule{}) {
		plan := db.Model(&reviewSchedule{}).Select("id").Where("task_id = ? AND execution_id = ? AND employee_id = ? AND brand_id = ? AND application_id = ?", item.TaskID, execution, item.EmployeeID, s.brand, s.app)
		sid := reviewCollectionJSONField(db, "schedule_id")
		actions = actions.Or("action = ? AND status = ? AND "+sid+" IN (?)", "automation.schedule.dispatch", "success", plan.Session(&gorm.Session{}).Where("status = ?", "DISPATCHED")).
			Or("action = ? AND status = ? AND "+sid+" IN (?)", "automation.schedule.block", "failed", plan.Session(&gorm.Session{}).Where("status = ?", "BLOCKED"))
	}
	return db.Where("actor_id = ? AND source = ? AND category = ?", "ops-core", "ops-core", "MANAGEMENT").
		Where(task+" = ? AND "+eid+" = ? AND "+owner+" = ? AND "+module+" = ?", item.TaskID, execution, item.EmployeeID, s.module).Where(actions)
}

func reviewCollectionTrace(db *gorm.DB, s workspaceScope, item reviewCollectionItem, execution string) map[string]any {
	out := map[string]any{"coverage": "CONFIRMED_ONLINE_LINKS_ONLY", "operation_receipts": reviewCollectionTracePart("NOT_CONNECTED"), "audit_events": reviewCollectionTracePart("NOT_CONNECTED")}
	if item.BindingState != "BOUND" || item.SourceState != "AVAILABLE" {
		return out
	}
	// Committed ordinary uploads have a real FileRecord reference. Service archive
	// hashes cannot reconstruct operation receipts, so absence remains NOT_CONNECTED.
	var receipts []OperationReceipt
	err := db.Select("operation_id, operation_id_hash, operation_type, state, created_at").Where("employee_id = ? AND operation_type = ? AND result_type = ? AND result_brand_id = ? AND result_module_id = ? AND result_application_id = ? AND EXISTS (SELECT 1 FROM file_records f WHERE f.id = operation_receipts.result_id AND f.task_id = ? AND f.created_by = ? AND f.brand_id = ? AND f.module_id = ? AND f.application_id = ?)", item.EmployeeID, "file.upload", "file", s.brand, s.module, s.app, item.TaskID, item.EmployeeID, s.brand, s.module, s.app).Order("created_at DESC, operation_id DESC").Limit(21).Find(&receipts).Error
	if err != nil {
		out["operation_receipts"] = reviewCollectionTracePart("UNAVAILABLE")
	} else if len(receipts) > 0 {
		rows := []map[string]any{}
		valid := true
		for _, receipt := range receipts {
			id, ok := normalizeReceiptOperationID(receipt.OperationID)
			if !ok || id != receipt.OperationID || receipt.OperationIDHash != receiptOperationHash(id) || receipt.CreatedAt.IsZero() || !contains([]string{receiptPending, receiptUnknown, receiptCommitted, receiptNotApplied}, receipt.State) {
				valid = false
				break
			}
			rows = append(rows, map[string]any{"operation_id": id, "operation_type": receipt.OperationType, "state": receipt.State, "created_at": receipt.CreatedAt})
		}
		if !valid {
			out["operation_receipts"] = reviewCollectionTracePart("UNAVAILABLE")
		} else {
			truncated := len(rows) > 20
			if truncated {
				rows = rows[:20]
			}
			out["operation_receipts"] = map[string]any{"source_state": "AVAILABLE", "items": rows, "truncated": truncated}
		}
	}
	task, eid, fid := reviewCollectionJSONField(db, "task_id"), reviewCollectionJSONField(db, "execution_id"), reviewCollectionJSONField(db, "file_id")
	linked := db.Where(task+" = ?", item.TaskID)
	if execution != "" {
		linked = linked.Or(eid+" = ?", execution)
	}
	linked = linked.Or("action IN ? AND EXISTS (SELECT 1 FROM file_records f WHERE f.id = "+fid+" AND f.task_id = ? AND f.created_by = ? AND f.brand_id = ? AND f.module_id = ? AND f.application_id = ?)", []string{"file.upload", "file.download"}, item.TaskID, item.EmployeeID, s.brand, s.module, s.app)
	type event struct {
		ID, Action, Status  string
		OccurredAt          time.Time
		TaskID, ExecutionID *string
	}
	var events []event
	visible := db.Where("actor_id = ? AND source IN ? AND action NOT IN ?", item.EmployeeID, []string{"ops-core", "ops-p4-review"}, []string{"automation.schedule.dispatch", "automation.schedule.block"}).Where(linked)
	if execution != "" {
		visible = visible.Or(reviewSystemAuditLink(db, s, item, execution))
	}
	err = db.Model(&AuditEvent{}).Select("id, action, status, occurred_at, "+task+" AS task_id, "+eid+" AS execution_id").Where("brand_id = ? AND application_id = ?", s.brand, s.app).Where(visible).Order("occurred_at DESC, id DESC").Limit(21).Scan(&events).Error
	if err != nil {
		out["audit_events"] = reviewCollectionTracePart("UNAVAILABLE")
	} else if len(events) > 0 {
		rows := []map[string]any{}
		valid := true
		for _, event := range events {
			if !validID(event.ID) || !validID(event.Action) || event.OccurredAt.IsZero() || !contains([]string{"success", "failed", "cancelled", "partial"}, event.Status) || event.TaskID != nil && *event.TaskID != item.TaskID || event.ExecutionID != nil && *event.ExecutionID != execution {
				valid = false
				break
			}
			rows = append(rows, map[string]any{"event_id": event.ID, "action": event.Action, "outcome": event.Status, "occurred_at": event.OccurredAt})
		}
		if !valid {
			out["audit_events"] = reviewCollectionTracePart("UNAVAILABLE")
		} else {
			truncated := len(rows) > 20
			if truncated {
				rows = rows[:20]
			}
			out["audit_events"] = map[string]any{"source_state": "AVAILABLE", "items": rows, "truncated": truncated}
		}
	}
	return out
}
