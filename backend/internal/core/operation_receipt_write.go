package core

import (
	"context"
	"errors"
	"math"
	"net/http"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

type coreHandler func(*gorm.DB, *http.Request, Principal) (any, error)

func (a *App) protectedManagementOperation(w http.ResponseWriter, r *http.Request, p Principal, handler coreHandler) {
	db := a.DB.WithContext(r.Context())
	if err := checkPrincipalEmployee(db, p); err != nil {
		a.error(w, err)
		return
	}
	route, _ := receiptRouteFor(r.Pattern)
	if employeeExecutionReceipt(route.operationType) && p.Kind != "employee" {
		a.error(w, fail("PERMISSION_DENIED", 403))
		return
	}
	if !employeeExecutionReceipt(route.operationType) {
		if err := requireAdmin(db, p); err != nil {
			a.error(w, err)
			return
		}
	}
	input, err := operationReceiptInput(r, p.EmployeeID)
	if err != nil {
		a.error(w, err)
		return
	}
	if input.SelfDisable {
		a.error(w, fail("PERMISSION_DENIED", 403))
		return
	}
	// Look up an existing stable binding before deriving current grant epoch.
	// The previous epoch is part of the recorded request, never a new scope.
	replay, err := findOperationReplay(db, input)
	if err != nil {
		a.error(w, err)
		return
	}
	if replay != nil {
		a.respondOperationReplay(w, r, p, input, *replay)
		return
	}
	scope := &receiptPreflight{}
	_, err = handler(db.WithContext(context.WithValue(r.Context(), receiptPreflightKey{}, scope)), r, p)
	if !errors.Is(err, errReceiptPreflightComplete) {
		if err == nil {
			err = fail("DEPENDENCY_UNAVAILABLE", 503)
		}
		a.error(w, err)
		return
	}
	input.restoreBody(r)
	if input.OperationType == "employee.grant.create" {
		var brand Brand
		if err := db.Select("id", "epoch").First(&brand, "id = ?", input.BrandID).Error; err != nil {
			a.error(w, err)
			return
		}
		input.bindBrandEpoch(brand.Epoch)
	}
	if input.OldScope != scope.scope {
		a.error(w, fail("DEPENDENCY_UNAVAILABLE", 503))
		return
	}
	row, err := a.reserveReceipt(db, p, input)
	if err != nil {
		if isUnknownOperationError(err) {
			a.recordOperationUnknown(r.Context(), row)
		}
		// Another request can win either unique constraint during reservation.
		// Read its record after our transaction ends before classifying a replay.
		if errors.Is(err, gorm.ErrDuplicatedKey) || operationReservationConflict(err) {
			replay, lookupErr := findOperationReplay(db, input)
			if lookupErr != nil {
				err = lookupErr
			} else if replay != nil {
				a.respondOperationReplay(w, r, p, input, *replay)
				return
			}
		}
		a.error(w, err)
		return
	}
	out, err := a.executeManagementReceipt(db, r, p, input, row, handler)
	if err != nil {
		a.error(w, err)
		return
	}
	w.Header().Set("Operation-Id", row.OperationID)
	a.respond(w, out)
}

func operationReservationConflict(err error) bool {
	var api *APIError
	return errors.As(err, &api) && (api.Code == "OPERATION_GATE_OCCUPIED" || api.Code == "IDEMPOTENCY_CONFLICT")
}

func findOperationReplay(db *gorm.DB, input *receiptRequest) (*OperationReplayKey, error) {
	var row OperationReplayKey
	err := db.First(&row, "operation_id_hash = ?", input.OperationIDHash).Error
	if err == nil {
		if row.EmployeeID != input.EmployeeID || row.OperationType != input.OperationType || row.ScopeHash != input.ScopeHash {
			return nil, fail("OPERATION_ID_CONFLICT", 409)
		}
		if row.IdempotencyKeyHash != input.IdempotencyKeyHash {
			return nil, fail("IDEMPOTENCY_CONFLICT", 409)
		}
		return &row, nil
	}
	if !errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, err
	}
	err = db.First(&row, "idempotency_key_hash = ?", input.IdempotencyKeyHash).Error
	if err == nil {
		return nil, fail("IDEMPOTENCY_CONFLICT", 409)
	}
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, nil
	}
	return nil, err
}

