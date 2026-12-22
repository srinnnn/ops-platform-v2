package core

import (
	"encoding/json"
	"errors"
	"time"

	"gorm.io/gorm"
)

// Request-only metadata participates in the submit digest, never the worker envelope.
func dispatchEnvelope(request map[string]any) map[string]any {
	if _, ok := request["browser_setup"]; !ok {
		return request
	}
	body := copyMap(request)
	delete(body, "browser_setup")
	return body
}

// P4 pins the setup in the private task before dispatch. A workspace created
// before that protocol has no digest and retains its original replay contract.
func checkBrowserSetupDigest(payload workspaceJSON, request map[string]any) error {
	var stored struct {
		Task struct {
			Signature json.RawMessage `json:"_browser_setup_digest"`
		} `json:"task"`
	}
	conflict := fail("IDEMPOTENCY_CONFLICT", 409)
	if json.Unmarshal([]byte(payload), &stored) != nil {
		return conflict
	}
	if stored.Task.Signature == nil {
		return nil
	}
	var signature string
	setup, ok := request["browser_setup"].(map[string]any)
	if !ok || json.Unmarshal(stored.Task.Signature, &signature) != nil || signature != digest(setup) {
		return conflict
	}
	return nil
}

// Keep the existing gate and acknowledgement intact. Only a verified, effective
// grant may coexist with this employee's new browser review.
func checkBrowserSetupGate(tx *gorm.DB, p Principal) error {
	gate, err := reserveOperationGate(tx, p.EmployeeID)
	if err != nil {
		return err
	}
	blocked := fail("OPERATION_GATE_OCCUPIED", 409)
	if gate.LeaseExpiresAt != nil {
		return blocked
	}
	if gate.OperationIDHash == nil {
		return nil
	}
	row, err := lockOperationReceipt(tx, *gate.OperationIDHash)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return blocked
	}
	if err != nil {
		return err
	}
	if !gateOwnsReceipt(gate, row) || row.OperationType != "employee.grant.create" ||
		row.State != receiptCommitted || row.AcknowledgementState != receiptUnacknowledged ||
		row.ErrorCode != nil || receiptOperationHash(row.OperationID) != row.OperationIDHash {
		return blocked
	}
	ref := receiptResultReference(row)
	evidence, ok := originalReadbackEvidence(row, ref)
	if !ok || evidence.ExpectedState != "ACTIVE" {
		return blocked
	}
	actor, err := lockWorkflowTemplateActor(tx, p)
	if err != nil {
		return err
	}
	decision, facts, err := inspectOperationReadback(tx, row, actor, true)
	if err != nil {
		return err
	}
	if decision != receiptAccessAllowed || facts.expectedState != "ACTIVE" ||
		evidence.BrandEpoch != facts.brandEpoch || evidence.PermissionReference != facts.permissionReference {
		return blocked
	}
	// Admin readback also covers disabled targets. Those grants are not effective.
	healthy, epoch, _, err := receiptResourceHealth(lock(tx).Session(&gorm.Session{}), ref, "")
	if err != nil {
		return err
	}
	if !healthy || epoch != facts.brandEpoch {
		return blocked
	}
	var target Employee
	if err := lock(tx).Select("status").Take(&target, "id = ?", ref.EmployeeID).Error; err != nil {
		return err
	}
	var grant Grant
	if err := lock(tx).Take(&grant, "id = ?", ref.ID).Error; err != nil {
		return err
	}
	if target.Status != "ACTIVE" || grant.Status != "ACTIVE" || grant.Revision != *row.ResultRevision ||
		grant.Epoch != facts.brandEpoch || grant.GrantedBy != p.EmployeeID {
		return blocked
	}
	return checkBrowserGrantAccess(tx, grant)
}

