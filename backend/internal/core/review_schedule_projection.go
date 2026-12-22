package core

import (
	"errors"
	"gorm.io/gorm"
	"time"
)

// Read existing schedule/execution facts. GET never writes a workspace cache.
func projectReviewSchedule(db *gorm.DB, out, stored map[string]any, row serviceTaskWorkspace, binding serviceTaskBinding, scope workspaceScope) (bool, error) {
	id, present := stored["schedule_id"]
	dueValue, hasDue := stored["scheduled_for"]
	if !hasDue {
		if present {
			return false, nil
		}
		return true, nil
	}
	due, ok := dueValue.(string)
	if !ok {
		return false, nil
	}
	at, err := time.Parse(time.RFC3339Nano, due)
	if err != nil {
		return false, nil
	}
	scheduleID, _ := id.(string)
	if present && (!validID(scheduleID) || binding.ExecutionID == "") {
		return false, nil
	}
	unknown := func() (bool, error) {
		out["state"] = "UNKNOWN"
		out["scheduled_for"] = at.UTC().Format(time.RFC3339Nano)
		return true, nil
	}
	if binding.ExecutionID == "" {
		return unknown()
	}
	var plan reviewSchedule
	query := db.Where("task_id = ? AND employee_id = ? AND brand_id = ? AND application_id = ? AND execution_id = ?", row.TaskID, row.EmployeeID, scope.brand, scope.app, binding.ExecutionID)
	if present {
		query = query.Where("id = ?", scheduleID)
	}
	if err := query.Take(&plan).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			if !present {
				return unknown()
			}
			return false, nil
		}
		return false, err
	}
	if !at.Equal(plan.DueAt) || plan.EmployeeID != row.EmployeeID || plan.TaskID != row.TaskID || plan.BrandID != scope.brand || plan.ApplicationID != scope.app || plan.ExecutionID != binding.ExecutionID {
		return false, nil
	}
	var execution Execution
	if err := db.Take(&execution, "id = ?", binding.ExecutionID).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return false, nil
		}
		return false, err
	}
	if !binding.matchesExecution(execution) {
		return false, nil
	}
	switch plan.Status {
	case "SCHEDULED":
		if execution.State != "SCHEDULED" {
			return false, nil
		}
	case "DISPATCHED":
		if execution.State == "SCHEDULED" {
			return false, nil
		}
	case "CANCELLED", "BLOCKED":
		if execution.State != "CANCELLED" {
			return false, nil
		}
	default:
		return false, nil
	}
	out["schedule_id"] = plan.ID
	out["execution_id"] = binding.ExecutionID
	out["scheduled_for"] = plan.DueAt.UTC().Format(time.RFC3339Nano)
	out["schedule_status"] = plan.Status
	if execution.Kind == browserReviewKind {
		if !projectBrowserReviewState(out, stored, binding, execution) {
			return false, nil
		}
		if plan.Status == "BLOCKED" {
			out["state"] = "BLOCKED"
		}
		return true, nil
	}
	if contains([]string{"AWAITING_ORIGINAL", "PREPARED", "SCHEDULED", "BLOCKED", "CANCELLED", "UNKNOWN"}, resultTextState(stored)) {
		state := plan.Status
		if plan.Status == "DISPATCHED" {
			state = execution.State
			if !contains([]string{"QUEUED", "CLAIMED", "RUNNING", "WAITING_FOR_USER", "AUTH_EXPIRED", "UPLOAD_PENDING", "VALIDATING", "FAILED", "CANCELLED"}, state) {
				state = "UNKNOWN"
			}
		}
		out["state"] = state
	}
	return true, nil
}

func resultTextState(value map[string]any) string { state, _ := value["state"].(string); return state }