func (a *App) reserveReceipt(db *gorm.DB, p Principal, input *receiptRequest) (OperationReceipt, error) {
	var row OperationReceipt
	err := coreTransaction(db, func(tx *gorm.DB) error {
		gate, err := reserveOperationGate(tx, p.EmployeeID)
		if err != nil {
			return err
		}
		if gate.OperationIDHash != nil {
			occupied, err := lockOperationReceipt(tx, *gate.OperationIDHash)
			if err != nil {
				return err
			}
			if occupied.State == receiptUnknown {
				return fail("OPERATION_GATE_OCCUPIED", 409)
			}
			released, err := resolveExpiredOperation(tx, gate, occupied)
			if err != nil {
				return err
			}
			if !released {
				return fail("OPERATION_GATE_OCCUPIED", 409)
			}
			gate.Generation++
		}
		if gate.Generation == math.MaxInt64 {
			return fail("DEPENDENCY_UNAVAILABLE", 503)
		}
		grantTarget := ""
		if input.OperationType == "employee.grant.create" {
			grantTarget = input.TargetEmployeeID
		}
		if err := rejectLegacyOperation(tx, p, input.IdempotencyKey, input.OldScope, grantTarget); err != nil {
			return err
		}
		created := now()
		row = OperationReceipt{
			OperationIDHash: input.OperationIDHash, OperationID: input.OperationID, EmployeeID: p.EmployeeID,
			OperationType: input.OperationType, State: receiptPending, Generation: gate.Generation + 1,
			AcknowledgementState: receiptUnacknowledged, CreatedAt: created, UpdatedAt: created,
		}
		if row.OperationType == "file.upload" {
			row.UploadStorageKey = receiptString(newID())
		}
		if err := tx.Create(&row).Error; err != nil {
			return err
		}
		legacyScopeHash := textHash(input.OldScope)
		var requestHash *string
		if input.RequestHash != "" {
			requestHash = &input.RequestHash
		}
		replay := OperationReplayKey{
			OperationIDHash: row.OperationIDHash, EmployeeID: row.EmployeeID, OperationType: row.OperationType,
			IdempotencyKeyHash: input.IdempotencyKeyHash, ScopeHash: input.ScopeHash, DigestVersion: 1,
			RequestHash: requestHash, LegacyScopeHash: &legacyScopeHash, BrandEpoch: input.BrandEpoch,
		}
		if err := tx.Create(&replay).Error; err != nil {
			return err
		}
		return tx.Model(&gate).Updates(map[string]any{
			"operation_id_hash": row.OperationIDHash, "generation": row.Generation, "lease_expires_at": created.Add(receiptLease),
		}).Error
	})
	return row, err
}

func (a *App) executeManagementReceipt(db *gorm.DB, r *http.Request, p Principal, input *receiptRequest, reserved OperationReceipt, handler coreHandler) (any, error) {
	var result any
	var knownFailure error
	err := coreTransaction(db, func(tx *gorm.DB) error {
		gate, row, err := lockReservedOperation(tx, reserved, input)
		if err != nil {
			return err
		}
		execution, err := reserveLegacyExecution(tx, p, input)
		if err != nil {
			return err
		}
		ctx := context.WithValue(r.Context(), receiptExecutionKey{}, execution)
		tx = tx.WithContext(ctx)
		actor, err := lockManagementActor(tx, p, input.OperationType)
		if err != nil {
			return err
		}
		if input.BrandEpoch != nil {
			var brand Brand
			if err := mgFind(tx, &brand, "id = ?", input.BrandID); err != nil {
				return err
			}
			if brand.Epoch != *input.BrandEpoch {
				knownFailure = fail("REVISION_CONFLICT", 409)
				return knownFailure
			}
		}
		result, err = handler(tx, r.WithContext(ctx), p)
		if err != nil {
			knownFailure = err
			return err
		}
		if !execution.called {
			return fail("DEPENDENCY_UNAVAILABLE", 503)
		}
		if err := tx.First(&actor, "id = ?", p.EmployeeID).Error; err != nil {
			return err
		}
		if err := recordCommittedOperation(tx, &row, actor, result); err != nil {
			knownFailure = err
			return err
		}
		// A committed receipt retains ownership until acknowledgement.
		return tx.Model(&gate).Update("lease_expires_at", nil).Error
	})
	if err == nil {
		return result, nil
	}
	if knownFailure != nil && !isUnknownOperationError(knownFailure) && a.recordOperationRollback(r.Context(), reserved, knownFailure) == nil {
		return nil, err
	}
	a.recordOperationUnknown(r.Context(), reserved)
	return nil, unknown("DEPENDENCY_UNAVAILABLE")
}

