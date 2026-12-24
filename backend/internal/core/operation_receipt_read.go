package core

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"

	"gorm.io/gorm"
)

const (
	receiptObjectVerified      = "OBJECT_VERIFIED"
	receiptOutcomeAcknowledged = "OUTCOME_ACKNOWLEDGED"
	receiptRecentWindow        = 90 * 24 * time.Hour
)

type operationResultReference struct {
	Type          string `json:"type"`
	ID            string `json:"id"`
	EmployeeID    string `json:"employee_id,omitempty"`
	BrandID       string `json:"brand_id,omitempty"`
	ModuleID      string `json:"module_id,omitempty"`
	ApplicationID string `json:"application_id,omitempty"`
	ExecutionID   string `json:"execution_id,omitempty"`
	Revision      *int64 `json:"revision,omitempty"`
	Version       *int64 `json:"version,omitempty"`
}

type operationReceiptView struct {
	OperationID                  string                    `json:"operation_id"`
	OperationType                string                    `json:"operation_type"`
	State                        string                    `json:"state"`
	AcknowledgementState         string                    `json:"acknowledgement_state"`
	AcknowledgementMode          *string                   `json:"acknowledgement_mode"`
	AvailableAcknowledgementMode *string                   `json:"available_acknowledgement_mode"`
	AcknowledgementReason        *string                   `json:"acknowledgement_reason"`
	AcknowledgedAt               *time.Time                `json:"acknowledged_at"`
	AcknowledgedBy               *string                   `json:"acknowledged_by"`
	CreatedAt                    time.Time                 `json:"created_at"`
	UpdatedAt                    time.Time                 `json:"updated_at"`
	ResultRef                    *operationResultReference `json:"result_ref,omitempty"`
	ErrorCode                    *string                   `json:"error_code,omitempty"`
}

type operationReceiptPage struct {
	Items      []operationReceiptView `json:"items"`
	NextCursor *string                `json:"next_cursor"`
}

type receiptCursor struct {
	Context     string    `json:"context"`
	CreatedAt   time.Time `json:"created_at"`
	OperationID string    `json:"operation_id"`
	ExpiresAt   time.Time `json:"expires_at"`
}

func (a *App) registerOperationReceiptReads() {
	a.managementReadAuth("GET /api/core/v1/operations", a.operationReceiptList)
	a.managementReadAuth("GET /api/core/v1/operations/{operation_id}", a.operationReceiptDetail)
	a.Auth("PUT /api/core/v1/operations/{operation_id}/acknowledgement", a.operationReceiptAcknowledge)
}

func receiptValue(value *string) string {
	if value == nil {
		return ""
	}
	return *value
}

func receiptLookupHash(r *http.Request) (string, error) {
	id := strings.ToLower(r.PathValue("operation_id"))
	if len(id) != 36 {
		return "", fail("RESOURCE_NOT_FOUND", http.StatusNotFound)
	}
	for index, char := range id {
		switch index {
		case 8, 13, 18, 23:
			if char != '-' {
				return "", fail("RESOURCE_NOT_FOUND", http.StatusNotFound)
			}
		default:
			if !strings.ContainsRune("0123456789abcdef", char) {
				return "", fail("RESOURCE_NOT_FOUND", http.StatusNotFound)
			}
		}
	}
	// This tuple contains only fixed ASCII and a canonical UUID. Its Go JSON
	// encoding is identical to the receipt protocol's JCS encoding.
	return digest([]string{"ops-core:receipt:operation-id:v1", id}), nil
}

func activeReceiptEmployee(db *gorm.DB, p Principal) (Employee, error) {
	var employee Employee
	if p.Kind != "employee" || p.EmployeeID == "" {
		return employee, fail("PERMISSION_DENIED", http.StatusForbidden)
	}
	err := db.First(&employee, "id = ?", p.EmployeeID).Error
	if errors.Is(err, gorm.ErrRecordNotFound) || err == nil && employee.Status != "ACTIVE" {
		return Employee{}, fail("UNAUTHENTICATED", http.StatusUnauthorized)
	}
	return employee, err
}

