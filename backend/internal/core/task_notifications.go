package core

import (
	"context"
	"errors"
	"net/http"
	"sort"
	"strings"

	"time"

	"github.com/srinnnn/ops-core/internal/feishu"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

const taskNotificationSchema = "0022_platform_task_notifications"
const taskNotificationRequestSchema = "0023_task_notification_requests"

type TaskNotificationConfig struct {
	AppID     string `json:"app_id"`
	SecretRef string `json:"secret_ref"`
}

// TaskNotificationRecipientBinding is provisioned by trusted administration, never by the employee API.
// A person binding with both BrandID and ApplicationID empty explicitly identifies
// the employee's own Feishu account. Scoped contacts never imply that identity.
type TaskNotificationRecipientBinding struct {
	ID                    string `gorm:"primaryKey;size:36"`
	EmployeeID            string `gorm:"size:128;not null"`
	BrandID               string `gorm:"size:128;not null"`
	ApplicationID         string `gorm:"size:128;not null"`
	Kind                  string `gorm:"size:6;not null"`
	ProviderApplicationID string `gorm:"size:128;not null"`
	ProviderID            string `gorm:"size:128;not null"`
	Name                  string `gorm:"size:128;not null"`
	Active                bool   `gorm:"not null"`
}

type TaskNotification struct {
	AdditionalRecipientIDs []string  `gorm:"-" json:"additional_recipient_ids,omitempty"`
	IncludeResult          bool      `gorm:"-" json:"include_result,omitempty"`
	Immediate              bool      `gorm:"-" json:"immediate"`
	Trigger                string    `gorm:"size:24;not null;uniqueIndex:ux_platform_notification_execution,priority:2" json:"trigger"`
	EventRevision          int64     `gorm:"not null;uniqueIndex:ux_platform_notification_execution,priority:3" json:"event_revision"`
	Enabled                bool      `gorm:"not null" json:"enabled"`
	Revision               int64     `gorm:"not null" json:"revision"`
	ID                     string    `gorm:"primaryKey;size:32" json:"notification_id"`
	ExecutionID            string    `gorm:"uniqueIndex:ux_platform_notification_execution,priority:1;size:128;not null" json:"execution_id"`
	EmployeeID             string    `gorm:"size:128;not null" json:"-"`
	RecipientID            string    `gorm:"size:36;not null" json:"recipient_id"`
	ProviderID             string    `gorm:"size:128;not null" json:"-"`
	ProviderApplicationID  string    `gorm:"size:128;not null" json:"-"`
	Kind                   string    `gorm:"size:6;not null" json:"-"`
	Text                   string    `gorm:"type:text;not null" json:"-"`
	RemindAt               time.Time `gorm:"index:ix_platform_notification_due,priority:2;not null" json:"remind_at"`
	Status                 string    `gorm:"size:16;not null;index:ix_platform_notification_due,priority:1" json:"status"`
	ClaimUntil             time.Time `gorm:"not null" json:"-"`
	MessageID              string    `gorm:"size:128;not null" json:"message_id,omitempty"`
	UpdatedAt              time.Time `gorm:"not null" json:"updated_at"`
	RetryAfter             time.Time `gorm:"not null" json:"-"`
}

type taskNotificationInput struct {
	AdditionalRecipientIDs []string   `json:"additional_recipient_ids,omitempty"`
	IncludeResult          bool       `json:"include_result,omitempty"`
	RecipientID            string     `json:"recipient_id"`
	RemindAt               *time.Time `json:"remind_at,omitempty"`
}
type taskNotificationCancel struct{}

// The request hash preserves omitted versus explicit time independently of the
// server-selected queue time, including across different idempotency keys.
type taskNotificationRequest struct {
	NotificationID string `gorm:"primaryKey;size:32"`
	RequestHash    string `gorm:"size:64;not null"`
}

func taskNotificationInputHash(input taskNotificationInput) string {
	at := ""
	if input.RemindAt != nil {
		at = input.RemindAt.UTC().Format(time.RFC3339Nano)
	}
	if input.IncludeResult || len(input.AdditionalRecipientIDs) > 0 {
		return digest([]any{input.RecipientID, at, input.IncludeResult, strings.Join(input.AdditionalRecipientIDs, ",")})
	}
	return textHash(input.RecipientID + "\n" + at)
}

func validateTaskNotificationRequestSchema(db *gorm.DB) error {
	if err := db.Take(&SchemaMigration{}, "version = ?", taskNotificationRequestSchema).Error; err != nil {
		return fail("TASK_NOTIFICATION_MIGRATION_REQUIRED", 503)
	}
	if !db.Migrator().HasTable(&taskNotificationRequest{}) || !db.Migrator().HasColumn(&taskNotificationRequest{}, "NotificationID") || !db.Migrator().HasColumn(&taskNotificationRequest{}, "RequestHash") {
		return fail("TASK_NOTIFICATION_SCHEMA_INCOMPLETE", 503)
	}
	columns, err := db.Migrator().ColumnTypes(&taskNotificationRequest{})
	if err != nil {
		return err
	}
	primaryKey := false
	for _, column := range columns {
		if column.Name() == "notification_id" {
			isPrimary, known := column.PrimaryKey()
			primaryKey = known && isPrimary
		}
	}
	if !primaryKey {
		return fail("TASK_NOTIFICATION_SCHEMA_INCOMPLETE", 503)
	}
	return nil
}

// MigrateTaskNotificationRequests is an explicit, additive upgrade from 0022.
// Existing reminders were always explicit-time requests; their rows stay intact.
func MigrateTaskNotificationRequests(db *gorm.DB) error {
	return withMigrationLock(db, func(conn *gorm.DB) error {
		if err := checkHASchema(conn); err != nil {
			return err
		}
		return conn.Transaction(func(tx *gorm.DB) error {
			if err := tx.Take(&SchemaMigration{}, "version = ?", taskNotificationSchema).Error; err != nil {
				return fail("TASK_NOTIFICATION_MIGRATION_REQUIRED", 503)
			}
			if err := validateTaskNotificationSchema(tx); err != nil {
				return err
			}
			var version SchemaMigration
			err := tx.Take(&version, "version = ?", taskNotificationRequestSchema).Error
			if err == nil {
				return validateTaskNotificationRequestSchema(tx)
			}
			if !errors.Is(err, gorm.ErrRecordNotFound) {
				return err
			}
			if tx.Migrator().HasTable(&taskNotificationRequest{}) {
				return fail("TASK_NOTIFICATION_SCHEMA_INCOMPLETE", 503)
			}
			if err := tx.Migrator().CreateTable(&taskNotificationRequest{}); err != nil {
				return err
			}
			var rows []TaskNotification
			if err := tx.Where("trigger = ?", "REMINDER").FindInBatches(&rows, 100, func(batch *gorm.DB, _ int) error {
				for _, row := range rows {
					input := taskNotificationInput{RecipientID: row.RecipientID, RemindAt: &row.RemindAt}
					if err := tx.Create(&taskNotificationRequest{NotificationID: row.ID, RequestHash: taskNotificationInputHash(input)}).Error; err != nil {
						return err
					}
				}
				return nil
			}).Error; err != nil {
				return err
			}
			if err := tx.Create(&SchemaMigration{Version: taskNotificationRequestSchema}).Error; err != nil {
				return err
			}
			return validateTaskNotificationRequestSchema(tx)
		})
	})
}

func notificationRequestSnapshot(tx *gorm.DB, row *TaskNotification) (taskNotificationRequest, error) {
	var request taskNotificationRequest
	if err := tx.Take(&request, "notification_id = ?", row.ID).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return request, fail("TASK_NOTIFICATION_SCHEMA_INCOMPLETE", 503)
		}
		return request, err
	}
	var rows []TaskNotification
	if err := tx.Select("trigger", "recipient_id").Where("execution_id = ? AND (trigger LIKE ? OR trigger = ?)", row.ExecutionID, "REMINDER:%", "RESULT:00").Order("trigger").Find(&rows).Error; err != nil {
		return request, err
	}
	for _, child := range rows {
		if child.Trigger == "RESULT:00" {
			row.IncludeResult = true
		} else {
			row.AdditionalRecipientIDs = append(row.AdditionalRecipientIDs, child.RecipientID)
		}
	}
	row.Immediate = request.RequestHash == taskNotificationInputHash(taskNotificationInput{RecipientID: row.RecipientID, IncludeResult: row.IncludeResult, AdditionalRecipientIDs: row.AdditionalRecipientIDs})
	return request, nil
}

