package core

import (
	"context"
	"net/http"
	"time"

	"gorm.io/gorm"
)

type feishuIdentityInput struct {
	Expected  int64  `json:"expected_revision"`
	BindingID string `json:"binding_id,omitempty"`
}

// A restored employee must match again and gets a new binding ID. Old
// scheduled notifications cannot silently start delivering again.
func (a *App) disableEmployeeFeishu(tx *gorm.DB, p Principal, id string) error {
	if a.Config.TaskNotifications == nil {
		return nil
	}
	ready, err := hasFeishuIdentitySchema(tx)
	if err != nil || !ready {
		return err
	}
	s, err := a.feishuIdentity(tx, id, true)
	if err != nil {
		return err
	}
	if len(s.bindings) == 0 {
		return nil
	}
	s.view.Status = "DISABLED"
	_, err = a.saveFeishuIdentity(tx, p, s, "disable")
	return err
}
func (b feishuIdentityInput) valid(revoke bool) bool {
	return b.Expected >= 1 && ((revoke && recipientUUID.MatchString(b.BindingID)) || (!revoke && b.BindingID == ""))
}

func (a *App) saveFeishuIdentity(tx *gorm.DB, p Principal, s feishuIdentitySnapshot, action string) (feishuIdentityView, error) {
	v := s.view
	state := s.state
	if state.ID == "" {
		state.ID = v.stateID
		state.EmployeeID = v.EmployeeID
		state.ProviderApplicationID = a.Config.TaskNotifications.AppID
	}
	oldStatus := state.Status
	if v.Status == "DISABLED" && v.BindingID != "" {
		if err := feishuPersonBindings(tx, state.ProviderApplicationID).Where("employee_id = ?", v.EmployeeID).Update("active", false).Error; err != nil {
			return v, err
		}
		v.BindingID = ""
		if oldStatus == "REVOKED" {
			v.Status = "REVOKED"
		}
	}
	state.Status = v.Status
	state.Revision = v.Revision + 1
	state.BindingID = v.BindingID
	if s.canLookup && (state.NumberKey == "" || v.BindingID == "" || v.Status == "BOUND") {
		state.NumberKey = textHash(v.EmployeeNumber)
	}
	if v.BindingID == "" {
		state.ProviderKey = nil
	}
	if s.state.ID == "" {
		if err := tx.Create(&state).Error; err != nil {
			return v, err
		}
	} else {
		result := tx.Model(&FeishuIdentityState{}).Where("id = ? AND revision = ?", state.ID, v.Revision).Select("*").Updates(&state)
		if result.Error != nil {
			return v, result.Error
		}
		if result.RowsAffected != 1 {
			return v, fail("REVISION_CONFLICT", 409)
		}
	}
	v.Revision = state.Revision
	details := map[string]any{"employee_id": v.EmployeeID, "previous_status": oldStatus, "status": v.Status, "revision": v.Revision, "binding_id": v.BindingID}
	if action == "revoke" || v.Status == "DISABLED" && len(s.bindings) > 0 {
		details["binding_id"] = s.bindings[0].ID
	}
	return v, audit(tx, p, "employee.feishu."+action, "", "", "success", details)
}

func (a *App) registerFeishuIdentities() {
	a.Auth("GET /api/core/v1/employees/{employee_id}/feishu-identity", func(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
		if err := requireAdmin(tx, p); err != nil {
			return nil, err
		}
		if !validID(r.PathValue("employee_id")) || r.URL.RawQuery != "" {
			return nil, fail("VALIDATION_ERROR", 422)
		}
		s, err := a.feishuIdentity(tx, r.PathValue("employee_id"), false)
		return Result{Status: 200, Headers: map[string]string{"Cache-Control": "no-store"}, Body: s.view}, err
	})
	a.Auth("POST /api/core/v1/employees/{employee_id}/feishu-identity/recheck", a.manageFeishuIdentity("recheck"))
	a.Auth("POST /api/core/v1/employees/{employee_id}/feishu-identity/revoke", a.manageFeishuIdentity("revoke"))
}