func (a *App) operationReceiptList(db *gorm.DB, r *http.Request, p Principal) (any, error) {
	actor, err := activeReceiptEmployee(db, p)
	if err != nil {
		return nil, err
	}
	params, err := managementQuery(r, "view", "limit", "cursor")
	if err != nil {
		return nil, err
	}
	view := r.URL.Query().Get("view")
	if view != "" && view != "recent" {
		return nil, fail("VALIDATION_ERROR", http.StatusUnprocessableEntity)
	}
	context := digest([]any{"operation-receipts-v1", actor.ID, view, params.Limit})
	query := db.Where("employee_id = ?", actor.ID)
	terminals := []string{receiptCommitted, receiptNotApplied}
	if view == "recent" {
		threshold := now().Add(-receiptRecentWindow)
		query = query.Where("state IN ? AND (acknowledged_at >= ? OR (acknowledged_at IS NULL AND updated_at >= ?))", terminals, threshold, threshold)
	} else {
		query = query.Where("(state IN ? OR (state IN ? AND acknowledgement_state = ?))",
			[]string{receiptPending, receiptUnknown}, terminals, receiptUnacknowledged)
	}
	if params.Cursor != "" {
		cursor, err := a.decodeReceiptCursor(params.Cursor, context)
		if err != nil {
			return nil, err
		}
		query = query.Where("(created_at < ? OR (created_at = ? AND operation_id < ?))",
			cursor.CreatedAt, cursor.CreatedAt, cursor.OperationID)
	}
	var rows []OperationReceipt
	if err := query.Order("created_at DESC, operation_id DESC").Limit(params.Limit + 1).Find(&rows).Error; err != nil {
		return nil, err
	}
	out := operationReceiptPage{Items: make([]operationReceiptView, 0, min(len(rows), params.Limit))}
	if len(rows) > params.Limit {
		rows = rows[:params.Limit]
		last := rows[len(rows)-1]
		token, err := a.encodeReceiptCursor(receiptCursor{Context: context, CreatedAt: last.CreatedAt.UTC(), OperationID: last.OperationID, ExpiresAt: now().Add(5 * time.Minute)})
		if err != nil {
			return nil, err
		}
		out.NextCursor = &token
	}
	for _, row := range rows {
		item, err := projectOperationReceipt(db, row, actor)
		if err != nil {
			return nil, err
		}
		out.Items = append(out.Items, item)
	}
	return out, nil
}

func (a *App) encodeReceiptCursor(cursor receiptCursor) (string, error) {
	data, err := json.Marshal(cursor)
	if err != nil {
		return "", err
	}
	mac := hmac.New(sha256.New, a.cursorKey)
	mac.Write(data)
	return base64.RawURLEncoding.EncodeToString(append(data, mac.Sum(nil)...)), nil
}

func (a *App) decodeReceiptCursor(token, context string) (receiptCursor, error) {
	var cursor receiptCursor
	badCursor := fail("CURSOR_INVALID", http.StatusUnprocessableEntity)
	if len(token) > 4096 {
		return cursor, badCursor
	}
	data, err := base64.RawURLEncoding.Strict().DecodeString(token)
	if err != nil || len(data) <= sha256.Size {
		return cursor, badCursor
	}
	body, signature := data[:len(data)-sha256.Size], data[len(data)-sha256.Size:]
	mac := hmac.New(sha256.New, a.cursorKey)
	mac.Write(body)
	if !hmac.Equal(signature, mac.Sum(nil)) || json.Unmarshal(body, &cursor) != nil ||
		cursor.Context != context || !cursor.ExpiresAt.After(now()) || cursor.CreatedAt.IsZero() || len(cursor.OperationID) != 36 {
		return receiptCursor{}, badCursor
	}
	return cursor, nil
}

func (a *App) operationReceiptDetail(db *gorm.DB, r *http.Request, p Principal) (any, error) {
	actor, err := activeReceiptEmployee(db, p)
	if err != nil {
		return nil, err
	}
	if _, err := managementQuery(r); err != nil {
		return nil, err
	}
	hash, err := receiptLookupHash(r)
	if err != nil {
		return nil, err
	}
	var row OperationReceipt
	err = db.First(&row, "operation_id_hash = ? AND employee_id = ?", hash, actor.ID).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, fail("RESOURCE_NOT_FOUND", http.StatusNotFound)
	}
	if err != nil {
		return nil, err
	}
	return projectOperationReceipt(db, row, actor)
}

