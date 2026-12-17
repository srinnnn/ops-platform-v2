package core

import (
	"context"
	"encoding/json"
	"errors"
	"net/url"
	"strings"
	"time"

	"github.com/srinnnn/ops-core/internal/feishu"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

func notificationBrand(ex Execution) string {
	return map[string]string{anfToolkitBrand: "AF", hcoToolkitBrand: "HCO", bapeToolkitBrand: "BAPE", rapidoSITBrand: "Rapido", columbiaSITBrand: "Columbia"}[ex.BrandID]
}

type cardSender interface {
	SendCard(context.Context, string, feishu.Recipient, string, string, string) feishu.Result
}

func (a *App) sendNotificationCard(ctx context.Context, sender TaskNotificationSender, ex Execution, b TaskNotificationRecipientBinding, row TaskNotification) feishu.Result {
	to := feishu.Recipient{Kind: feishu.RecipientKind(row.Kind), ID: row.ProviderID}
	cards, ok := sender.(cardSender)
	if !ok {
		return sender.SendText(ctx, row.ID, to, row.Text)
	}
	title := "任务提醒"
	task := mapString(ex.Envelope, "task_id")
	link := ""
	owner := b.EmployeeID == ex.EmployeeID && b.BrandID == "" && b.ApplicationID == "" && b.Kind == "person"
	if owner && a.Config.PublicOrigin == "https://"+shanghaiPortalHost && reviewNotificationScope(ex) {
		link = a.Config.PublicOrigin + "/workspace/history?brand_id=" + url.QueryEscape(ex.BrandID)
	}
	body := row.Text
	switch {
	case row.Trigger == reviewAdvance:
		title = "定时复查即将开始"
	case row.Trigger == "WAITING_FOR_USER":
		title = "需要本人登录或授权"
	case strings.HasPrefix(row.Trigger, "UNCERTAIN:"):
		title = "结果待确认"
	case strings.HasPrefix(row.Trigger, "RESULT:"):
		title = "复查完成"
		if ex.State != "EXECUTION_COMPLETED" || strings.Contains(body, "核对失败") {
			title = "复查未完成"
		} else if strings.Contains(body, "核对未通过") || strings.Contains(body, "核对未完成") {
			title = "复查发现异常"
		}
		if ex.State == "FAILED" || strings.Contains(body, "核对失败") {
			title = "复查失败"
		}
		if ex.Kind == browserReviewKind {
			if ex.State == "EXECUTION_COMPLETED" {
				title = "复查结果待核实"
			}
		} else if link != "" && anfActivityScope(ex.BrandID, mapString(ex.Envelope, "application_id")) {
			link = a.Config.PublicOrigin + "/workspace/review-result?brand_id=" + url.QueryEscape(ex.BrandID) + "&task_id=" + url.QueryEscape(task)
			body = strings.TrimSuffix(body, "\n登录查看："+link)
		}
	default:
		if !owner && reviewNotificationScope(ex) {
			body = "任务编号：" + task + "\n任务已登记。详情请联系任务创建人。"
		}
	}
	return cards.SendCard(ctx, row.ID, to, strings.TrimSpace(notificationBrand(ex)+" "+title), body, link)
}

// A task with an uncertain outcome may later finish. Keep the final result
// subscription intact and deduplicate the warning per recipient and event.
func queueUncertain(tx *gorm.DB, ex Execution) error {
	var results []TaskNotification
	if err := tx.Where("execution_id = ? AND trigger LIKE ? AND status = ? AND enabled = ?", ex.ID, "RESULT:%", "AWAITING", true).Find(&results).Error; err != nil {
		return err
	}
	for _, n := range results {
		n.ID = newID()
		n.Trigger = "UNCERTAIN:" + strings.TrimPrefix(n.Trigger, "RESULT:")
		n.EventRevision = ex.EventRevision
		n.Status = "PENDING"
		n.Revision = 1
		n.RemindAt = now()
		n.RetryAfter = time.Time{}
		n.ClaimUntil = time.Time{}
		n.UpdatedAt = now()
		n.Text = "任务编号：" + mapString(ex.Envelope, "task_id") + "\n结果待确认，系统正在核对。请勿重复提交。"
		if err := tx.Clauses(clause.OnConflict{Columns: []clause.Column{{Name: "execution_id"}, {Name: "trigger"}, {Name: "event_revision"}}, DoNothing: true}).Create(&n).Error; err != nil {
			return err
		}
	}
	return nil
}

func (a *App) pilotNotificationText(tx *gorm.DB, ex Execution, to TaskNotificationRecipientBinding) (string, error) {
	app, task := mapString(ex.Envelope, "application_id"), mapString(ex.Envelope, "task_id")
	row, ok := a.registeredPilotWorkspace(tx, ex.BrandID, app, task, ex.EmployeeID)
	if !ok {
		return "", nil
	}
	scope := workspaceScope{service: a.Config.SharedWorkload.ServiceID, brand: ex.BrandID, app: app, module: "P4"}
	var binding serviceTaskBinding
	err := notificationAuthLock(tx).Take(&binding, "id = ?", bindingID(scope.service, task)).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	if !binding.matchesExecution(ex) || binding.ExecutionID != ex.ID || binding.Revoked {
		return "", nil
	}
	conclusion := map[string]string{"FAILED": "执行失败", "EXPIRED": "已过期", "CANCELLED": "已取消"}[ex.State]
	if ex.State == "EXECUTION_COMPLETED" {
		var identity struct {
			Execution string `json:"execution_id"`
		}
		if json.Unmarshal([]byte(row.Summary), &identity) != nil || identity.Execution != ex.ID {
			return "", nil
		}
		if !workspaceServerExecution(ex) && ex.ResultRef != task {
			return "", nil
		}
		item := projectReviewCollection(row, scope, &binding)
		if item.BindingState != "BOUND" || item.SourceState != "AVAILABLE" {
			return "", nil
		}
		if err := verifyReviewArchive(tx, scope, &item); err != nil {
			return "", err
		}
		if item.FileArchive == nil || item.FileArchive.State != "VERIFIED" {
			return "", nil
		}
		if workspaceServerExecution(ex) {
			if err := verifyWorkspaceServiceResult(tx, scope, row, binding, ex.ResultRef); err != nil {
				return "", nil
			}
		}
		switch item.State {
		case "COMPLETED":
			conclusion = map[string]string{"PASS": "核对通过", "FAIL": "核对未通过"}[item.Outcome]
		case "INCOMPLETE":
			conclusion = "核对未完成"
		case "FAILED":
			conclusion = "核对失败"
		}
	}
	if conclusion == "" {
		return "", nil
	}
	text := "【" + notificationBrand(ex) + " 核对结果】\n任务编号：" + task + "\n结论：" + conclusion
	if to.EmployeeID != ex.EmployeeID {
		return text + "\n如需查看详情，请联系任务创建人。", nil
	}
	return text + "\n请登录员工工作站查看执行记录。", nil
}
