package core

import "gorm.io/gorm"

// The principal identifies the actor (possibly an administrator or a worker).
// The persisted assignment identifies the owner. Never copy the report or
// envelope wholesale: they also carry lease, account and payload references.
func auditExecution(tx *gorm.DB, p Principal, action string, ex Execution, outcome string, details map[string]any) error {
	if details == nil {
		details = map[string]any{}
	}
	details["execution_id"] = ex.ID
	if ex.SourceApplication != "ops-p4-review" {
		// Preserve the previous events and attribution for non-review applications.
		if action == "automation.execution.claim" {
			return nil
		}
		delete(details, "event_revision")
		return audit(tx, p, action, ex.BrandID, "", outcome, details)
	}
	details["execution_revision"] = ex.Revision
	if validID(ex.EmployeeID) {
		details["employee_id"] = ex.EmployeeID
	}
	if module := serviceModules[ex.SourceApplication]; module != "" {
		details["module_id"] = module
	}
	if task := mapString(ex.Envelope, "task_id"); validID(task) {
		details["task_id"] = task
	}
	app := mapString(ex.Envelope, "application_id")
	if !validID(app) {
		app = ""
	}
	return audit(tx, p, action, ex.BrandID, app, outcome, details)
}

// The approval and its redemption share a grant, even across worker restarts.
func auditReviewGrant(tx *gorm.DB, p Principal, action string, g reviewSessionGrant) error {
	return audit(tx, p, action, g.BrandID, g.ApplicationID, "success", reviewGrantAuditFields(g))
}
func reviewGrantAuditFields(g reviewSessionGrant) map[string]any {
	return map[string]any{
		"module_id": "P4", "task_id": g.TaskID, "execution_id": g.ExecutionID, "employee_id": g.EmployeeID,
	}
}