func lockReservedOperation(tx *gorm.DB, reserved OperationReceipt, input *receiptRequest) (OperationEmployeeGate, OperationReceipt, error) {
	gate, err := lockOperationGate(tx, reserved.EmployeeID)
	if err != nil {
		return gate, OperationReceipt{}, err
	}
	row, err := lockOperationReceipt(tx, reserved.OperationIDHash)
	if err != nil {
		return gate, row, err
	}
	if !gateOwnsReceipt(gate, row) || row.Generation != reserved.Generation || row.State != receiptPending ||
		gate.LeaseExpiresAt == nil || !gate.LeaseExpiresAt.After(now()) {
		return gate, row, unknown("DEPENDENCY_UNAVAILABLE")
	}
	var replay OperationReplayKey
	if err := lock(tx).First(&replay, "operation_id_hash = ?", row.OperationIDHash).Error; err != nil {
		return gate, row, err
	}
	if replay.DigestVersion != 1 || replay.EmployeeID != row.EmployeeID || replay.IdempotencyKeyHash != input.IdempotencyKeyHash ||
		replay.ScopeHash != input.ScopeHash || replay.OperationType != row.OperationType {
		return gate, row, fail("DEPENDENCY_UNAVAILABLE", 503)
	}
	if replay.RequestHash == nil && row.OperationType == "file.upload" && input.RequestHash != "" {
		bound := tx.Model(&replay).Where("request_hash IS NULL").Update("request_hash", input.RequestHash)
		if bound.Error != nil {
			return gate, row, bound.Error
		}
		if bound.RowsAffected != 1 {
			return gate, row, fail("DEPENDENCY_UNAVAILABLE", 503)
		}
		replay.RequestHash = &input.RequestHash
	}
	if replay.RequestHash == nil || *replay.RequestHash != input.RequestHash {
		return gate, row, fail("OPERATION_ID_CONFLICT", 409)
	}
	return gate, row, nil
}

func reserveLegacyExecution(tx *gorm.DB, p Principal, input *receiptRequest) (*receiptExecution, error) {
	keyHash := legacyOperationKey(p, input.IdempotencyKey, input.OldScope)
	owner := newID()
	reservation := IdempotencyRecord{KeyHash: keyHash, Owner: owner, Response: "null", CreatedAt: now()}
	if err := tx.Clauses(clause.OnConflict{DoNothing: true}).Create(&reservation).Error; err != nil {
		return nil, err
	}
	if err := lock(tx).First(&reservation, "key_hash = ?", keyHash).Error; err != nil {
		return nil, err
	}
	if reservation.Owner != owner {
		return nil, fail("IDEMPOTENCY_CONFLICT", 409)
	}
	return &receiptExecution{scope: input.OldScope, keyHash: keyHash, owner: owner}, nil
}

func employeeExecutionReceipt(operationType string) bool {
	return operationType == "employee-device.approve" || operationType == "task-notification.create" || operationType == "task-notification.retry" || operationType == "task-notification.cancel" || operationType == "execution.display-name.update" || operationType == "platform-validation.task.create" || operationType == "platform-validation.task.confirm"
}

func lockManagementActor(tx *gorm.DB, p Principal, operationType string) (Employee, error) {
	var actor Employee
	if operationType == "employee.update" || operationType == "employee.superadmin.update" {
		// These handlers lock the whole superadmin set in ID order.
		var admins []Employee
		if err := lock(tx).Where("superadmin = ?", true).Order("id").Find(&admins).Error; err != nil {
			return actor, err
		}
	}
	if err := lock(tx).First(&actor, "id = ?", p.EmployeeID).Error; err != nil {
		return actor, authorizationLookup(err, "UNAUTHENTICATED", 401)
	}
	if actor.Status != "ACTIVE" || (!actor.Superadmin && !employeeExecutionReceipt(operationType)) {
		return actor, fail("PERMISSION_DENIED", 403)
	}
	return actor, nil
}

