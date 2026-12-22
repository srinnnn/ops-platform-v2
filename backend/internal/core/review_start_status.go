package core

import (
	"errors"
	"net/http"
	"strings"

	"gorm.io/gorm"
)

// Only the employee detail read projects launch availability. Never infer it from
// producer JSON or disclose another execution's identity when the store is busy.
func (a *App) projectReviewStart(db *gorm.DB, p Principal, binding serviceTaskBinding, detail map[string]any) {
	if detail["execution_device"] == "browser" {
		delete(detail, "start_status")
		return
	}
	detail["start_status"] = "UNAVAILABLE"
	if binding.ExecutionID == "" || binding.ExecutionID != detail["execution_id"] ||
		!a.reviewScopeEnabled(binding.BrandID, binding.ApplicationID) || a.requirePortableReviewTrust(binding.BrandID, binding.ApplicationID) != nil ||
		authorize(db, p, binding.BrandID, "P4", binding.ApplicationID, "execute") != nil {
		return
	}
	var ex Execution
	if db.Take(&ex, "id = ?", binding.ExecutionID).Error != nil || !binding.matchesExecution(ex) || ex.Kind != "EMPLOYEE_AGENT" {
		return
	}
	if ex.State != detail["state"] || ex.ResourceID != "" {
		if detail["state"] == "QUEUED" && contains([]string{"CLAIMED", "RUNNING", "WAITING_FOR_USER", "AUTH_EXPIRED", "UPLOAD_PENDING", "VALIDATING", "FAILED", "CANCELLED"}, ex.State) {
			detail["state"] = ex.State
			delete(detail, "start_status")
		}
		return
	}
	detail["start_status"] = a.reviewStartStatus(db, binding, ex)
}

func (a *App) reviewStartStatus(db *gorm.DB, binding serviceTaskBinding, ex Execution) string {
	if binding.ExpiresAt == nil || !binding.ExpiresAt.After(now()) || !ex.ExpiresAt.After(now()) {
		return "EXPIRED"
	}

	// An automatic grant blocks manual approval even after expiry (lockReviewStart).
	// A manual challenge that expired before redemption does not.
	var grant reviewSessionGrant
	err := db.Where("execution_id = ? AND (resource_id LIKE ? OR (expires_at > ? AND (credential_hash IS NOT NULL OR redeem_by > ?)))",
		ex.ID, reviewStartPrefix+"%", now(), now()).Order("expires_at DESC").Take(&grant).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return "MANUAL"
	}
	if err != nil || grant.EmployeeID != binding.EmployeeID || grant.BrandID != binding.BrandID || grant.ApplicationID != binding.ApplicationID || grant.TaskID != binding.TaskID {
		return "UNAVAILABLE"
	}
	if !grant.ExpiresAt.After(now()) {
		return "EXPIRED"
	}
	if err := checkReviewSessionLogin(db, grant); err != nil {
		var api *APIError
		if errors.As(err, &api) && api.Code == "REVIEW_START_WINDOW_EXPIRED" {
			return "EXPIRED"
		}
		return "UNAVAILABLE"
	}
	status := "AUTHORIZED"
	if strings.HasPrefix(grant.ResourceID, reviewStartPrefix) {
		if _, err := a.reviewStartDevice(db, grant); err != nil {
			return "UNAVAILABLE"
		}
		status = "AUTO"
	}
	if ex.State == "QUEUED" {
		var account AccountLock
		err := db.Take(&account, "account_ref = ?", ex.AccountRef).Error
		if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) || account.ExecutionID == ex.ID {
			return "UNAVAILABLE"
		}
		if account.ExecutionID != "" {
			return "STORE_BUSY"
		}
	}
	return status
}

func (a *App) readReviewStart(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	id := r.PathValue("execution_id")
	if p.Kind != "employee" || !validID(id) || a.Config.SharedWorkload == nil {
		return nil, fail("PERMISSION_DENIED", 403)
	}
	var ex Execution
	if err := authorizationLookup(tx.Take(&ex, "id = ? AND employee_id = ?", id, p.EmployeeID).Error, "RESOURCE_NOT_FOUND", 404); err != nil {
		return nil, err
	}
	task := mapString(ex.Envelope, "task_id")
	app := mapString(ex.Envelope, "application_id")
	capability := chromeCapability(ex.BrandID, app)
	if capability == "" || !a.registeredPilotScope(ex.BrandID, app) {
		return nil, fail("RESOURCE_NOT_FOUND", 404)
	}
	g := reviewSessionGrant{EmployeeID: p.EmployeeID, TaskID: task, ExecutionID: id, BrandID: ex.BrandID, ApplicationID: app}
	if _, err := a.reviewSessionExecution(tx, g); err != nil {
		return nil, err
	}
	if r.URL.RawQuery != "" {
		if err := requireBoundDeviceEmployee(tx, p); err != nil {
			return nil, err
		}
		if err := a.checkChromeDispatch(tx, p.EmployeeID, ex.BrandID, app, task, id, nil); err != nil {
			return nil, err
		}
		return a.readChromeAssignment(tx, r, g)
	}
	var binding serviceTaskBinding
	if err := authorizationLookup(tx.Take(&binding, "id = ? AND execution_id = ?", bindingID(a.Config.SharedWorkload.ServiceID, task), id).Error, "RESOURCE_NOT_FOUND", 404); err != nil {
		return nil, err
	}
	status := "UNAVAILABLE"
	if (ex.State == "QUEUED" || ex.State == "SCHEDULED") && ex.ResourceID == "" {
		status = a.reviewStartStatus(tx, binding, ex)
	}
	out := map[string]any{"execution_id": id, "task_id": task, "start_status": status}
	if status == "MANUAL" && a.checkChromeDispatch(tx, p.EmployeeID, ex.BrandID, app, task, id, nil) == nil {
		out[capability] = true
	} else if capability == chromeRitualsScope && (status == "AUTO" || status == "STORE_BUSY") {
		var grant reviewSessionGrant
		if err := tx.Where("execution_id = ? AND employee_id = ? AND resource_id LIKE ?", id, p.EmployeeID, reviewStartPrefix+"%").Limit(1).Find(&grant).Error; err != nil {
			return nil, err
		}
		if grant.ExecutionID != "" {
			in, err := reviewAssignment(tx, grant)
			if err != nil {
				return nil, err
			}
			if in.chromeScope() == capability {
				out[capability] = true
			}
		}
	}
	return reviewStartResponse(out), nil
}
