package core

import (
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"

	"gorm.io/gorm"
)

type reviewRecoveryAction struct {
	DeviceConfirmation *bapeDeviceConfirmation `json:"device_confirmation,omitempty"`
	Brand              string                  `json:"brand_id"`
	Task               string                  `json:"task_id"`
	Action             string                  `json:"action"`
	Revision           int64                   `json:"expected_revision"`
	Key                string                  `json:"idempotency_key"`
}

func (a *App) registeredClosureKey(ex Execution, res Resource) string {
	return digest([]any{"service", a.Config.SharedWorkload.ServiceID, reviewClosureScope, reviewClosureKey(ex, res)})
}

func releaseTimingKey(id string) string { return digest([]string{"core.review-release.v1", id}) }

// Measure from the trusted stop receipt. A queued task's age includes time
// spent waiting for the employee and must not be counted as recovery time.
func recordReviewRelease(tx *gorm.DB, ex Execution, registered time.Time) error {
	at := now()
	if registered.IsZero() || registered.After(at) {
		return nil
	}
	seconds := int64(at.Sub(registered) / time.Second)
	return tx.Create(&IdempotencyRecord{KeyHash: releaseTimingKey(ex.ID), Owner: newID(), RequestHash: digest(seconds), Response: string(mustJSON(seconds)), CreatedAt: at}).Error
}

func reviewRecoveryMode(ex Execution) string {
	if ex.RecoveryRef != "" && (ex.ClosureState == "RECEIVED" || ex.State == "CANCELLED") {
		return "MANUAL"
	}
	if ex.ClosureState == "RECEIVED" {
		return "AUTO"
	}
	return "NONE"
}
func reviewSuffix(id string) string {
	if !validID(id) || len(id) < 6 {
		return ""
	}
	return id[len(id)-6:]
}