// authorizeAccess accepts any matching grant. This exception needs the exact
// grant named by the receipt, even when another grant covers the same action.
func checkBrowserGrantAccess(tx *gorm.DB, grant Grant) error {
	blocked := fail("OPERATION_GATE_OCCUPIED", 409)
	var brand BrandMembership
	if err := lock(tx).Take(&brand, "employee_id = ? AND brand_id = ?", grant.EmployeeID, grant.BrandID).Error; err != nil {
		return authorizationLookup(err, "OPERATION_GATE_OCCUPIED", 409)
	}
	if !brand.Active || !brand.Confirmed || brand.Epoch != grant.Epoch {
		return blocked
	}
	var module ModuleMembership
	if err := lock(tx).Take(&module, "employee_id = ? AND brand_id = ? AND module_id = ?", grant.EmployeeID, grant.BrandID, grant.ModuleID).Error; err != nil {
		return authorizationLookup(err, "OPERATION_GATE_OCCUPIED", 409)
	}
	if !module.Active || !module.Confirmed || module.Epoch != grant.Epoch {
		return blocked
	}
	actions := grant.Actions
	if grant.RoleID != nil {
		if len(actions) != 0 {
			return blocked
		}
		var role Role
		if err := lock(tx).Take(&role, "id = ?", *grant.RoleID).Error; err != nil {
			return authorizationLookup(err, "OPERATION_GATE_OCCUPIED", 409)
		}
		for _, permission := range role.Permissions {
			if permission.ModuleID == grant.ModuleID && permission.ApplicationID == grant.ApplicationID {
				actions = append(actions, permission.Action)
			}
		}
	}
	var app Application
	if err := lock(tx).Select("actions").Take(&app, "id = ?", grant.ApplicationID).Error; err != nil {
		return authorizationLookup(err, "OPERATION_GATE_OCCUPIED", 409)
	}
	for _, action := range actions {
		if !contains(app.Actions, action) {
			return blocked
		}
	}
	at := now()
	if !mgActions(actions) || grant.StartsAt == nil || grant.StartsAt.After(at) || (grant.ExpiresAt != nil && !grant.ExpiresAt.After(at)) {
		return blocked
	}
	return nil
}

func browserNotificationInput(raw any) (taskNotificationInput, string, error) {
	var input taskNotificationInput
	data, ok := raw.(map[string]any)
	invalid := fail("VALIDATION_ERROR", 422)
	if !ok || data["enabled"] != true {
		return input, "", invalid
	}
	kind, _ := data["kind"].(string)
	input.RecipientID, _ = data["recipient_id"].(string)
	if (kind != "person" && kind != "group") || !recipientUUID.MatchString(input.RecipientID) {
		return input, "", invalid
	}
	for key, value := range data {
		switch key {
		case "enabled", "kind", "recipient_id":
		case "remind_at":
			text, _ := value.(string)
			at, err := time.Parse(time.RFC3339Nano, text)
			if err != nil || at.IsZero() {
				return input, "", invalid
			}
			input.RemindAt = &at
		case "include_result":
			if value != true || kind != "person" {
				return input, "", invalid
			}
			input.IncludeResult = true
		case "additional_recipient_ids":
			ids, ok := value.([]any)
			if !ok || len(ids) == 0 || len(ids) > 19 || data["include_result"] != true {
				return input, "", invalid
			}
			seen := map[string]bool{input.RecipientID: true}
			for _, item := range ids {
				id, _ := item.(string)
				if !recipientUUID.MatchString(id) || seen[id] {
					return input, "", invalid
				}
				seen[id] = true
				input.AdditionalRecipientIDs = append(input.AdditionalRecipientIDs, id)
			}
		default:
			return input, "", invalid
		}
	}
	return input, kind, nil
}

// The enclosing transaction includes the execution, binding, optional schedule,
// audits, name and notification. The schedule owns its independent advance reminder.
func (a *App) saveBrowserSetup(tx *gorm.DB, p Principal, id string, raw any) error {
	setup, ok := raw.(map[string]any)
	notification, present := setup["notification"]
	if !ok || len(setup) != 2 || !present {
		return fail("VALIDATION_ERROR", 422)
	}
	name, _ := setup["display_name"].(string)
	name, err := normalizeExecutionDisplayName(name)
	if err != nil {
		return err
	}
	if err := checkBrowserSetupGate(tx, p); err != nil {
		return err
	}
	ex, app, err := executionDisplayNameOwner(tx, p, id)
	if err != nil {
		return err
	}
	if err := tx.Take(&SchemaMigration{}, "version = ?", executionDisplayNameSchema).Error; err != nil {
		return fail("EXECUTION_DISPLAY_NAME_MIGRATION_REQUIRED", 503)
	}
	if _, err := persistExecutionDisplayName(tx, p, ex, app, name); err != nil || notification == nil {
		return err
	}
	input, kind, err := browserNotificationInput(notification)
	if err != nil {
		return err
	}
	if a.Config.TaskNotifications == nil {
		return fail("TASK_NOTIFICATION_NOT_AVAILABLE", 503)
	}
	if err := validateTaskNotificationRequestSchema(tx); err != nil {
		return err
	}
	ex, err = a.notificationExecution(tx, p, id)
	if err != nil {
		return err
	}
	binding, err := a.notificationBinding(tx, ex, input.RecipientID)
	if err != nil {
		return err
	}
	if binding.Kind != kind {
		return fail("TASK_NOTIFICATION_RECIPIENT_INVALID", 422)
	}
	_, err = a.persistTaskNotification(tx, p, ex, binding, input)
	return err
}
