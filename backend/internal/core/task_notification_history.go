package core

import (
	"errors"
	"net/http"
	"strings"
	"time"

	"gorm.io/gorm"
)

type retryNotificationInput struct {
	ID       string `json:"notification_id"`
	Expected int64  `json:"expected_revision"`
}
type notificationHistoryItem struct {
	ID        string    `json:"notification_id"`
	Trigger   string    `json:"trigger"`
	Recipient string    `json:"recipient_name"`
	Status    string    `json:"status"`
	Revision  int64     `json:"revision"`
	UpdatedAt time.Time `json:"updated_at"`
	MessageID string    `json:"message_id,omitempty"`
}

func (a *App) notificationHistory(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	if a.Config.TaskNotifications == nil {
		return nil, fail("TASK_NOTIFICATION_NOT_AVAILABLE", 503)
	}
	ex, err := a.notificationExecution(tx, p, r.PathValue("execution_id"))
	if err != nil {
		return nil, err
	}
	var rows []TaskNotification
	if err := tx.Where("execution_id = ? AND employee_id = ?", ex.ID, p.EmployeeID).Order("updated_at DESC,id").Find(&rows).Error; err != nil {
		return nil, err
	}
	items := []notificationHistoryItem{}
	for _, n := range rows {
		var binding TaskNotificationRecipientBinding
		err := tx.Take(&binding, "id = ? AND provider_id = ? AND provider_application_id = ?", n.RecipientID, n.ProviderID, n.ProviderApplicationID).Error
		if errors.Is(err, gorm.ErrRecordNotFound) {
			binding.Name = "原接收人已失效"
		} else if err != nil {
			return nil, err
		}
		items = append(items, notificationHistoryItem{n.ID, n.Trigger, binding.Name, n.Status, n.Revision, n.UpdatedAt, n.MessageID})
	}
	return Result{Status: 200, Headers: map[string]string{"Cache-Control": "no-store"}, Body: map[string]any{"items": items}}, nil
}

func (a *App) retryNotification(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	if a.Config.TaskNotifications == nil {
		return nil, fail("TASK_NOTIFICATION_NOT_AVAILABLE", 503)
	}
	var b retryNotificationInput
	if err := decode(r, &b); err != nil {
		return nil, err
	}
	if !validID(b.ID) || b.Expected < 1 {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	ex, err := a.notificationExecution(tx, p, r.PathValue("execution_id"))
	if err != nil {
		return nil, err
	}
	return idem(tx, p, r.Header.Get("Idempotency-Key"), "task-notification:retry:"+ex.ID, b, func() (any, error) {
		var n TaskNotification
		if err := authorizationLookup(lock(tx).Take(&n, "id = ? AND employee_id = ? AND execution_id = ?", b.ID, p.EmployeeID, ex.ID).Error, "RESOURCE_NOT_FOUND", 404); err != nil {
			return nil, err
		}
		conflict := fail("TASK_NOTIFICATION_CONFLICT", 409)
		if !n.Enabled || n.Status != "REJECTED" || n.MessageID != "" || n.Revision != b.Expected {
			return nil, conflict
		}
		binding, err := a.notificationBinding(tx, ex, n.RecipientID)
		if err != nil {
			return nil, err
		}
		if binding.ProviderID != n.ProviderID || binding.ProviderApplicationID != n.ProviderApplicationID || binding.Kind != n.Kind {
			return nil, conflict
		}
		if n.Trigger != reviewAdvance {
			var parent TaskNotification
			if err := lock(tx).Take(&parent, "execution_id = ? AND trigger = ?", ex.ID, "REMINDER").Error; err != nil {
				return nil, err
			}
			if !parent.Enabled {
				return nil, conflict
			}
		}
		n.Status = "PENDING"
		if n.Trigger == reviewAdvance {
			n.Status = advancePending
		}
		if strings.HasPrefix(n.Trigger, "RESULT:") {
			n.Status = "AWAITING"
		}
		n.Revision++
		n.RetryAfter = now()
		n.UpdatedAt = n.RetryAfter
		if err := tx.Save(&n).Error; err != nil {
			return nil, err
		}
		return n, audit(tx, p, "task-notification.retry", ex.BrandID, mapString(ex.Envelope, "application_id"), "success", map[string]any{"execution_id": ex.ID, "notification_id": n.ID, "rejected_revision": b.Expected})
	})
}

// A provider ACK can outlive the transaction that tried to record it. Only
// Core's own matching claim receipt may settle that uncertainty. No replay.
func reconcileNotificationClaims(db *gorm.DB) error {
	var receipts []AuditEvent
	if err := db.Where("source = ? AND category = ? AND action = ? AND audit_events.status = ?", "ops-core", "MANAGEMENT", "task-notification.ack", "success").
		Joins("JOIN task_notifications n ON n.id = audit_events.event_id AND n.employee_id = audit_events.actor_id AND n.status = ?", "UNKNOWN").Find(&receipts).Error; err != nil {
		return err
	}
	for _, receipt := range receipts {
		d := receipt.Details
		if digest(d) != receipt.ContentHash || mapString(d, "notification_id") != receipt.EventID || mapString(d, "message_id") == "" {
			continue
		}
		if err := db.Model(&TaskNotification{}).Where("id = ? AND execution_id = ? AND status = ? AND revision = ?", receipt.EventID, mapString(d, "execution_id"), "UNKNOWN", mapInt(d, "claim_revision")+1).
			Updates(map[string]any{"status": "ACCEPTED", "message_id": mapString(d, "message_id"), "revision": gorm.Expr("revision + 1"), "updated_at": now()}).Error; err != nil {
			return err
		}
	}
	return nil
}
