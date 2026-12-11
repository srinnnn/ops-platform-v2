package core

import (
	"encoding/json"
	"errors"
	"gorm.io/gorm"
	"time"
)

func releasedScheduleDue(raw []byte) (*time.Time, error) {
	var body map[string]any
	if json.Unmarshal(raw, &body) != nil {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	value, present := body["scheduled_for"]
	if !present || value == nil {
		return nil, nil
	}
	text, ok := value.(string)
	if !ok {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	due, err := time.Parse(time.RFC3339Nano, text)
	if err != nil {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	return &due, nil
}

// Serialize immediate submission against the same workspace row used by P4's
// reservation. The binding lock still guarantees only one Core execution.
func (a *App) lockReleasedImmediateSchedule(db *gorm.DB, body map[string]any) error {
	scope := workspaceScope{service: a.Config.SharedWorkload.ServiceID, module: "P4", brand: mapString(body, "brand_id"), app: mapString(body, "application_id")}
	var row serviceTaskWorkspace
	if err := lock(db).Take(&row, "task_key = ?", scope.key("task", mapString(body, "task_id"))).Error; err != nil {
		return err
	}
	due, err := releasedScheduleDue([]byte(row.Summary))
	if err != nil {
		return err
	}
	if due != nil {
		return fail("TASK_ALREADY_SCHEDULED", 409)
	}
	return nil
}

func (a *App) checkReleasedScheduleReplace(db *gorm.DB, scope workspaceScope, row serviceTaskWorkspace, in replaceWorkspaceRequest) error {
	before, err := releasedScheduleDue([]byte(row.Summary))
	if err != nil {
		return err
	}
	after, err := releasedScheduleDue(in.Summary)
	if err != nil {
		return err
	}
	var payload struct {
		Task json.RawMessage `json:"task"`
	}
	if json.Unmarshal(in.Payload, &payload) != nil {
		return fail("VALIDATION_ERROR", 422)
	}
	taskDue, err := releasedScheduleDue(payload.Task)
	if err != nil {
		return err
	}
	if (after == nil) != (taskDue == nil) || after != nil && !after.Equal(*taskDue) {
		return fail("VALIDATION_ERROR", 422)
	}
	if before != nil && after == nil {
		return fail("TASK_ALREADY_SCHEDULED", 409)
	}
	if after == nil || before != nil && before.Equal(*after) {
		return nil
	}
	var binding serviceTaskBinding
	if err := db.Take(&binding, "id = ?", bindingID(scope.service, row.TaskID)).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil
		}
		return err
	}
	if binding.ExecutionID == "" {
		return nil
	}
	var plan reviewSchedule
	if err := db.Take(&plan, "task_id = ? AND employee_id = ? AND brand_id = ? AND application_id = ? AND execution_id = ?", row.TaskID, row.EmployeeID, scope.brand, scope.app, binding.ExecutionID).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return fail("TASK_ALREADY_DISPATCHED", 409)
		}
		return err
	}
	if !plan.DueAt.Equal(*after) {
		return fail("REVIEW_SCHEDULE_CONFLICT", 409)
	}
	return nil
}