func (a *App) reviewRecovery(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	id := r.PathValue("execution_id")
	if p.Kind != "employee" || !validID(id) || a.Config.SharedWorkload == nil {
		return nil, fail("PERMISSION_DENIED", 403)
	}
	login, err := readLoginSessionDB(tx, r)
	if err != nil {
		return nil, err
	}
	if login.EmployeeID != p.EmployeeID {
		return nil, fail("PERMISSION_DENIED", 403)
	}
	write := r.Method == http.MethodPost
	in := reviewRecoveryAction{Brand: r.URL.Query().Get("brand_id")}
	if write {
		if err := a.checkCSRF(r, login); err != nil {
			return nil, err
		}
		r.Body = http.MaxBytesReader(nil, r.Body, 4096)
		in = reviewRecoveryAction{}
		if err := decode(r, &in); err != nil {
			return nil, err
		}
		if !validID(in.Task) || !contains([]string{"CANCEL", "UNLOCK", "ARCHIVE"}, in.Action) || in.Revision < 1 {
			return nil, fail("VALIDATION_ERROR", 422)
		}
	}
	if !validID(in.Brand) {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	var ex Execution
	if err := authorizationLookup(tx.Take(&ex, "id = ? AND brand_id = ?", id, in.Brand).Error, "RESOURCE_NOT_FOUND", 404); err != nil {
		return nil, err
	}
	adminErr := requireAdmin(tx, p)
	if adminErr != nil && (!isAuthorizationDenial(adminErr) || ex.EmployeeID != p.EmployeeID || in.Action == "UNLOCK" || in.Action == "ARCHIVE") {
		return nil, adminErr
	}
	app, task := mapString(ex.Envelope, "application_id"), mapString(ex.Envelope, "task_id")
	if !a.supportsReviewStart(ex.BrandID, app) || ex.Kind != "EMPLOYEE_AGENT" || !validID(task) || write && task != in.Task {
		return nil, fail("RESOURCE_NOT_FOUND", 404)
	}
	if err := authorize(tx, p, in.Brand, "P4", app, "view"); err != nil {
		return nil, err
	}
	execute := authorize(tx, p, in.Brand, "P4", app, "execute")
	if write && execute != nil {
		return nil, execute
	}
	shop := releasedReviewShop(in.Brand)
	if app == bapeToolkitApp {
		shop, _ = registeredPilotShop(in.Brand, app)
	}
	var binding serviceTaskBinding
	service := a.Config.SharedWorkload.ServiceID
	if err := authorizationLookup(tx.Take(&binding, "id = ? AND execution_id = ?", bindingID(service, task), id).Error, "RESOURCE_NOT_FOUND", 404); err != nil {
		return nil, err
	}
	if binding.ServiceID != service || binding.Revoked || !binding.matchesExecution(ex) || shop == "" || ex.AccountRef != digest([]string{in.Brand, shop}) || mapString(ex.Envelope, "target_account_ref") != ex.AccountRef {
		return nil, fail("RESOURCE_NOT_FOUND", 404)
	}
	// Use the same resource -> execution -> account order as claims and events.
	var res Resource
	if ex.ResourceID != "" {
		if err := authorizationLookup(lock(tx).Take(&res, "id = ?", ex.ResourceID).Error, "RESOURCE_NOT_FOUND", 404); err != nil {
			return nil, err
		}
	}
	var current Execution
	if err := lock(tx).Take(&current, "id = ?", id).Error; err != nil {
		return nil, err
	}
	if current.ResourceID != res.ID || current.AccountRef != ex.AccountRef || !binding.matchesExecution(current) || current.Kind != ex.Kind {
		return nil, fail("RECOVERY_STATE_CONFLICT", 409)
	}
	ex = current
	var account AccountLock
	if err := lock(tx).Take(&account, "account_ref = ?", ex.AccountRef).Error; err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, err
	}
	// Recheck authority after waiting for the assignment locks. Keep all
	// participating rows locked through the same transaction as the audit.
	if write {
		currentDB := lock(tx).Session(&gorm.Session{})
		var currentBinding serviceTaskBinding
		if err := authorizationLookup(currentDB.Take(&currentBinding, "id = ? AND execution_id = ?", binding.ID, id).Error, "RESOURCE_NOT_FOUND", 404); err != nil {
			return nil, err
		}
		if currentBinding.Revoked || currentBinding.ServiceID != service || !currentBinding.matchesExecution(ex) || currentBinding.Revision != binding.Revision {
			return nil, fail("RECOVERY_STATE_CONFLICT", 409)
		}
		if in.Action == "UNLOCK" || in.Action == "ARCHIVE" || p.EmployeeID != ex.EmployeeID {
			if err := requireAdmin(currentDB, p); err != nil {
				return nil, err
			}
		}
		for _, action := range []string{"view", "execute"} {
			if err := authorize(currentDB, p, in.Brand, "P4", app, action); err != nil {
				return nil, err
			}
		}
		active, err := readLoginSessionDB(currentDB, r)
		if err != nil {
			return nil, err
		}
		if active.EmployeeID != p.EmployeeID {
			return nil, fail("PERMISSION_DENIED", 403)
		}
		if err := a.checkCSRF(r, active); err != nil {
			return nil, err
		}
		if in.Action == "ARCHIVE" {
			return a.approveBapeArchive(tx, p, active, in, ex, res, account, currentBinding)
		}
	}
	held := account.ExecutionID == id
	suffix, status, hb, err := a.reviewRecoveryDevice(tx, ex, res, held)
	if err != nil {
		return nil, err
	}
	if err := projectBapePickupExpiry(tx, &ex); err != nil {
		return nil, err
	}
	cancel := execute == nil && !held && ex.State == "QUEUED" && ex.ResourceID == "" && ex.LeaseID == "" && ex.Fence == 0 && ex.EventRevision == 0 && ex.ClosureState == ""
	var receipt IdempotencyRecord
	var proof reviewClosureProof
	var stopped *bapeExpiryEvidence
	var original bapeOriginalBrowser
	var phase string
	unlock := adminErr == nil && execute == nil && held && account.Fence == ex.Fence && suffix != "" &&
		ex.ClosureState == "" && ex.ResultRef == "" && ex.RecoveryRef == "" && ex.LeaseExpiresAt != nil && !ex.LeaseExpiresAt.After(now()) &&
		contains([]string{"RUNNING", "OUTCOME_UNKNOWN", "CLEANUP_PENDING", "CANCEL_REQUESTED"}, ex.State) &&
		res.EmployeeID == ex.EmployeeID && res.OwnerSubject == ex.EmployeeID && res.Kind == "EMPLOYEE_AGENT" && contains(res.Capabilities, "p4-session") && contains([]string{"BUSY", "OFFLINE", "QUARANTINED"}, res.State)
	if unlock {
		if err := a.requirePortableReviewTrust(ex.BrandID, app); err != nil {
			return nil, err
		}
		err := tx.Take(&receipt, "key_hash = ?", a.registeredClosureKey(ex, res)).Error
		if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, err
		}
		unlock = err == nil && json.Unmarshal([]byte(receipt.Response), &proof) == nil && proof.valid() && digest(proof) == receipt.RequestHash && proof.matches(ex, res) && proof.Failure == "BAPE_NO_EXPORT"
		if errors.Is(err, gorm.ErrRecordNotFound) && ex.EmployeeID == p.EmployeeID && ex.State == "OUTCOME_UNKNOWN" && ex.ErrorCode == "LEASE_EXPIRED" && res.State == "QUARANTINED" {
			stopped = a.bapeExpiredBeforeExport(tx, ex, res, binding, &original)
			unlock = stopped != nil && stopped.OriginalBrowser == ""
			if stopped != nil && stopped.OriginalBrowser != "" {
				phase = "REQUIRED"
			}
		}
	}
	if !write {
		if adminErr == nil && execute == nil && ex.EmployeeID == p.EmployeeID && suffix != "" && ex.State == "FAILED" &&
			ex.ErrorCode == "BAPE_NO_EXPORT" && ex.ClosureState == "RECEIVED" && ex.ResultRef == "" && validID(ex.RecoveryRef) &&
			ex.LeaseExpiresAt != nil && !ex.LeaseExpiresAt.After(now()) && res.State == "OFFLINE" && account.ExecutionID == "" && account.Fence == ex.Fence &&
			bapeScope(ex.BrandID, app) && a.requirePortableReviewTrust(ex.BrandID, app) == nil {
			stopped = a.bapeExpiredBeforeExport(tx, ex, res, binding, &original)
			if stopped != nil && stopped.OriginalBrowser != "" && matchesBapeFreeze(tx, ex, stopped) {
				phase = "RECEIVED"
			}
		}
		view := map[string]any{"execution_id": id, "task_id": task, "brand_id": ex.BrandID, "application_id": app, "shop_id": shop, "revision": ex.Revision, "state": ex.State, "store_held": held, "device_suffix": suffix, "device_status": status, "last_heartbeat_at": hb, "closure_received": ex.ClosureState == "RECEIVED", "can_cancel": cancel, "can_unlock": unlock, "recovery_mode": reviewRecoveryMode(ex)}
		if phase != "" && login.ExpiresAt.After(now()) {
			view["device_confirmation"] = map[string]string{"phase": phase, "challenge": original.challenge(login, phase, stopped)}
		} else if adminErr == nil && execute == nil && login.EmployeeID == ex.EmployeeID && suffix != "" && bapeScope(ex.BrandID, app) && a.bapeArchiveIncident(task, ex.ID) {
			if confirmation := a.bapeArchiveStatus(tx, login, ex, res, account, binding); confirmation != nil {
				view["device_confirmation"] = confirmation
			}
		}
		return reviewStartResponse(view), nil
	}
	return idem(tx, p, in.Key, "review.recovery:"+id, in, func() (any, error) {
		if err := revision(ex.Revision, in.Revision); err != nil {
			return nil, err
		}
		if in.DeviceConfirmation != nil {
			if phase != "REQUIRED" || in.Action != "UNLOCK" || !original.confirmed(login, stopped, in.DeviceConfirmation) {
				return nil, fail("RECOVERY_STATE_CONFLICT", 409)
			}
			unlock = true
		}
		before := ex.State
		ex.RecoveryRef = newID()
		switch {
		case in.Action == "CANCEL" && cancel:
			ex.State = "CANCELLED"
		case in.Action == "UNLOCK" && unlock:
			res.State = "READY"
			if stopped != nil {
				stopped.Recovery = ex.RecoveryRef
				receipt = stopped.freeze(ex.ID)
				if err := tx.Create(&receipt).Error; err != nil {
					return nil, err
				}
				proof.Failure, proof.ProofSHA256 = "BAPE_NO_EXPORT", receipt.RequestHash
				res.State = "OFFLINE"
			}
			account.ExecutionID = ""
			if err := tx.Save(&account).Error; err != nil {
				return nil, err
			}
			ex.State, ex.ErrorCode, ex.ClosureState = "FAILED", proof.Failure, "RECEIVED"
			res.Revision++
			if err := saveRevision(tx, &res); err != nil {
				return nil, err
			}
			if err := recordReviewRelease(tx, ex, receipt.CreatedAt); err != nil {
				return nil, err
			}
		default:
			return nil, fail("RECOVERY_STATE_CONFLICT", 409)
		}
		ex.Revision++
		if err := saveRevision(tx, &ex); err != nil {
			return nil, err
		}
		if err := audit(tx, p, "automation.review_recovery."+strings.ToLower(in.Action), in.Brand, app, "success", map[string]any{"execution_id": id, "task_id": task, "shop_id": shop, "device_suffix": suffix, "before": before, "after": ex.State, "mode": "MANUAL", "reason": map[string]string{"CANCEL": "UNCLAIMED", "UNLOCK": "BAPE_NO_EXPORT"}[in.Action], "proof_sha256": proof.ProofSHA256}); err != nil {
			return nil, err
		}
		return map[string]any{"execution_id": id, "revision": ex.Revision, "state": ex.State}, nil
	})
}