func projectOperationReceipt(db *gorm.DB, receipt OperationReceipt, actor Employee) (operationReceiptView, error) {
	var view operationReceiptView
	if actor.ID != receipt.EmployeeID || actor.Status != "ACTIVE" {
		return view, fail("RESOURCE_NOT_FOUND", http.StatusNotFound)
	}
	view = operationReceiptView{
		OperationID: receipt.OperationID, OperationType: receipt.OperationType, State: receipt.State,
		AcknowledgementState: receipt.AcknowledgementState, AcknowledgementMode: receipt.AcknowledgementMode,
		AcknowledgementReason: receipt.AcknowledgementReason, AcknowledgedAt: receipt.AcknowledgedAt,
		AcknowledgedBy: receipt.AcknowledgedBy, CreatedAt: receipt.CreatedAt.UTC(), UpdatedAt: receipt.UpdatedAt.UTC(),
	}
	if receipt.State == receiptNotApplied && receipt.AcknowledgementState == receiptUnacknowledged {
		mode := receiptOutcomeAcknowledged
		view.AvailableAcknowledgementMode = &mode
	}
	if receipt.State != receiptCommitted {
		return view, nil
	}
	decision, facts, err := inspectOperationReadback(db, receipt, actor, false)
	if err != nil {
		return view, err
	}
	switch decision {
	case receiptAccessAllowed:
		ref := receiptResultReference(receipt)
		// Navigation context comes only from the authorized current database row.
		// Keep persisted readback evidence unchanged for older receipts.
		ref.ExecutionID = facts.executionID
		view.ResultRef = &ref
		view.ErrorCode = receipt.ErrorCode
		if receipt.AcknowledgementState == receiptUnacknowledged {
			mode := receiptObjectVerified
			view.AvailableAcknowledgementMode = &mode
		}
	case receiptAccessRevoked:
		if receipt.AcknowledgementState == receiptUnacknowledged {
			mode := receiptOutcomeAcknowledged
			view.AvailableAcknowledgementMode = &mode
		}
	}
	return view, nil
}

func decodeAcknowledgement(r *http.Request) (string, error) {
	badMode := fail("VALIDATION_ERROR", http.StatusUnprocessableEntity)
	body, err := io.ReadAll(io.LimitReader(r.Body, 1025))
	if err != nil || len(body) > 1024 {
		return "", badMode
	}
	decoder := json.NewDecoder(bytes.NewReader(body))
	open, err := decoder.Token()
	if err != nil || open != json.Delim('{') {
		return "", badMode
	}
	key, err := decoder.Token()
	if err != nil || key != "mode" {
		return "", badMode
	}
	var mode string
	if decoder.Decode(&mode) != nil || (mode != receiptObjectVerified && mode != receiptOutcomeAcknowledged) {
		return "", badMode
	}
	close, err := decoder.Token()
	if err != nil || close != json.Delim('}') {
		return "", badMode
	}
	if _, err := decoder.Token(); err != io.EOF {
		return "", badMode
	}
	return mode, nil
}

