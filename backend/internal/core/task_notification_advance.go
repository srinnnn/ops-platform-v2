package core

import (
	"errors"
	"time"

	"gorm.io/gorm"
)

const reviewAdvance = "REVIEW_ADVANCE"

// Older workers require a REMINDER preference for PENDING rows.
const advancePending = "ADVANCE_PENDING"

func (a *App) queueReviewAdvance(tx *gorm.DB, s reviewSchedule) error {
	if !notificationReviewPair(s.BrandID, s.ApplicationID) || a.Config.TaskNotifications == nil {
		return nil
	}
	b, ok, err := a.readNotificationSelfBinding(tx, s.EmployeeID)
	var api *APIError
	if errors.As(err, &api) && api.Status == 422 {
		return nil
	}
	if err != nil || !ok {
		return err
	}
	return tx.Create(&TaskNotification{ID: newID(), ExecutionID: s.ExecutionID, EmployeeID: s.EmployeeID,
		Trigger: reviewAdvance, Enabled: true, Revision: 1, RecipientID: b.ID, ProviderID: b.ProviderID,
		ProviderApplicationID: b.ProviderApplicationID, Kind: b.Kind, RemindAt: s.DueAt.Add(-5 * time.Minute),
		Status: advancePending, UpdatedAt: now()}).Error
}

func reviewAdvanceText(tx *gorm.DB, ex Execution, b TaskNotificationRecipientBinding) (string, error) {
	if !reviewNotificationScope(ex) || ex.State != "SCHEDULED" || b.EmployeeID != ex.EmployeeID || b.BrandID != "" || b.ApplicationID != "" || b.Kind != "person" {
		return "", nil
	}
	// The caller holds the execution lock, which transitionSchedule must update first.
	var s reviewSchedule
	err := tx.Take(&s, "task_id = ?", mapString(ex.Envelope, "task_id")).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	if s.ExecutionID != ex.ID || s.EmployeeID != ex.EmployeeID || s.BrandID != ex.BrandID || s.ApplicationID != mapString(ex.Envelope, "application_id") || s.Status != "SCHEDULED" {
		return "", nil
	}
	names, err := readExecutionDisplayNames(tx, []string{ex.ID})
	if err != nil {
		return "", err
	}
	name := names[ex.ID].DisplayName
	if name == "" {
		name = s.TaskID
	}
	brand := notificationBrand(ex)
	at := now()
	if !s.DueAt.After(at) || s.DueAt.After(at.Add(5*time.Minute)) {
		return "", nil
	}
	instruction := "请保持指定电脑在线、商家账号已登录。"
	if ex.Kind == browserReviewKind {
		instruction = "请在同一浏览器保持中台和先锋工作台打开并已登录。"
	}
	return "【" + brand + " 定时复查即将开始】\n任务：" + name + "\n计划时间：" + s.DueAt.In(time.FixedZone("北京时间", 8*3600)).Format("01月02日 15:04:05") + "（北京时间）\n" + instruction, nil
}
