package core

import (
	"errors"
	"net/http"
	"net/url"

	"gorm.io/gorm"
)

func (a *App) employeeRecipient(db *gorm.DB, e Employee) (employeeRecipient, error) {
	s, err := a.feishuIdentity(db, e.ID, false)
	if err != nil {
		return employeeRecipient{}, err
	}
	item := employeeRecipient{notificationRecipient: notificationRecipient{Name: e.Name}, Number: s.view.EmployeeNumber, Reason: s.view.Status}
	if s.view.Status == "BOUND" {
		item.ID = s.view.BindingID
		item.Reason = ""
	}
	return item, nil
}

// Rebuild a previous selection from durable preferences, never from browser-supplied names or IDs.
func (a *App) taskNotificationLast(db *gorm.DB, r *http.Request, p Principal) (any, error) {
	q, err := url.ParseQuery(r.URL.RawQuery)
	brand, app := q.Get("brand_id"), q.Get("application_id")
	if err != nil || len(q) != 2 || len(q["brand_id"]) != 1 || len(q["application_id"]) != 1 || !notificationReviewPair(brand, app) {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	ctx, cancel := auditQueryContext(r)
	defer cancel()
	db = db.WithContext(ctx)
	if err := a.authorizeNotificationSelfScope(db, p, brand, app); err != nil {
		return nil, err
	}
	result := employeeDirectory{State: "AVAILABLE", Items: []employeeRecipient{}}
	if a.Config.TaskNotifications == nil {
		result.State = "NOT_CONNECTED"
		return result, nil
	}
	var rows []TaskNotification
	// Each of the five brands has one review application. Check the exact envelope too.
	err = db.Model(&TaskNotification{}).Joins("JOIN executions ON executions.id = task_notifications.execution_id").
		Where("task_notifications.employee_id = ? AND executions.employee_id = ? AND executions.brand_id = ? AND executions.source_application = ? AND task_notifications.trigger = ? AND task_notifications.enabled = ?", p.EmployeeID, p.EmployeeID, brand, "ops-p4-review", "REMINDER", true).
		Order("executions.created_at DESC, task_notifications.id DESC").Limit(1).Find(&rows).Error
	if err != nil {
		return nil, err
	}
	if len(rows) > 0 {
		row := rows[0]
		var ex Execution
		if err := db.Take(&ex, "id = ?", row.ExecutionID).Error; err != nil {
			return nil, err
		}
		if !reviewNotificationScope(ex) || mapString(ex.Envelope, "application_id") != app {
			return result, nil
		}
		var recipients []TaskNotification
		if err := db.Where("execution_id = ? AND trigger LIKE ? AND enabled = ?", ex.ID, "RESULT:%", true).Order("trigger").Limit(20).Find(&recipients).Error; err != nil {
			return nil, err
		}
		for _, n := range recipients {
			var b TaskNotificationRecipientBinding
			err := db.Take(&b, "id = ? AND active = ?", n.RecipientID, true).Error
			if errors.Is(err, gorm.ErrRecordNotFound) {
				continue
			}
			if err != nil {
				return nil, err
			}
			if b.ProviderID != n.ProviderID || b.ProviderApplicationID != n.ProviderApplicationID {
				continue
			}
			if err := reviewRecipientAccess(db, brand, app, b.EmployeeID); err != nil {
				if isAuthorizationDenial(err) {
					continue
				}
				return nil, err
			}
			var e Employee
			if err := db.Take(&e, "id = ?", b.EmployeeID).Error; err != nil {
				return nil, err
			}
			item, err := a.employeeRecipient(db, e)
			if err != nil {
				return nil, err
			}
			if item.ID == b.ID {
				result.Items = append(result.Items, item)
			}
		}
	}
	if err := a.authorizeNotificationSelfScope(db, p, brand, app); err != nil {
		return nil, err
	}
	return Result{Status: 200, Headers: map[string]string{"Cache-Control": "no-store"}, Body: result}, nil
}