func (a *App) operationReceiptAcknowledge(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	if p.Kind != "employee" || p.EmployeeID == "" {
		return nil, fail("PERMISSION_DENIED", http.StatusForbidden)
	}
	if _, err := managementQuery(r); err != nil {
		return nil, err
	}
	hash, err := receiptLookupHash(r)
	if err != nil {
		return nil, err
	}
	mode, err := decodeAcknowledgement(r)
	if err != nil {
		return nil, err
	}
	gate, err := lockOperationGate(tx, p.EmployeeID)
	if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, err
	}
	// Scope the locked lookup by owner so a guessed identifier cannot hold
	// another employee's receipt lock.
	var receipt OperationReceipt
	err = lock(tx).First(&receipt, "operation_id_hash = ? AND employee_id = ?", hash, p.EmployeeID).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, fail("RESOURCE_NOT_FOUND", http.StatusNotFound)
	}
	if err != nil {
		return nil, err
	}
	actor, err := activeReceiptEmployee(lock(tx), p)
	if err != nil {
		return nil, err
	}
	if receipt.State != receiptCommitted && receipt.State != receiptNotApplied {
		return nil, fail("OPERATION_NOT_CONFIRMABLE", http.StatusConflict)
	}
	if receipt.AcknowledgementState == receiptAcknowledged {
		if receiptValue(receipt.AcknowledgementMode) != mode {
			return nil, fail("ACKNOWLEDGEMENT_CONFLICT", http.StatusConflict)
		}
		return projectOperationReceipt(tx, receipt, actor)
	}
	if receipt.AcknowledgementState != receiptUnacknowledged {
		return nil, errors.New("invalid receipt acknowledgement state")
	}

	matchingGate := receiptValue(gate.OperationIDHash) == receipt.OperationIDHash
	reason := "NOT_APPLIED_CONFIRMED"
	if receipt.State == receiptNotApplied {
		if matchingGate {
			return nil, fail("OPERATION_NOT_CONFIRMABLE", http.StatusConflict)
		}
		if mode != receiptOutcomeAcknowledged {
			return nil, fail("ACKNOWLEDGEMENT_MODE_NOT_ALLOWED", http.StatusConflict)
		}
	} else {
		if !matchingGate || gate.Generation != receipt.Generation {
			return nil, errors.New("committed receipt gate mismatch")
		}
		decision, _, err := inspectOperationReadback(tx, receipt, actor, true)
		if err != nil {
			return nil, err
		}
		switch {
		case mode == receiptObjectVerified && decision == receiptAccessAllowed:
			reason = "OBJECT_READBACK_VERIFIED"
		case mode == receiptOutcomeAcknowledged && decision == receiptAccessRevoked:
			reason = "RESOURCE_ACCESS_REVOKED"
		case mode == receiptObjectVerified && decision == receiptReadbackMismatch:
			return nil, fail("OPERATION_READBACK_MISMATCH", http.StatusConflict)
		default:
			return nil, fail("ACKNOWLEDGEMENT_MODE_NOT_ALLOWED", http.StatusConflict)
		}
	}

	acknowledgedAt := now()
	result := tx.Model(&OperationReceipt{}).
		Where("operation_id_hash = ? AND employee_id = ? AND generation = ? AND acknowledgement_state = ?", hash, actor.ID, receipt.Generation, receiptUnacknowledged).
		Updates(map[string]any{
			"acknowledgement_state": receiptAcknowledged, "acknowledgement_mode": mode,
			"acknowledgement_reason": reason, "acknowledged_by": actor.ID, "acknowledged_at": acknowledgedAt,
			"updated_at": acknowledgedAt,
		})
	if result.Error != nil {
		return nil, result.Error
	}
	if result.RowsAffected != 1 {
		return nil, fail("ACKNOWLEDGEMENT_CONFLICT", http.StatusConflict)
	}
	if receipt.State == receiptCommitted {
		result = tx.Model(&OperationEmployeeGate{}).
			Where("employee_id = ? AND operation_id_hash = ? AND generation = ?", actor.ID, hash, receipt.Generation).
			Updates(map[string]any{"operation_id_hash": nil, "lease_expires_at": nil})
		if result.Error != nil {
			return nil, result.Error
		}
		if result.RowsAffected != 1 {
			return nil, errors.New("committed receipt gate was not released")
		}
	}
	receipt.AcknowledgementState = receiptAcknowledged
	receipt.AcknowledgementMode = &mode
	receipt.AcknowledgementReason = &reason
	receipt.AcknowledgedBy = &actor.ID
	receipt.AcknowledgedAt = &acknowledgedAt
	receipt.UpdatedAt = acknowledgedAt
	return projectOperationReceipt(tx, receipt, actor)
}

// readback facts are captured only after the current authorization and object
// predicate passed in the business transaction. The evidence binds the saved
// version and scope to the employee and read policy, with no object payload.
type operationReadbackEvidence struct {
	PolicyVersion          int
	OperationType          string
	EmployeeID             string
	Result                 operationResultReference
	EmployeeRevision       int64
	BrandEpoch             int64
	PermissionReference    string
	QualifiedAt            time.Time
	ExpectedState          string
	ValidationNotification *validationNotificationEvidence `json:",omitempty"`
}

type receiptReadbackDecision uint8

const (
	receiptReadbackMismatch receiptReadbackDecision = iota
	receiptAccessAllowed
	receiptAccessRevoked
	receiptAccessIneligible
)

type receiptReadbackFacts struct {
	executionID            string
	brandEpoch             int64
	expectedState          string
	permissionReference    string
	validationNotification *validationNotificationEvidence
}

func receiptResultReference(receipt OperationReceipt) operationResultReference {
	ref := operationResultReference{
		Type: receiptValue(receipt.ResultType), ID: receiptValue(receipt.ResultID),
		EmployeeID: receiptValue(receipt.ResultEmployeeID), BrandID: receiptValue(receipt.ResultBrandID),
		ModuleID: receiptValue(receipt.ResultModuleID), ApplicationID: receiptValue(receipt.ResultApplicationID),
	}
	if ref.Type == "file" {
		ref.Version = receipt.ResultRevision
	} else {
		ref.Revision = receipt.ResultRevision
	}
	return ref
}

func captureOperationReadback(tx *gorm.DB, receipt *OperationReceipt, actor Employee) error {
	decision, facts, err := inspectOperationReadback(tx, *receipt, actor, true)
	if err != nil {
		return err
	}
	if decision != receiptAccessAllowed || facts.permissionReference == "" {
		return fail("PERMISSION_DENIED", http.StatusForbidden)
	}
	data, err := json.Marshal(operationReadbackEvidence{
		PolicyVersion: 1, OperationType: receipt.OperationType, EmployeeID: actor.ID,
		Result: receiptResultReference(*receipt), EmployeeRevision: actor.Revision,
		BrandEpoch: facts.brandEpoch, PermissionReference: facts.permissionReference,
		QualifiedAt: now(), ExpectedState: facts.expectedState,
		ValidationNotification: facts.validationNotification,
	})
	if err != nil {
		return err
	}
	evidence := string(data)
	receipt.ReadbackEvidence = &evidence
	return nil
}

