package core

import (
	"database/sql"
	"errors"
	"net/http"

	"gorm.io/gorm"
)

type employeeTaskEvidence struct {
	SourceState   string               `json:"source_state"`
	BusinessState string               `json:"business_state"`
	EvidenceRef   *string              `json:"evidence_ref"`
	Receipt       *employeeTaskReceipt `json:"receipt"`
}
type employeeTaskReceipt struct {
	ID    string `json:"operation_id"`
	State string `json:"state"`
}

func (a *App) platformTaskDetail(db *gorm.DB, r *http.Request, p Principal) (any, error) {
	if p.Kind != "employee" {
		return nil, fail("PERMISSION_DENIED", 403)
	}
	id := r.PathValue("execution_id")
	if !validID(id) || r.URL.RawQuery != "" {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	ctx, cancel := auditQueryContext(r)
	defer cancel()
	db = db.WithContext(ctx)
	var ex Execution
	if err := db.Select("id,employee_id,brand_id,source_application,state,created_at,error_code,envelope,kind,expires_at,resource_id,lease_id,fence").Take(&ex, "id=? AND employee_id=?", id, p.EmployeeID).Error; err != nil {
		return nil, authorizationLookup(err, "RESOURCE_NOT_FOUND", 404)
	}
	task := platformTask{ID: ex.ID, ExecutionDevice: platformReviewDevice(ex), Brand: ex.BrandID, App: mapString(ex.Envelope, "application_id"), State: platformExecutionState(ex, now()), Created: ex.CreatedAt, moduleID: serviceModules[ex.SourceApplication], Task: mapString(ex.Envelope, "task_id")}
	if !validID(task.Brand) || !validID(task.App) || !checkModule(task.moduleID) {
		return nil, fail("RESOURCE_NOT_FOUND", 404)
	}
	if !validID(task.Task) {
		task.Task = ""
	}
	verify := func() error {
		_, canRead := a.platformTaskAccess(db, p)
		ok, err := canRead(ex, task)
		if err != nil {
			return err
		}
		if !ok {
			return fail("RESOURCE_NOT_FOUND", 404)
		}
		return nil
	}
	if err := verify(); err != nil {
		return nil, err
	}
	expired, err := expiredCouponPickups(db, []Execution{ex}, now())
	if err != nil {
		return nil, err
	}
	if expired[ex.ID] {
		task.State = "EXPIRED"
	}
	names, err := readExecutionDisplayNames(db, []string{ex.ID})
	if err != nil {
		return nil, err
	}
	if task.State == "CANCELLED" && task.moduleID == "P4" {
		items := []platformTask{task}
		if err := readPlatformScheduleTimes(db, p.EmployeeID, items); err != nil {
			return nil, err
		}
		task = items[0]
	}
	task.DisplayName = names[ex.ID].DisplayName
	var code *string
	switch ex.ErrorCode {
	case "LEASE_EXPIRED", "RESOURCE_REVOKED", "EXECUTION_EXPIRED", "HEARTBEAT_EXPIRED":
		code = &ex.ErrorCode
	}
	evidence := employeeTaskEvidence{SourceState: "NOT_CONNECTED", BusinessState: "UNKNOWN"}
	if a.Config.EmployeeTaskEvidenceView {
		err := db.Transaction(func(tx *gorm.DB) error {
			var readErr error
			evidence, readErr = a.readEmployeeTaskEvidence(tx, p.EmployeeID, task)
			return readErr
		}, &sql.TxOptions{ReadOnly: true})
		if err != nil {
			evidence = employeeTaskEvidence{SourceState: "UNAVAILABLE", BusinessState: "UNKNOWN"}
		}
		if err := verify(); err != nil {
			return nil, err
		}
	}
	return Result{Status: 200, Headers: map[string]string{"Cache-Control": "no-store"}, Body: struct {
		platformTask
		ModuleID  string  `json:"module_id"`
		ErrorCode *string `json:"error_code"`
		employeeTaskEvidence
	}{task, task.moduleID, code, evidence}}, nil
}

func (a *App) readEmployeeTaskEvidence(db *gorm.DB, owner string, t platformTask) (employeeTaskEvidence, error) {
	missing := employeeTaskEvidence{SourceState: "NOT_CONNECTED", BusinessState: "UNKNOWN"}
	invalid := employeeTaskEvidence{SourceState: "UNAVAILABLE", BusinessState: "UNKNOWN"}
	if db.Dialector.Name() != "postgres" {
		return invalid, errors.New("employee task evidence requires PostgreSQL")
	}
	rows, err := db.Raw(`SELECT business_state,evidence_ref,operation_id FROM public.ops_employee_task_evidence
	WHERE employee_id=? AND brand_id=? AND module_id=? AND application_id=? AND execution_id=? AND task_id=? LIMIT 2`, owner, t.Brand, t.moduleID, t.App, t.ID, t.Task).Rows()
	if err != nil {
		return invalid, err
	}
	defer rows.Close()
	if !rows.Next() {
		return missing, rows.Err()
	}
	var state, ref, operation *string
	if err := rows.Scan(&state, &ref, &operation); err != nil {
		return invalid, err
	}
	if rows.Next() {
		return invalid, nil
	}
	if err := rows.Err(); err != nil {
		return invalid, err
	}
	if state == nil || (*state != "UNKNOWN" && *state != "COMPLETED" && *state != "FAILED") || (ref != nil && !validID(*ref)) || (*state != "UNKNOWN" && ref == nil) {
		return invalid, nil
	}
	result := employeeTaskEvidence{SourceState: "AVAILABLE", BusinessState: *state, EvidenceRef: ref}
	if operation == nil || !a.Config.OperationReceipts {
		return result, nil
	}
	id, valid := normalizeReceiptOperationID(*operation)
	if !valid {
		return invalid, nil
	}
	var receipt OperationReceipt
	err = db.Select("operation_id,state").Take(&receipt, "employee_id=? AND operation_id=? AND operation_id_hash=?", owner, id, receiptOperationHash(id)).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return result, nil
	}
	if err != nil {
		return invalid, err
	}
	switch receipt.State {
	case receiptPending, receiptCommitted, receiptUnknown, receiptNotApplied:
		result.Receipt = &employeeTaskReceipt{id, receipt.State}
	default:
		return invalid, nil
	}
	return result, nil
}