func recordCommittedOperation(tx *gorm.DB, row *OperationReceipt, actor Employee, value any) error {
	if result, ok := value.(Result); ok {
		value = result.Body
	}
	switch obj := value.(type) {
	case employeeDeviceBindingView:
		row.ResultType, row.ResultID, row.ResultRevision = receiptString("employee-device-binding"), &obj.BindingID, &obj.Revision
		row.ResultEmployeeID = &obj.EmployeeID
	case platformValidationTaskView:
		id, ok := obj["execution_id"].(string)
		if !ok || !validID(id) {
			return fail("DEPENDENCY_UNAVAILABLE", 503)
		}
		var execution Execution
		if err := tx.Take(&execution, "id = ? AND employee_id = ?", id, actor.ID).Error; err != nil {
			return err
		}
		if execution.SourceApplication != platformValidationSource || mapString(execution.Envelope, "application_id") != platformValidationApplication {
			return fail("DEPENDENCY_UNAVAILABLE", 503)
		}
		var application Application
		if err := tx.Take(&application, "id = ?", platformValidationApplication).Error; err != nil {
			return err
		}
		row.ResultType, row.ResultID, row.ResultRevision = receiptString("platform-validation-task"), &execution.ID, &execution.Revision
		row.ResultEmployeeID, row.ResultBrandID, row.ResultModuleID, row.ResultApplicationID = &execution.EmployeeID, &execution.BrandID, &application.ModuleID, &application.ID
	case executionDisplayName:
		var execution Execution
		if err := tx.Take(&execution, "id = ? AND employee_id = ?", obj.ExecutionID, actor.ID).Error; err != nil {
			return err
		}
		var application Application
		if err := tx.Take(&application, "id = ?", mapString(execution.Envelope, "application_id")).Error; err != nil {
			return err
		}
		row.ResultType, row.ResultID, row.ResultRevision = receiptString("execution-display-name"), &obj.ExecutionID, &obj.Revision
		row.ResultEmployeeID, row.ResultBrandID, row.ResultModuleID, row.ResultApplicationID = &execution.EmployeeID, &execution.BrandID, &application.ModuleID, &application.ID
	case TaskNotification:
		var execution Execution
		if err := tx.First(&execution, "id = ? AND employee_id = ?", obj.ExecutionID, actor.ID).Error; err != nil {
			return err
		}
		applicationID := mapString(execution.Envelope, "application_id")
		var application Application
		if err := tx.First(&application, "id = ?", applicationID).Error; err != nil {
			return err
		}
		row.ResultType, row.ResultID, row.ResultRevision = receiptString("task-notification"), &obj.ID, &obj.Revision
		row.ResultEmployeeID, row.ResultBrandID, row.ResultModuleID, row.ResultApplicationID = &obj.EmployeeID, &execution.BrandID, &application.ModuleID, &applicationID
	case feishuIdentityView:
		row.ResultType, row.ResultID, row.ResultRevision = receiptString("feishu-identity"), &obj.stateID, &obj.Revision
		row.ResultEmployeeID = &obj.EmployeeID
	case Employee:
		row.ResultType, row.ResultID, row.ResultRevision = receiptString("employee"), &obj.ID, &obj.Revision
	case Brand:
		row.ResultType, row.ResultID, row.ResultRevision, row.ResultBrandID = receiptString("brand"), &obj.ID, &obj.Revision, &obj.ID
	case Application:
		row.ResultType, row.ResultID, row.ResultRevision, row.ResultModuleID = receiptString("application"), &obj.ID, &obj.Revision, &obj.ModuleID
	case Role:
		row.ResultType, row.ResultID, row.ResultRevision = receiptString("role"), &obj.ID, &obj.Revision
	case Grant:
		row.ResultType, row.ResultID, row.ResultRevision = receiptString("grant"), &obj.ID, &obj.Revision
		row.ResultEmployeeID, row.ResultBrandID, row.ResultModuleID, row.ResultApplicationID = &obj.EmployeeID, &obj.BrandID, &obj.ModuleID, &obj.ApplicationID
	case FileRecord:
		row.ResultType, row.ResultID, row.ResultRevision = receiptString("file"), &obj.ID, &obj.Version
		row.ResultBrandID, row.ResultModuleID, row.ResultApplicationID = &obj.BrandID, &obj.ModuleID, &obj.ApplicationID
	default:
		return fail("DEPENDENCY_UNAVAILABLE", 503)
	}
	if err := captureOperationReadback(tx, row, actor); err != nil {
		return err
	}
	row.State, row.UpdatedAt = receiptCommitted, now()
	return tx.Save(row).Error
}