// A temporary session resource cannot prove that the bound computer is
// listening for new tasks. Require a fresh poll from that binding.
func (a *App) reviewRecoveryDevice(tx *gorm.DB, ex Execution, res Resource, held bool) (string, string, *time.Time, error) {
	var g reviewSessionGrant
	query := tx.Where("execution_id = ? AND employee_id = ? AND brand_id = ? AND application_id = ? AND task_id = ?", ex.ID, ex.EmployeeID, ex.BrandID, mapString(ex.Envelope, "application_id"), mapString(ex.Envelope, "task_id"))
	if res.ID != "" {
		query = query.Where("resource_id = ?", res.ID)
	}
	err := query.Order("expires_at DESC").Take(&g).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return "", "UNKNOWN", nil, nil
	}
	if err != nil {
		return "", "", nil, err
	}
	if !strings.HasPrefix(g.ResourceID, reviewStartPrefix) {
		status := "UNKNOWN"
		if held {
			status = "BUSY"
		}
		return "", status, res.LastHeartbeat, nil
	}
	in, err := reviewAssignment(tx, g)
	if err != nil {
		return "", "UNKNOWN", nil, err
	}
	b, err := readAssignedDevice(tx, g, in)
	if err != nil {
		return "", "UNKNOWN", nil, err
	}
	var device Resource
	if err := tx.Take(&device, "id = ?", b.ResourceID).Error; err != nil {
		return "", "", nil, err
	}
	if !deviceBindingResourceMatches(b, device) {
		return "", "UNKNOWN", nil, nil
	}
	status := "UNKNOWN"
	switch {
	case device.State == "REVOKED" || device.State == "QUARANTINED" || b.Revoked:
		status = "QUARANTINED"
	case device.LastHeartbeat == nil || now().Sub(*device.LastHeartbeat) > time.Duration(a.Config.HeartbeatSeconds)*time.Second:
		status = "OFFLINE"
	case held || device.State == "BUSY":
		status = "BUSY"
	default:
		view, checkErr := a.activeReviewDevice(tx, b, true)
		if checkErr != nil || in.isChrome() && !view.readySites.has(chromeCapability(in.BrandID, in.ApplicationID)) || !in.isChrome() && g.ApplicationID == bapeToolkitApp && !view.BapeReady {
			return reviewSuffix(b.ID), status, device.LastHeartbeat, nil
		}
		busy, err := reviewDeviceOccupied(tx, b)
		if err != nil {
			return "", "UNKNOWN", nil, err
		}
		if busy {
			status = "BUSY"
		} else {
			status = "READY"
		}
	}
	return reviewSuffix(b.ID), status, device.LastHeartbeat, nil
}

func reviewDeviceOccupied(tx *gorm.DB, b employeeDeviceBinding) (bool, error) {
	held := tx.Model(&AccountLock{}).Select("execution_id").Where("execution_id <> ?", "")
	pending := tx.Model(&Execution{}).Select("id").Where("employee_id = ? AND state = ? AND expires_at > ?", b.EmployeeID, "QUEUED", now())
	var grants []reviewSessionGrant
	if err := tx.Where("employee_id = ? AND resource_id LIKE ? AND (execution_id IN (?) OR (execution_id IN (?) AND expires_at > ? AND (credential_hash IS NOT NULL OR redeem_by > ?)))", b.EmployeeID, reviewStartPrefix+"%", held, pending, now(), now()).Find(&grants).Error; err != nil {
		return false, err
	}
	for _, g := range grants {
		device, err := assignedReviewDevice(tx, g)
		if err != nil {
			return false, err
		}
		if device.ID == b.ID && device.Generation == b.Generation {
			return true, nil
		}
	}
	return false, nil
}