func validateTaskNotificationSchema(db *gorm.DB) error {
	for _, model := range []any{&TaskNotification{}, &TaskNotificationRecipientBinding{}} {
		if !db.Migrator().HasTable(model) {
			return fail("TASK_NOTIFICATION_SCHEMA_INCOMPLETE", 503)
		}
	}
	for _, field := range []string{"ID", "Trigger", "EventRevision", "Enabled", "Revision", "ExecutionID", "EmployeeID", "RecipientID", "ProviderID", "ProviderApplicationID", "Kind", "Text", "RemindAt", "Status", "ClaimUntil", "MessageID", "UpdatedAt", "RetryAfter"} {
		if !db.Migrator().HasColumn(&TaskNotification{}, field) {
			return fail("TASK_NOTIFICATION_SCHEMA_INCOMPLETE", 503)
		}
	}
	for _, field := range []string{"ID", "EmployeeID", "BrandID", "ApplicationID", "Kind", "ProviderApplicationID", "ProviderID", "Name", "Active"} {
		if !db.Migrator().HasColumn(&TaskNotificationRecipientBinding{}, field) {
			return fail("TASK_NOTIFICATION_SCHEMA_INCOMPLETE", 503)
		}
	}
	if !db.Migrator().HasIndex(&TaskNotification{}, "ux_platform_notification_execution") || !db.Migrator().HasIndex(&TaskNotification{}, "ix_platform_notification_due") {
		return fail("TASK_NOTIFICATION_SCHEMA_INCOMPLETE", 503)
	}
	indexes, err := db.Migrator().GetIndexes(&TaskNotification{})
	if err != nil {
		return err
	}
	uniqueExecution := false
	for _, index := range indexes {
		if index.Name() == "ux_platform_notification_execution" {
			unique, known := index.Unique()
			columns := index.Columns()
			sort.Strings(columns)
			uniqueExecution = known && unique && strings.Join(columns, ",") == "event_revision,execution_id,trigger"
		}
	}
	if !uniqueExecution {
		return fail("TASK_NOTIFICATION_SCHEMA_INCOMPLETE", 503)
	}
	return nil
}