func receiptString(value string) *string { return &value }

func missingReceiptRequestHash(hash *string) bool {
	return hash == nil || *hash == ""
}

type operationReplayBinding struct {
	RequestHash *string
	State       string
}

// Read the digest and state in one snapshot. An upload can bind its digest
// after findOperationReplay first reads the permanent key.
func (a *App) readOperationReplayBinding(db *gorm.DB, replay OperationReplayKey) (operationReplayBinding, error) {
	var binding operationReplayBinding
	err := db.Table("operation_replay_keys AS replay").
		Select("replay.request_hash, receipt.state").
		Joins("JOIN operation_receipts AS receipt ON receipt.operation_id_hash = replay.operation_id_hash AND receipt.employee_id = replay.employee_id").
		Where("replay.operation_id_hash = ? AND replay.employee_id = ?", replay.OperationIDHash, replay.EmployeeID).
		Take(&binding).Error
	if err == nil && binding.State == receiptCommitted && missingReceiptRequestHash(binding.RequestHash) {
		a.reportMaintenanceFailure(MaintenanceFailure{
			Operation: "receipt.replay", Failures: 1, Cause: fail("RECEIPT_DIGEST_MISSING", 503),
		})
	}
	return binding, err
}

func (a *App) respondOperationReplay(w http.ResponseWriter, r *http.Request, p Principal, input *receiptRequest, replay OperationReplayKey) {
	if replay.DigestVersion != receiptDigestVersion {
		a.error(w, fail("DEPENDENCY_UNAVAILABLE", 503))
		return
	}
	db := a.DB.WithContext(r.Context())
	if missingReceiptRequestHash(replay.RequestHash) {
		binding, err := a.readOperationReplayBinding(db, replay)
		if err != nil || missingReceiptRequestHash(binding.RequestHash) {
			a.error(w, fail("DEPENDENCY_UNAVAILABLE", 503))
			return
		}
		replay.RequestHash = binding.RequestHash
	}
	if replay.BrandEpoch != nil {
		input.bindBrandEpoch(*replay.BrandEpoch)
	}
	if *replay.RequestHash != input.RequestHash {
		a.error(w, fail("OPERATION_ID_CONFLICT", 409))
		return
	}
	var row OperationReceipt
	err := db.First(&row, "operation_id_hash = ? AND employee_id = ?", replay.OperationIDHash, p.EmployeeID).Error
	if err != nil {
		a.error(w, authorizationLookup(err, "RESOURCE_NOT_FOUND", 404))
		return
	}
	var actor Employee
	if err := db.First(&actor, "id = ?", p.EmployeeID).Error; err != nil || actor.Status != "ACTIVE" {
		if err == nil || errors.Is(err, gorm.ErrRecordNotFound) {
			err = fail("UNAUTHENTICATED", 401)
		}
		a.error(w, err)
		return
	}
	view, err := projectOperationReceipt(db, row, actor)
	if err != nil {
		a.error(w, err)
		return
	}
	w.Header().Set("Operation-Id", row.OperationID)
	a.respond(w, view)
}

// A configured rollback may not make old write handlers usable after any
// receipt was reserved. Operators must still quiesce old binaries at cutover.
func (a *App) rejectDisabledReceiptWrite(r *http.Request, upload bool) error {
	if !a.receiptSchemaPresent {
		return nil
	}
	db := a.DB.WithContext(r.Context()).Model(&OperationReplayKey{})
	if upload {
		db = db.Where("operation_type = ?", "file.upload")
	}
	var key string
	err := db.Select("operation_id_hash").Limit(1).Scan(&key).Error
	if err != nil {
		return err
	}
	if key != "" {
		return fail("DEPENDENCY_UNAVAILABLE", 503)
	}
	return nil
}