func originalReadbackEvidence(receipt OperationReceipt, ref operationResultReference) (operationReadbackEvidence, bool) {
	var evidence operationReadbackEvidence
	if receipt.ReadbackEvidence == nil || json.Unmarshal([]byte(*receipt.ReadbackEvidence), &evidence) != nil ||
		evidence.PolicyVersion != 1 || evidence.EmployeeID != receipt.EmployeeID || evidence.OperationType != receipt.OperationType ||
		evidence.QualifiedAt.IsZero() || evidence.PermissionReference == "" ||
		digest(evidence.Result) != digest(ref) {
		return operationReadbackEvidence{}, false
	}
	return evidence, true
}

func receiptResultType(operationType string) string {
	switch operationType {
	case "employee-device.approve":
		return "employee-device-binding"
	case "platform-validation.task.create", "platform-validation.task.confirm":
		return "platform-validation-task"
	case "execution.display-name.update":
		return "execution-display-name"
	case "task-notification.create", "task-notification.retry", "task-notification.cancel":
		return "task-notification"
	case "employee.feishu.recheck", "employee.feishu.revoke":
		return "feishu-identity"
	case "employee.create", "employee.update", "employee.superadmin.update":
		return "employee"
	case "brand.create", "brand.update":
		return "brand"
	case "application.create", "application.update":
		return "application"
	case "role.create", "role.update":
		return "role"
	case "employee.grant.create", "employee.grant.revoke":
		return "grant"
	case "file.upload":
		return "file"
	default:
		return ""
	}
}