func MigrateTaskNotifications(db *gorm.DB) error {
	return withMigrationLock(db, func(conn *gorm.DB) error {
		if err := checkHASchema(conn); err != nil {
			return err
		}
		return conn.Transaction(func(tx *gorm.DB) error {
			var version SchemaMigration
			err := tx.Take(&version, "version = ?", taskNotificationSchema).Error
			if err == nil {
				return validateTaskNotificationSchema(tx)
			}
			if !errors.Is(err, gorm.ErrRecordNotFound) {
				return err
			}
			if err := tx.AutoMigrate(&TaskNotificationRecipientBinding{}, &TaskNotification{}); err != nil {
				return err
			}
			if err := validateTaskNotificationSchema(tx); err != nil {
				return err
			}
			return tx.Create(&SchemaMigration{Version: taskNotificationSchema}).Error
		})
	})
}

func (a *App) ValidateTaskNotificationRuntime() error {
	if a.Config.TaskNotifications == nil {
		return nil
	}
	config := a.Config.TaskNotifications
	if strings.TrimSpace(config.AppID) == "" || strings.TrimSpace(config.SecretRef) == "" || a.Vault == nil {
		return fail("TASK_NOTIFICATION_CONFIG_INVALID", 503)
	}
	if err := a.DB.Take(&SchemaMigration{}, "version = ?", taskNotificationSchema).Error; err != nil {
		return fail("TASK_NOTIFICATION_MIGRATION_REQUIRED", 503)
	}
	if err := validateTaskNotificationSchema(a.DB); err != nil {
		return err
	}
	if err := validateTaskNotificationRequestSchema(a.DB); err != nil {
		return err
	}
	secret, err := a.Vault.Get(config.SecretRef)
	if err != nil || strings.TrimSpace(secret) == "" {
		return fail("TASK_NOTIFICATION_SECRET_UNAVAILABLE", 503)
	}
	return nil
}

func (a *App) registerTaskNotifications() {
	a.Auth("GET /api/core/v1/me/executions/{execution_id}/notifications/history", a.notificationHistory)
	a.Auth("POST /api/core/v1/me/executions/{execution_id}/notifications/retry", a.retryNotification)
	a.Auth("POST /api/core/v1/me/executions/{execution_id}/notifications", a.createTaskNotification)
	a.Auth("GET /api/core/v1/me/executions/{execution_id}/notifications", a.getTaskNotification)
	a.Auth("POST /api/core/v1/me/executions/{execution_id}/notifications/cancellations", a.cancelTaskNotification)
}

func (a *App) notificationExecution(tx *gorm.DB, p Principal, id string) (Execution, error) {
	var ex Execution
	if p.Kind != "employee" {
		return ex, fail("PERMISSION_DENIED", 403)
	}
	if !validID(id) {
		return ex, fail("VALIDATION_ERROR", 422)
	}
	if _, err := lockWorkflowTemplateActor(tx, p); err != nil {
		return ex, err
	}
	if err := authorizationLookup(lock(tx).Take(&ex, "id = ? AND employee_id = ?", id, p.EmployeeID).Error, "RESOURCE_NOT_FOUND", 404); err != nil {
		return ex, err
	}
	if ex.SourceApplication == platformValidationSource {
		if scope := a.platformValidationScope(); scope != nil && !scope.matches(ex) {
			return ex, fail("RESOURCE_NOT_FOUND", 404)
		}
	}
	appID := mapString(ex.Envelope, "application_id")
	var app Application
	if err := authorizationLookup(tx.Take(&app, "id = ?", appID).Error, "RESOURCE_NOT_FOUND", 404); err != nil {
		return ex, err
	}
	_, canRead := a.platformTaskAccess(tx, p)
	allowed, err := canRead(ex, platformTask{ID: ex.ID, Task: mapString(ex.Envelope, "task_id"), Brand: ex.BrandID, moduleID: app.ModuleID, App: appID})
	if err != nil {
		return ex, err
	}
	if !allowed {
		return ex, fail("PERMISSION_DENIED", 403)
	}
	if err := authorizeWorkbenchUse(tx, p, ex.BrandID, app.ModuleID, appID); err != nil {
		return ex, err
	}
	return ex, nil
}