func (a *App) manageFeishuIdentity(action string) coreHandler {
	return func(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
		if err := requireAdmin(tx, p); err != nil {
			return nil, err
		}
		id := r.PathValue("employee_id")
		var input feishuIdentityInput
		if err := decode(r, &input); err != nil {
			return nil, err
		}
		if !validID(id) || !input.valid(action == "revoke") || r.URL.RawQuery != "" {
			return nil, fail("VALIDATION_ERROR", 422)
		}
		return idem(tx, p, r.Header.Get("Idempotency-Key"), "employee:feishu:"+action+":"+id, input, func() (any, error) {
			if _, err := lockManagementActor(tx, p, "employee.feishu."+action); err != nil {
				return nil, err
			}
			s, err := a.feishuIdentity(tx, id, true)
			if err != nil {
				return nil, err
			}
			if !s.ready {
				return nil, fail("TASK_NOTIFICATION_NOT_AVAILABLE", 503)
			}
			if err := revision(s.view.Revision, input.Expected); err != nil {
				return nil, err
			}
			if action == "revoke" {
				if s.view.BindingID != input.BindingID {
					return nil, fail("REVISION_CONFLICT", 409)
				}
				result := feishuPersonBindings(tx, a.Config.TaskNotifications.AppID).Where("employee_id = ? AND id = ?", id, input.BindingID).Update("active", false)
				if result.Error != nil {
					return nil, result.Error
				}
				if result.RowsAffected != 1 {
					return nil, fail("REVISION_CONFLICT", 409)
				}
				s.view.BindingID = ""
				s.view.Status = "REVOKED"
				if len(s.bindings) > 1 {
					s.view.BindingID = s.bindings[1].ID
					s.state.ProviderKey = nil
				}
			} else {
				if err := a.resolveFeishuIdentity(tx, &s, a.lookupEmployeeNumber); err != nil {
					return nil, err
				}
				if s.state.Status == "REVOKED" && s.view.Status != "BOUND" {
					s.view.Status = "REVOKED"
				}
			}
			return a.saveFeishuIdentity(tx, p, s, action)
		})
	}
}

// Login has already committed. The bounded lookup occurs outside a database
// transaction. Re-read the evidence under lock before applying its result.
func (a *App) linkFeishuAfterLogin(ctx context.Context, id string, lookup employeeDirectoryLookup) error {
	if a.Config.TaskNotifications == nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	db := a.DB.WithContext(ctx)
	before, err := a.feishuIdentity(db, id, false)
	if err != nil || !before.ready || before.state.Status == "REVOKED" {
		return err
	}
	if !before.canLookup && before.view.Status != "CONFLICT" && before.view.Status != "DISABLED" {
		return nil
	}
	var openID, reason string
	if before.canLookup {
		remote, cancel := context.WithTimeout(ctx, 3*time.Second)
		openID, reason = lookup(remote, before.view.EmployeeNumber)
		cancel()
	}
	return coreTransaction(db, func(tx *gorm.DB) error {
		s, err := a.feishuIdentity(tx, id, true)
		if err != nil {
			return err
		}
		if !s.ready || s.state.Status == "REVOKED" || s.view != before.view || s.canLookup != before.canLookup || s.employee.Status != "ACTIVE" {
			return nil
		}
		if err := a.resolveFeishuIdentity(tx, &s, func(context.Context, string) (string, string) { return openID, reason }); err != nil {
			return err
		}
		if s.state.Status == s.view.Status && s.state.BindingID == s.view.BindingID && (!s.canLookup || s.state.NumberKey == textHash(s.view.EmployeeNumber)) {
			return nil
		}
		_, err = a.saveFeishuIdentity(tx, Principal{Kind: "employee", EmployeeID: id, Subject: id}, s, "login")
		return err
	})
}