// inspectOperationReadback classifies the current database facts, never a
// public status code. Writers and ACK use locking reads after receipt locks;
// ordinary GET and replay projections only use normal reads.
func inspectOperationReadback(tx *gorm.DB, receipt OperationReceipt, actor Employee, locked bool) (receiptReadbackDecision, receiptReadbackFacts, error) {
	var facts receiptReadbackFacts
	ref := receiptResultReference(receipt)
	if actor.Status != "ACTIVE" || actor.ID != receipt.EmployeeID {
		return receiptAccessIneligible, facts, nil
	}
	if ref.Type == "" || ref.Type != receiptResultType(receipt.OperationType) ||
		!validID(ref.ID) || receipt.ResultRevision == nil || *receipt.ResultRevision < 1 {
		return receiptReadbackMismatch, facts, nil
	}
	query := tx
	if locked {
		query = lock(tx).Session(&gorm.Session{})
	}
	evidence, hadAccess := originalReadbackEvidence(receipt, ref)
	var (
		version           int64
		resourceAvailable = true
		selfReadback      bool
	)
	switch ref.Type {
	case "employee-device-binding":
		var binding employeeDeviceBinding
		if err := query.Take(&binding, "id = ?", ref.ID).Error; err != nil {
			return receiptReadbackLookupFailure(err)
		}
		if binding.EmployeeID != actor.ID || ref.EmployeeID != actor.ID {
			return receiptReadbackMismatch, facts, nil
		}
		if err := requireBoundDeviceEmployee(query, Principal{Kind: "employee", Subject: actor.ID, EmployeeID: actor.ID}); err != nil {
			if isAuthorizationDenial(err) {
				return receiptAccessIneligible, facts, nil
			}
			return receiptAccessIneligible, facts, err
		}
		version, facts.expectedState, selfReadback = binding.Revision, digest([]any{binding.ID, binding.EmployeeID, binding.DeviceName, binding.ResourceID, binding.Generation, binding.ApprovedAt.UTC(), binding.RedeemBy.UTC(), binding.ExpiresAt.UTC()}), true
	case "platform-validation-task":
		var execution Execution
		if err := query.Take(&execution, "id = ?", ref.ID).Error; err != nil {
			return receiptReadbackLookupFailure(err)
		}
		if !validHistoricalPlatformValidationExecution(execution, actor.ID) || ref.EmployeeID != actor.ID || execution.BrandID != ref.BrandID ||
			ref.ApplicationID != platformValidationApplication || ref.ModuleID != "P1" {
			return receiptReadbackMismatch, facts, nil
		}
		if receipt.OperationType == "platform-validation.task.confirm" {
			confirmed, err := platformValidationConfirmationExists(query, execution, *receipt.ResultRevision)
			if err != nil {
				return receiptAccessIneligible, facts, err
			}
			if !confirmed {
				return receiptReadbackMismatch, facts, nil
			}
		}
		if !hadAccess || evidence.ValidationNotification != nil {
			proof, err := readValidationNotificationEvidence(query, execution)
			if err != nil {
				return receiptAccessIneligible, facts, err
			}
			if hadAccess && digest(proof) != digest(evidence.ValidationNotification) {
				return receiptReadbackMismatch, facts, nil
			}
			facts.validationNotification = proof
		}
		principal := Principal{Kind: "employee", EmployeeID: actor.ID, Subject: actor.ID}
		for _, action := range []string{"view", "execute"} {
			if err := authorizeAccess(query, principal, ref.BrandID, ref.ModuleID, ref.ApplicationID, action, false); err != nil {
				if isAuthorizationDenial(err) {
					if hadAccess {
						return receiptAccessRevoked, facts, nil
					}
					return receiptAccessIneligible, facts, nil
				}
				return receiptAccessIneligible, facts, err
			}
		}
		facts.executionID = execution.ID
		version, facts.expectedState, selfReadback = execution.Revision, execution.State, true
	case "execution-display-name":
		var metadata executionDisplayName
		if err := query.Take(&metadata, "execution_id = ?", ref.ID).Error; err != nil {
			return receiptReadbackLookupFailure(err)
		}
		var execution Execution
		if err := query.Take(&execution, "id = ?", ref.ID).Error; err != nil {
			return receiptReadbackLookupFailure(err)
		}
		var app Application
		if err := query.Take(&app, "id = ?", mapString(execution.Envelope, "application_id")).Error; err != nil {
			return receiptReadbackLookupFailure(err)
		}
		if execution.EmployeeID != actor.ID || ref.EmployeeID != actor.ID || execution.BrandID != ref.BrandID || app.ID != ref.ApplicationID || app.ModuleID != ref.ModuleID {
			return receiptReadbackMismatch, facts, nil
		}
		if retiredReportApplication(app.ID) {
			return receiptAccessIneligible, facts, nil
		}
		for _, action := range []string{"view", "execute"} {
			if err := authorizeAccess(query, Principal{Kind: "employee", EmployeeID: actor.ID, Subject: actor.ID}, ref.BrandID, ref.ModuleID, ref.ApplicationID, action, false); err != nil {
				if isAuthorizationDenial(err) {
					if hadAccess {
						return receiptAccessRevoked, facts, nil
					}
					return receiptAccessIneligible, facts, nil
				}
				return receiptAccessIneligible, facts, err
			}
		}
		facts.executionID = execution.ID
		version, facts.expectedState, selfReadback = metadata.Revision, textHash(metadata.DisplayName), true
	case "task-notification":
		var notification TaskNotification
		if err := query.First(&notification, "id = ?", ref.ID).Error; err != nil {
			return receiptReadbackLookupFailure(err)
		}
		var execution Execution
		if err := query.First(&execution, "id = ?", notification.ExecutionID).Error; err != nil {
			return receiptReadbackLookupFailure(err)
		}
		applicationID := mapString(execution.Envelope, "application_id")
		var application Application
		if err := query.First(&application, "id = ?", applicationID).Error; err != nil {
			return receiptReadbackLookupFailure(err)
		}
		if notification.EmployeeID != actor.ID || execution.EmployeeID != actor.ID || ref.EmployeeID != actor.ID ||
			execution.BrandID != ref.BrandID || applicationID != ref.ApplicationID || application.ModuleID != ref.ModuleID {
			return receiptReadbackMismatch, facts, nil
		}
		if retiredReportApplication(application.ID) {
			return receiptAccessIneligible, facts, nil
		}
		facts.executionID = execution.ID
		principal := Principal{Kind: "employee", EmployeeID: actor.ID, Subject: actor.ID}
		if err := authorizeWorkbenchUse(query, principal, ref.BrandID, ref.ModuleID, ref.ApplicationID); err != nil {
			if isAuthorizationDenial(err) {
				if hadAccess {
					return receiptAccessRevoked, facts, nil
				}
				return receiptAccessIneligible, facts, nil
			}
			return receiptAccessIneligible, facts, err
		}
		version, facts.expectedState, selfReadback = notification.Revision, notification.Status, true
	case "feishu-identity":
		var row FeishuIdentityState
		if err := query.Take(&row, "id = ?", ref.ID).Error; err != nil {
			return receiptReadbackLookupFailure(err)
		}
		if row.EmployeeID != ref.EmployeeID || row.ID != digest([]string{row.ProviderApplicationID, row.EmployeeID}) {
			return receiptReadbackMismatch, facts, nil
		}
		version, facts.expectedState = row.Revision, digest([]any{row.Status, row.BindingID, row.ProviderKey, row.NumberKey})
	case "employee":
		var row Employee
		if err := query.First(&row, "id = ?", ref.ID).Error; err != nil {
			return receiptReadbackLookupFailure(err)
		}
		version = row.Revision
		resourceAvailable = row.Status == "ACTIVE"
		selfReadback = row.ID == actor.ID && receipt.OperationType == "employee.superadmin.update"
		if selfReadback {
			facts.expectedState = "STANDARD"
			if row.Superadmin {
				facts.expectedState = "SUPERADMIN"
			}
		}
	case "brand":
		var row Brand
		if err := query.First(&row, "id = ?", ref.ID).Error; err != nil {
			return receiptReadbackLookupFailure(err)
		}
		if ref.BrandID != "" && ref.BrandID != row.ID {
			return receiptReadbackMismatch, facts, nil
		}
		version, facts.brandEpoch = row.Revision, row.Epoch
		resourceAvailable = row.Status == "ACTIVE"
	case "application":
		var row Application
		if err := query.First(&row, "id = ?", ref.ID).Error; err != nil {
			return receiptReadbackLookupFailure(err)
		}
		if row.ModuleID != ref.ModuleID || ref.ApplicationID != "" && ref.ApplicationID != row.ID {
			return receiptReadbackMismatch, facts, nil
		}
		if retiredReportApplication(row.ID) && receipt.AcknowledgementState != receiptUnacknowledged {
			return receiptAccessIneligible, facts, nil
		}
		version = row.Revision
		resourceAvailable = row.Active
	case "role":
		var row Role
		if err := query.First(&row, "id = ?", ref.ID).Error; err != nil {
			return receiptReadbackLookupFailure(err)
		}
		version = row.Revision
	case "grant":
		var row Grant
		if err := query.First(&row, "id = ?", ref.ID).Error; err != nil {
			return receiptReadbackLookupFailure(err)
		}
		if row.EmployeeID != ref.EmployeeID || row.BrandID != ref.BrandID || row.ModuleID != ref.ModuleID || row.ApplicationID != ref.ApplicationID {
			return receiptReadbackMismatch, facts, nil
		}
		version, facts.expectedState = row.Revision, row.Status
		var target Employee
		if actor.Superadmin {
			// The existing superadmin GET requires the target and brand to
			// exist, even if inactive. Their status does not affect access.
			// The actor's locked admin flag is the authorization fence.
			if err := tx.Select("id").First(&target, "id = ?", ref.EmployeeID).Error; err != nil {
				return receiptReadbackLookupFailure(err)
			}
			var brand Brand
			if err := tx.Select("id", "epoch").First(&brand, "id = ?", ref.BrandID).Error; err != nil {
				return receiptReadbackLookupFailure(err)
			}
			facts.brandEpoch = brand.Epoch
		} else {
			if err := query.First(&target, "id = ?", ref.EmployeeID).Error; err != nil {
				return receiptReadbackLookupFailure(err)
			}
			healthy, epoch, _, err := receiptResourceHealth(query, ref, "")
			if err != nil {
				return receiptReadbackLookupFailure(err)
			}
			facts.brandEpoch = epoch
			resourceAvailable = healthy && target.Status == "ACTIVE"
		}
	case "file":
		return inspectReceiptFileReadback(query, ref, actor, hadAccess)
	}

	if version < *receipt.ResultRevision || (hadAccess && version == *receipt.ResultRevision && evidence.ExpectedState != facts.expectedState) {
		return receiptReadbackMismatch, facts, nil
	}
	if actor.Superadmin || selfReadback {
		facts.permissionReference = "SUPERADMIN"
		if selfReadback {
			facts.permissionReference = "ACTIVE_SELF"
		}
		return receiptAccessAllowed, facts, nil
	}
	if hadAccess && evidence.PermissionReference == "SUPERADMIN" && resourceAvailable {
		return receiptAccessRevoked, facts, nil
	}
	return receiptAccessIneligible, facts, nil
}