func (a *App) notificationBinding(tx *gorm.DB, ex Execution, id string) (TaskNotificationRecipientBinding, error) {
	var binding TaskNotificationRecipientBinding
	if a.Config.TaskNotifications == nil {
		return binding, fail("TASK_NOTIFICATION_NOT_AVAILABLE", 503)
	}
	var actor Employee
	if err := authorizationLookup(notificationAuthLock(tx).Take(&actor, "id = ? AND status = ?", ex.EmployeeID, "ACTIVE").Error, "PERMISSION_DENIED", 403); err != nil {
		return binding, err
	}
	if err := authorizationLookup(lock(tx).Take(&binding, "id = ? AND active = ?", id, true).Error, "RESOURCE_NOT_FOUND", 404); err != nil {
		return binding, err
	}
	appID := mapString(ex.Envelope, "application_id")
	self := binding.BrandID == "" && binding.ApplicationID == "" && binding.Kind == "person"
	if (!actor.Superadmin || reviewNotificationScope(ex)) && !self {
		return binding, fail("PERMISSION_DENIED", 403)
	}
	if self {
		p := Principal{Kind: "employee", EmployeeID: ex.EmployeeID, Subject: ex.EmployeeID}
		if err := a.authorizeNotificationSelfScope(tx, p, ex.BrandID, appID); err != nil {
			return binding, err
		}
		if err := a.authorizeNotificationSelfTarget(tx, ex, binding.EmployeeID); err != nil {
			return binding, err
		}
		self, found, err := a.readNotificationSelfBinding(tx, binding.EmployeeID)
		if err != nil {
			return binding, err
		}
		if !found || self.ID != binding.ID {
			return binding, fail("TASK_NOTIFICATION_RECIPIENT_INVALID", 422)
		}
	} else if binding.EmployeeID != ex.EmployeeID || binding.BrandID != ex.BrandID || binding.ApplicationID != appID {
		return binding, fail("RESOURCE_NOT_FOUND", 404)
	}
	if scope := a.platformValidationScope(); scope != nil && scope.matches(ex) {
		if binding.ID != a.Config.PlatformValidation.NotificationRecipientID || binding.Kind != "person" {
			return binding, fail("PERMISSION_DENIED", 403)
		}
	}
	prefix := "ou_"
	if binding.Kind == "group" {
		prefix = "oc_"
	} else if binding.Kind != "person" {
		return binding, fail("TASK_NOTIFICATION_RECIPIENT_INVALID", 422)
	}
	if binding.ProviderApplicationID != a.Config.TaskNotifications.AppID || !strings.HasPrefix(binding.ProviderID, prefix) || len(binding.ProviderID) < 5 || !recipientUUID.MatchString(binding.ID) {
		return binding, fail("TASK_NOTIFICATION_RECIPIENT_INVALID", 422)
	}
	return binding, nil
}

func (a *App) createTaskNotification(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	if a.Config.TaskNotifications == nil {
		return nil, fail("TASK_NOTIFICATION_NOT_AVAILABLE", 503)
	}
	var input taskNotificationInput
	if err := decode(r, &input); err != nil {
		return nil, err
	}
	if !recipientUUID.MatchString(input.RecipientID) || (input.RemindAt != nil && input.RemindAt.IsZero()) {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	if err := validateTaskNotificationRequestSchema(tx); err != nil {
		return nil, err
	}
	ex, err := a.notificationExecution(tx, p, r.PathValue("execution_id"))
	if err != nil {
		return nil, err
	}
	binding, err := a.notificationBinding(tx, ex, input.RecipientID)
	if err != nil {
		return nil, err
	}
	return idem(tx, p, r.Header.Get("Idempotency-Key"), "task-notification:create:"+ex.ID, input, func() (any, error) {
		return a.persistTaskNotification(tx, p, ex, binding, input)
	})
}

// persistTaskNotification participates in its caller transaction. It performs no
// HTTP, provider call, separate receipt or independent transaction.
func (a *App) persistTaskNotification(tx *gorm.DB, p Principal, ex Execution, binding TaskNotificationRecipientBinding, input taskNotificationInput) (any, error) {
	if bapeScope(ex.BrandID, mapString(ex.Envelope, "application_id")) && a.bapeArchiveIncident(mapString(ex.Envelope, "task_id"), ex.ID) {
		if grant, err := readBapeArchive(tx, ex.ID); err != nil || grant != nil {
			return nil, fail("TASK_NOTIFICATION_CONFLICT", 409)
		}
	}
	var existing TaskNotification
	err := tx.Take(&existing, "execution_id = ? AND trigger = ?", ex.ID, "REMINDER").Error
	if err == nil {
		request, err := notificationRequestSnapshot(tx, &existing)
		if err != nil {
			return nil, err
		}
		if request.RequestHash != taskNotificationInputHash(input) {
			return nil, fail("TASK_NOTIFICATION_CONFLICT", 409)
		}
		return existing, nil
	}
	if !errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, err
	}
	queuedAt := now()
	remindAt := queuedAt
	if input.RemindAt != nil {
		remindAt = input.RemindAt.UTC()
	}
	// Offline computation may finish while Portal is confirming the name receipt.
	resultOnly := reviewNotificationScope(ex) && input.IncludeResult && input.RemindAt == nil &&
		!ex.ExpiresAt.IsZero() && ex.ExpiresAt.After(queuedAt) && contains([]string{"EXECUTION_COMPLETED", "FAILED"}, ex.State)
	if (input.RemindAt != nil && !remindAt.After(queuedAt)) || (!ex.ExpiresAt.IsZero() && !remindAt.Before(ex.ExpiresAt)) || (!resultOnly && (armTerminal(ex.State) || ex.ClosureState != "" || ex.State == "CANCEL_REQUESTED")) {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	name := mapString(ex.Envelope, "task_id")
	names, err := readExecutionDisplayNames(tx, []string{ex.ID})
	if err != nil {
		return nil, err
	}
	if displayName := names[ex.ID].DisplayName; displayName != "" {
		name = displayName
	}
	if name == "" {
		name = ex.ID
	}
	if runes := []rune(name); len(runes) > 256 {
		name = string(runes[:256])
	}
	row := TaskNotification{Immediate: input.RemindAt == nil, Trigger: "REMINDER", Enabled: true, Revision: 1, ID: newID(), ExecutionID: ex.ID, EmployeeID: ex.EmployeeID, RecipientID: binding.ID, ProviderID: binding.ProviderID, ProviderApplicationID: binding.ProviderApplicationID, Kind: binding.Kind, Text: "【OPS PLATFORM V2 任务提醒】\n任务：" + name + "\n执行编号：" + ex.ID + "\n请进入员工工作站查看任务状态。", RemindAt: remindAt, Status: "PENDING", UpdatedAt: queuedAt}
	if reviewNotificationScope(ex) {
		var count int64
		if err := tx.Model(&reviewSchedule{}).Where("task_id = ? AND execution_id = ?", mapString(ex.Envelope, "task_id"), ex.ID).Count(&count).Error; err != nil {
			return nil, err
		}
		if count > 0 || resultOnly {
			row.Status = "SUPPRESSED"
			row.Text = ""
		}
	}
	if err := a.createReviewDeliveries(tx, ex, binding, input, &row); err != nil {
		return nil, err
	}
	if err := tx.Create(&row).Error; err != nil {
		return nil, err
	}
	if err := tx.Create(&taskNotificationRequest{NotificationID: row.ID, RequestHash: taskNotificationInputHash(input)}).Error; err != nil {
		return nil, err
	}
	return row, audit(tx, p, "task-notification.create", ex.BrandID, mapString(ex.Envelope, "application_id"), "success", map[string]any{"execution_id": ex.ID, "notification_id": row.ID})
}

func (a *App) getTaskNotification(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	if a.Config.TaskNotifications == nil {
		return nil, fail("TASK_NOTIFICATION_NOT_AVAILABLE", 503)
	}
	ex, err := a.notificationExecution(tx, p, r.PathValue("execution_id"))
	if err != nil {
		return nil, err
	}
	var row TaskNotification
	if err := authorizationLookup(tx.Take(&row, "execution_id = ? AND trigger = ?", ex.ID, "REMINDER").Error, "RESOURCE_NOT_FOUND", 404); err != nil {
		return nil, err
	}
	if _, err := notificationRequestSnapshot(tx, &row); err != nil {
		return nil, err
	}
	return row, nil
}

func (a *App) cancelTaskNotification(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	if a.Config.TaskNotifications == nil {
		return nil, fail("TASK_NOTIFICATION_NOT_AVAILABLE", 503)
	}
	var input taskNotificationCancel
	if err := decode(r, &input); err != nil {
		return nil, err
	}
	ex, err := a.notificationExecution(tx, p, r.PathValue("execution_id"))
	if err != nil {
		return nil, err
	}
	return idem(tx, p, r.Header.Get("Idempotency-Key"), "task-notification:cancel:"+ex.ID, input, func() (any, error) {
		var row TaskNotification
		if err := authorizationLookup(lock(tx).Take(&row, "execution_id = ? AND trigger = ?", ex.ID, "REMINDER").Error, "RESOURCE_NOT_FOUND", 404); err != nil {
			return nil, err
		}
		if _, err := notificationRequestSnapshot(tx, &row); err != nil {
			return nil, err
		}
		if !row.Enabled {
			return row, nil
		}
		values := map[string]any{"enabled": false, "updated_at": now(), "revision": gorm.Expr("revision + 1")}
		if row.Status == "PENDING" {
			values["status"] = "CANCELLED"
			row.Status = "CANCELLED"
		}
		if err := tx.Model(&row).Updates(values).Error; err != nil {
			return nil, err
		}
		if err := tx.Model(&TaskNotification{}).Where("execution_id = ? AND (trigger LIKE ? OR trigger LIKE ?) AND status IN ?", ex.ID, "REMINDER:%", "RESULT:%", []string{"PENDING", "AWAITING"}).Updates(map[string]any{"status": "CANCELLED", "enabled": false, "updated_at": now(), "revision": gorm.Expr("revision + 1")}).Error; err != nil {
			return nil, err
		}
		row.Enabled = false
		row.Revision++
		return row, audit(tx, p, "task-notification.cancel", ex.BrandID, mapString(ex.Envelope, "application_id"), "success", map[string]any{"execution_id": ex.ID, "notification_id": row.ID})
	})
}

type TaskNotificationSender interface {
	SendText(context.Context, string, feishu.Recipient, string) feishu.Result
}

func (a *App) RunTaskNotificationWorker(ctx context.Context) error {
	if a.Config.TaskNotifications == nil {
		return nil
	}
	if err := a.ValidateTaskNotificationRuntime(); err != nil {
		return err
	}
	secret, err := a.Vault.Get(a.Config.TaskNotifications.SecretRef)
	if err != nil {
		return fail("TASK_NOTIFICATION_SECRET_UNAVAILABLE", 503)
	}
	sender, err := feishu.NewClient(a.Config.TaskNotifications.AppID, secret)
	if err != nil {
		return err
	}
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	for {
		if err := a.RunTaskNotificationPass(ctx, sender); err != nil {
			return err
		}
		select {
		case <-ctx.Done():
			return nil
		case <-ticker.C:
		}
	}
}

// RunTaskNotificationPass uses persistent claims. Lost provider outcomes are never retried.
func (a *App) RunTaskNotificationPass(ctx context.Context, sender TaskNotificationSender) error {
	if a.Config.TaskNotifications == nil || sender == nil {
		return fail("TASK_NOTIFICATION_NOT_AVAILABLE", 503)
	}
	db := a.DB.WithContext(ctx)
	if err := a.enqueueTaskNotificationWaits(db); err != nil {
		return err
	}
	if err := db.Model(&TaskNotification{}).Where("status = ? AND claim_until <= ?", "CLAIMED", now()).Updates(map[string]any{"status": "UNKNOWN", "updated_at": now(), "revision": gorm.Expr("revision + 1")}).Error; err != nil {
		return err
	}
	if err := reconcileNotificationClaims(db); err != nil {
		return err
	}
	var rows []TaskNotification
	terminal := db.Model(&Execution{}).Select("1").Where("executions.id = task_notifications.execution_id AND executions.state IN ?", []string{"EXECUTION_COMPLETED", "FAILED", "CANCELLED", "EXPIRED"})
	if err := db.Where("(status IN ? OR (status = ? AND EXISTS (?))) AND remind_at <= ? AND retry_after <= ?", []string{"PENDING", advancePending}, "AWAITING", terminal, now(), now()).Order("remind_at, id").Limit(40).Find(&rows).Error; err != nil {
		return err
	}
	for _, candidate := range rows {
		claimed := false
		if err := coreTransaction(db, func(tx *gorm.DB) error {
			update := tx.Model(&TaskNotification{}).Where("id = ? AND status = ? AND revision = ?", candidate.ID, candidate.Status, candidate.Revision).Updates(map[string]any{"status": "CLAIMED", "claim_until": now().Add(30 * time.Second), "updated_at": now(), "revision": gorm.Expr("revision + 1")})
			claimed = update.RowsAffected == 1
			return update.Error
		}); err != nil {
			return err
		}
		if !claimed {
			continue
		}
		if err := a.sendTaskNotification(ctx, db, sender, candidate); err != nil {
			return err
		}
	}
	return nil
}

func (a *App) sendTaskNotification(ctx context.Context, db *gorm.DB, sender TaskNotificationSender, candidate TaskNotification) error {
	id := candidate.ID
	// Locking the employee and execution serializes cancellation/authorization writes
	// with the final authorization check and the bounded provider request.
	attempted := false
	var ack *AuditEvent
	err := coreTransaction(db, func(tx *gorm.DB) error {
		var row TaskNotification
		if err := tx.Take(&row, "id = ?", id).Error; err != nil {
			return err
		}
		var snapshot Execution
		if err := tx.Take(&snapshot, "id = ?", row.ExecutionID).Error; err != nil {
			return err
		}
		authErr := lockNotificationAuthorization(tx, snapshot)
		var ex Execution
		if authErr == nil {
			ex, authErr = a.notificationExecution(tx, Principal{Kind: "employee", EmployeeID: row.EmployeeID, Subject: row.EmployeeID}, row.ExecutionID)
		}
		var binding TaskNotificationRecipientBinding
		if authErr == nil {
			binding, authErr = a.notificationBinding(tx, ex, row.RecipientID)
			if authErr == nil && a.pilotNotificationExecution(ex) {
				primary := row.Trigger == "REMINDER" || row.Trigger == "RESULT:00"
				if !a.pilotResultScope(ex, binding) || primary && !a.pilotResultOwner(ex, binding) {
					authErr = fail("PERMISSION_DENIED", 403)
				}
			}
		}
		if authErr != nil && !isAuthorizationDenial(authErr) {
			var api *APIError
			if !errors.As(authErr, &api) || (api.Status != 403 && api.Status != 404 && api.Status != 422) {
				return authErr
			}
		}
		var locked TaskNotification
		if err := lock(tx).Take(&locked, "id = ?", id).Error; err != nil {
			return err
		}
		if locked.Status != "CLAIMED" || locked.Revision != candidate.Revision+1 || !locked.ClaimUntil.After(now()) {
			return nil
		}
		status := "SUPPRESSED"
		messageID := ""
		eligible := authErr == nil && binding.ProviderID == row.ProviderID && binding.ProviderApplicationID == row.ProviderApplicationID && binding.Kind == row.Kind
		if row.Trigger == reviewAdvance {
			if eligible && locked.Enabled {
				text, err := reviewAdvanceText(tx, ex, binding)
				if err != nil {
					return err
				}
				row.Text = text
				eligible = text != ""
			} else {
				eligible = false
			}
		} else {
			var preference TaskNotification
			if err := lock(tx).Take(&preference, "execution_id = ? AND trigger = ?", row.ExecutionID, "REMINDER").Error; err != nil {
				return err
			}
			eligible = eligible && preference.Enabled
		}
		if strings.HasPrefix(row.Trigger, "RESULT:") {
			if eligible {
				text, err := a.reviewNotificationText(tx, ex, binding)
				if err != nil && !isAuthorizationDenial(err) {
					return err
				}
				if isAuthorizationDenial(err) || (text == "" && !ex.ExpiresAt.IsZero() && !ex.ExpiresAt.After(now())) {
					eligible = false
				} else if text == "" {
					return tx.Model(&TaskNotification{}).Where("id = ? AND status = ?", id, "CLAIMED").Updates(map[string]any{"status": "AWAITING", "retry_after": now().Add(time.Minute), "revision": gorm.Expr("revision + 1"), "updated_at": now()}).Error
				}
				row.Text = text
			}
		} else if strings.HasPrefix(row.Trigger, "UNCERTAIN:") {
			eligible = eligible && reviewNotificationScope(ex) && ex.State == "OUTCOME_UNKNOWN" && (ex.ExpiresAt.IsZero() || ex.ExpiresAt.After(now())) && row.EventRevision == ex.EventRevision
		} else {
			eligible = eligible && ex.State != "OUTCOME_UNKNOWN" && !armTerminal(ex.State) && ex.ClosureState == "" && ex.State != "CANCEL_REQUESTED" && (ex.ExpiresAt.IsZero() || ex.ExpiresAt.After(now()))
		}
		if row.Trigger == "WAITING_FOR_USER" {
			eligible = eligible && binding.EmployeeID == ex.EmployeeID && binding.Kind == "person" && binding.BrandID == "" && binding.ApplicationID == ""
		}
		if eligible && row.Trigger == "WAITING_FOR_USER" {
			var err error
			eligible, err = trustedTaskNotificationWait(tx, ex, row.EventRevision)
			if err != nil {
				return err
			}
		}
		if eligible {
			attempted = true
			sendCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
			result := a.sendNotificationCard(sendCtx, sender, ex, binding, row)
			if result.Status == feishu.Accepted && result.MessageID != "" {
				details := map[string]any{"execution_id": ex.ID, "notification_id": id, "claim_revision": locked.Revision, "message_id": result.MessageID}
				ack = &AuditEvent{ID: newID(), Source: "ops-core", EventID: id, ActorID: row.EmployeeID, BrandID: ex.BrandID, ApplicationID: mapString(ex.Envelope, "application_id"), Action: "task-notification.ack", Status: "success", Category: "MANAGEMENT", Details: details, ContentHash: digest(details), OccurredAt: now(), ReceivedAt: now()}
			}
			cancel()
			status = string(result.Status)
			messageID = result.MessageID
			if result.Status == feishu.NotSent {
				status = "PENDING"
			}
			if status != "PENDING" && status != "ACCEPTED" && status != "REJECTED" {
				status = "UNKNOWN"
				messageID = ""
			}
		}
		values := map[string]any{"status": status, "message_id": messageID, "updated_at": now(), "revision": gorm.Expr("revision + 1")}
		if row.Trigger == reviewAdvance && attempted {
			values["text"] = row.Text
		}
		if strings.HasPrefix(row.Trigger, "RESULT:") && attempted {
			values["text"] = row.Text
			values["event_revision"] = ex.EventRevision
		}
		if status == "PENDING" {
			if row.Trigger == reviewAdvance {
				values["status"] = advancePending
			}
			values["retry_after"] = now().Add(time.Minute)
		}
		if err := tx.Model(&TaskNotification{}).Where("id = ? AND status = ?", id, "CLAIMED").Updates(values).Error; err != nil {
			return err
		}
		return audit(tx, Principal{Kind: "employee", EmployeeID: row.EmployeeID, Subject: row.EmployeeID}, "task-notification.delivery", ex.BrandID, mapString(ex.Envelope, "application_id"), "success", map[string]any{"execution_id": row.ExecutionID, "notification_id": row.ID, "delivery_status": status, "message_id": messageID})
	})
	if err != nil && ack != nil {
		if recoveryErr := db.Clauses(clause.OnConflict{DoNothing: true}).Create(ack).Error; recoveryErr != nil {
			return errors.Join(err, recoveryErr)
		}
	}
	if !attempted && err != nil {
		// The transaction failed before touching Feishu. Only release this
		// claim, after rollback, so another notification can still proceed.
		if strings.HasPrefix(candidate.Trigger, "RESULT:") {
			return db.Model(&TaskNotification{}).Where("id = ? AND status = ? AND revision = ?", id, "CLAIMED", candidate.Revision+1).Updates(map[string]any{"status": "AWAITING", "claim_until": time.Time{}, "retry_after": now().Add(time.Minute), "updated_at": now(), "revision": gorm.Expr("revision + 1")}).Error
		}
		var state interface{ SQLState() string }
		if errors.As(err, &state) && state.SQLState() == "55P03" {
			return db.Model(&TaskNotification{}).Where("id = ? AND status = ?", id, "CLAIMED").Updates(map[string]any{"status": candidate.Status, "retry_after": now().Add(time.Second), "updated_at": now(), "revision": gorm.Expr("revision + 1")}).Error
		}
	}
	return err
}

func notificationAuthLock(tx *gorm.DB) *gorm.DB {
	if tx.Dialector.Name() == "postgres" {
		return tx.Clauses(clause.Locking{Strength: "UPDATE", Options: "NOWAIT"})
	}
	return lock(tx)
}

// Keep the dependency order used by management grants. NOWAIT also avoids cycles
// with legacy grant-revocation transactions that lock the grant before employee.
func lockNotificationAuthorization(tx *gorm.DB, ex Execution) error {
	appID := mapString(ex.Envelope, "application_id")
	var brand Brand
	var employee Employee
	var application Application
	var opening BrandApplication
	for _, query := range []struct {
		model any
		where string
		args  []any
	}{
		{&brand, "id = ?", []any{ex.BrandID}},
		{&employee, "id = ?", []any{ex.EmployeeID}},
		{&application, "id = ?", []any{appID}},
		{&opening, "brand_id = ? AND application_id = ?", []any{ex.BrandID, appID}},
	} {
		if err := notificationAuthLock(tx).Take(query.model, append([]any{query.where}, query.args...)...).Error; err != nil {
			return authorizationLookup(err, "PERMISSION_DENIED", 403)
		}
	}
	var brands []BrandMembership
	var modules []ModuleMembership
	var grants []Grant
	if err := notificationAuthLock(tx).Where("employee_id = ? AND brand_id = ?", ex.EmployeeID, ex.BrandID).Order("employee_id, brand_id").Find(&brands).Error; err != nil {
		return err
	}
	if err := notificationAuthLock(tx).Where("employee_id = ? AND brand_id = ? AND module_id = ?", ex.EmployeeID, ex.BrandID, application.ModuleID).Order("employee_id, brand_id, module_id").Find(&modules).Error; err != nil {
		return err
	}
	if err := notificationAuthLock(tx).Where("employee_id = ? AND brand_id = ? AND application_id = ?", ex.EmployeeID, ex.BrandID, appID).Order("id").Find(&grants).Error; err != nil {
		return err
	}
	roles := []string{}
	for _, grant := range grants {
		if grant.RoleID != nil {
			roles = append(roles, *grant.RoleID)
		}
	}
	sort.Strings(roles)
	if len(roles) > 0 {
		var rows []Role
		if err := notificationAuthLock(tx).Where("id IN ?", roles).Order("id").Find(&rows).Error; err != nil {
			return err
		}
	}
	var current Execution
	return notificationAuthLock(tx).Take(&current, "id = ?", ex.ID).Error
}

func trustedTaskNotificationWait(tx *gorm.DB, ex Execution, revision int64) (bool, error) {
	if (ex.State != "WAITING_FOR_USER" && ex.State != "AUTH_EXPIRED") || ex.EventRevision != revision || revision < 1 || ex.LeaseID == "" || ex.Fence <= 0 || ex.LeaseExpiresAt == nil || !ex.LeaseExpiresAt.After(now()) {
		return false, nil
	}
	var resource Resource
	if err := notificationAuthLock(tx).Take(&resource, "id = ?", ex.ResourceID).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return false, nil
		}
		return false, err
	}
	if resource.EmployeeID != ex.EmployeeID || resource.State != "BUSY" {
		return false, nil
	}
	var events []ResourceEvent
	if err := notificationAuthLock(tx).Where("execution_id = ?", ex.ID).Find(&events).Error; err != nil {
		return false, err
	}
	matching := []ResourceEvent{}
	for _, event := range events {
		if mapInt(event.Report, "event_revision") == revision {
			matching = append(matching, event)
		}
	}
	if len(matching) != 1 {
		return false, nil
	}
	event := matching[0]
	return validID(event.EventID) && validID(mapString(event.Receipt, "receipt_id")) && event.Receipt["business_validation_required"] == false && mapString(event.Receipt, "event_id") == event.EventID && mapString(event.Report, "status") == ex.State && mapString(event.Report, "task_id") == mapString(ex.Envelope, "task_id") && mapString(event.Report, "execution_id") == ex.ID && mapString(event.Report, "lease_id") == ex.LeaseID && mapInt(event.Report, "fencing_token") == ex.Fence, nil
}