func receiptReadbackLookupFailure(err error) (receiptReadbackDecision, receiptReadbackFacts, error) {
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return receiptReadbackMismatch, receiptReadbackFacts{}, nil
	}
	return receiptAccessIneligible, receiptReadbackFacts{}, err
}

func receiptResourceHealth(query *gorm.DB, ref operationResultReference, action string) (bool, int64, string, error) {
	var brand Brand
	if err := query.First(&brand, "id = ?", ref.BrandID).Error; err != nil {
		return false, 0, "", err
	}
	var application Application
	if err := query.First(&application, "id = ?", ref.ApplicationID).Error; err != nil {
		return false, 0, "", err
	}
	var opening BrandApplication
	if err := query.First(&opening, "brand_id = ? AND application_id = ?", ref.BrandID, ref.ApplicationID).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return false, brand.Epoch, "", nil
		}
		return false, 0, "", err
	}
	healthy := brand.Status == "ACTIVE" && application.Active && !retiredReportApplication(application.ID) && application.ModuleID == ref.ModuleID && opening.Active
	if action != "" && !contains(application.Actions, action) {
		healthy = false
	}
	return healthy, brand.Epoch, digest([]int64{brand.Revision, application.Revision, opening.Revision}), nil
}

func inspectReceiptFileReadback(query *gorm.DB, ref operationResultReference, actor Employee, hadAccess bool) (receiptReadbackDecision, receiptReadbackFacts, error) {
	var facts receiptReadbackFacts
	var file FileRecord
	if err := query.First(&file, "id = ?", ref.ID).Error; err != nil {
		return receiptReadbackLookupFailure(err)
	}
	if file.BrandID != ref.BrandID || file.ModuleID != ref.ModuleID || file.ApplicationID != ref.ApplicationID ||
		ref.Version == nil || file.Version != *ref.Version {
		return receiptReadbackMismatch, facts, nil
	}
	const action = "file.metadata.read"
	healthy, epoch, resourceRef, err := receiptResourceHealth(query, ref, action)
	if err != nil {
		return receiptReadbackLookupFailure(err)
	}
	facts.brandEpoch = epoch
	if !healthy {
		return receiptAccessIneligible, facts, nil
	}
	permissionRef, err := receiptFilePermission(query, ref, actor, epoch, action)
	if err != nil {
		return receiptAccessIneligible, facts, err
	}
	if permissionRef != "" {
		facts.permissionReference = digest([]string{resourceRef, permissionRef})
		return receiptAccessAllowed, facts, nil
	}
	if hadAccess {
		return receiptAccessRevoked, facts, nil
	}
	return receiptAccessIneligible, facts, nil
}