func (a *App) enqueueTaskNotificationWaits(db *gorm.DB) error {
	after := ""
	for {
		var prefs []TaskNotification
		if err := db.Where("trigger = ? AND enabled = ? AND id > ?", "REMINDER", true, after).Order("id").Limit(40).Find(&prefs).Error; err != nil {
			return err
		}
		for _, pref := range prefs {
			after = pref.ID
			err := coreTransaction(db, func(tx *gorm.DB) error {
				var ex Execution
				if err := tx.Take(&ex, "id = ?", pref.ExecutionID).Error; err != nil {
					return err
				}
				if !contains([]string{"WAITING_FOR_USER", "AUTH_EXPIRED", "OUTCOME_UNKNOWN"}, ex.State) {
					return nil
				}
				if err := lockNotificationAuthorization(tx, ex); err != nil {
					return err
				}
				if err := tx.Take(&ex, "id = ?", pref.ExecutionID).Error; err != nil {
					return err
				}
				var current TaskNotification
				if err := lock(tx).Take(&current, "id = ?", pref.ID).Error; err != nil {
					return err
				}
				if !current.Enabled {
					return nil
				}
				if ex.State == "OUTCOME_UNKNOWN" && reviewNotificationScope(ex) && (ex.ExpiresAt.IsZero() || ex.ExpiresAt.After(now())) {
					return queueUncertain(tx, ex)
				}
				trusted, err := trustedTaskNotificationWait(tx, ex, ex.EventRevision)
				if err != nil || !trusted {
					return err
				}
				owner, found, err := a.readNotificationSelfBinding(tx, ex.EmployeeID)
				var api *APIError
				if errors.As(err, &api) && api.Status == 422 {
					return nil
				}
				if err != nil || !found {
					return err
				}
				row := current
				row.RecipientID = owner.ID
				row.ProviderApplicationID = owner.ProviderApplicationID
				row.ProviderID = owner.ProviderID
				row.Kind = owner.Kind
				row.ID = newID()
				row.Trigger = "WAITING_FOR_USER"
				row.EventRevision = ex.EventRevision
				row.Status = "PENDING"
				row.Revision = 1
				row.MessageID = ""
				row.ClaimUntil = time.Time{}
				row.RetryAfter = time.Time{}
				row.RemindAt = now()
				row.UpdatedAt = now()
				row.Text = "任务编号：" + mapString(ex.Envelope, "task_id") + "\n请本人登录工作站，检查商家账号并完成授权或确认。"
				return tx.Clauses(clause.OnConflict{Columns: []clause.Column{{Name: "execution_id"}, {Name: "trigger"}, {Name: "event_revision"}}, DoNothing: true}).Create(&row).Error
			})
			if err != nil {
				var state interface{ SQLState() string }
				if errors.As(err, &state) && state.SQLState() == "55P03" {
					continue
				}
				if isAuthorizationDenial(err) {
					continue
				}
				return err
			}
		}
		if len(prefs) < 40 {
			return nil
		}
	}
}