// This is the actor-specific portion of the file metadata read policy. Its
// caller has already checked employee activity, object identity, and that the
// brand/application/opening still allow this action. Missing rows here mean
// loss of this employee's entitlement, not disappearance of the object.
func receiptFilePermission(query *gorm.DB, ref operationResultReference, actor Employee, epoch int64, action string) (string, error) {
	if actor.Superadmin {
		return "SUPERADMIN", nil
	}
	var brandMember BrandMembership
	err := query.First(&brandMember, "employee_id = ? AND brand_id = ?", actor.ID, ref.BrandID).Error
	if errors.Is(err, gorm.ErrRecordNotFound) || err == nil && (!brandMember.Active || !brandMember.Confirmed || brandMember.Epoch != epoch) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	var moduleMember ModuleMembership
	err = query.First(&moduleMember, "employee_id = ? AND brand_id = ? AND module_id = ?", actor.ID, ref.BrandID, ref.ModuleID).Error
	if errors.Is(err, gorm.ErrRecordNotFound) || err == nil && (!moduleMember.Active || !moduleMember.Confirmed || moduleMember.Epoch != epoch) {
		return "", nil
	}
	if err != nil {
		return "", err
	}

	var grants []Grant
	if err := query.Where("employee_id = ? AND brand_id = ? AND module_id = ? AND application_id = ? AND epoch = ? AND status = ?",
		actor.ID, ref.BrandID, ref.ModuleID, ref.ApplicationID, epoch, "ACTIVE").Order("id").Find(&grants).Error; err != nil {
		return "", err
	}
	at := now()
	for _, grant := range grants {
		if grant.StartsAt == nil || grant.StartsAt.After(at) {
			continue
		}
		if grant.ExpiresAt != nil && !grant.ExpiresAt.After(at) {
			continue
		}
		if contains(grant.Actions, action) {
			return digest([]any{brandMember.Revision, moduleMember.Revision, grant.ID, grant.Revision}), nil
		}
		if grant.RoleID == nil {
			continue
		}
		var role Role
		err := query.First(&role, "id = ?", *grant.RoleID).Error
		if errors.Is(err, gorm.ErrRecordNotFound) {
			continue
		}
		if err != nil {
			return "", err
		}
		for _, permission := range role.Permissions {
			if permission.ModuleID == ref.ModuleID && permission.ApplicationID == ref.ApplicationID && permission.Action == action {
				return digest([]any{brandMember.Revision, moduleMember.Revision, grant.ID, grant.Revision, role.ID, role.Revision}), nil
			}
		}
	}
	return "", nil
}
