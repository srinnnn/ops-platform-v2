package core

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/url"

	"gorm.io/gorm"
)

// The existing unique key covers execution, trigger and event revision.
// A stable recipient position distinguishes deliveries without inventing events.
func (a *App) createReviewDeliveries(tx *gorm.DB, ex Execution, primary TaskNotificationRecipientBinding, input taskNotificationInput, parent *TaskNotification) error {
	if reviewNotificationScope(ex) && !primaryActivityScope(ex.BrandID, mapString(ex.Envelope, "application_id")) && !a.pilotResultOwner(ex, primary) {
		return fail("VALIDATION_ERROR", 422)
	}
	if !input.IncludeResult && len(input.AdditionalRecipientIDs) == 0 {
		return nil
	}
	if !reviewNotificationScope(ex) {
		return fail("VALIDATION_ERROR", 422)
	}
	if a.pilotNotificationExecution(ex) {
		if _, _, _, err := a.pilotResultContext(tx, ex); err != nil {
			return err
		}
	}
	if len(input.AdditionalRecipientIDs) > 19 {
		return fail("VALIDATION_ERROR", 422)
	}
	seen := map[string]bool{}
	for i, id := range append([]string{primary.ID}, input.AdditionalRecipientIDs...) {
		if !recipientUUID.MatchString(id) {
			return fail("VALIDATION_ERROR", 422)
		}
		binding := primary
		if i != 0 {
			var err error
			binding, err = a.notificationBinding(tx, ex, id)
			if err != nil {
				return err
			}
		}
		if binding.Kind != "person" || binding.BrandID != "" || binding.ApplicationID != "" || seen[binding.ProviderID] {
			return fail("VALIDATION_ERROR", 422)
		}
		seen[binding.ProviderID] = true
		row := *parent
		row.RecipientID = binding.ID
		row.ProviderID = binding.ProviderID
		if i != 0 {
			row.ID = newID()
			row.Trigger = fmt.Sprintf("REMINDER:%02d", i)
			if err := tx.Create(&row).Error; err != nil {
				return err
			}
		}
		if input.IncludeResult {
			row.ID = newID()
			row.Trigger = fmt.Sprintf("RESULT:%02d", i)
			row.Status = "AWAITING"
			row.Text = ""
			if err := tx.Create(&row).Error; err != nil {
				return err
			}
		}
	}
	parent.IncludeResult = input.IncludeResult
	parent.AdditionalRecipientIDs = input.AdditionalRecipientIDs
	return nil
}

func notificationReviewPair(brand, app string) bool {
	// Collector enrollment alone does not grant directory or notification access.
	return primaryActivityScope(brand, app) ||
		brand == reviewProfiles["export"].BrandID && app == reviewProfiles["export"].ApplicationID ||
		brand == reviewProfiles["coupon"].BrandID && app == reviewProfiles["coupon"].ApplicationID ||
		brand == reviewProfiles["workbook"].BrandID && app == reviewProfiles["workbook"].ApplicationID
}

func reviewNotificationScope(ex Execution) bool {
	return ex.SourceApplication == "ops-p4-review" && notificationReviewPair(ex.BrandID, mapString(ex.Envelope, "application_id")) && validID(mapString(ex.Envelope, "task_id"))
}

func reviewRecipientAccess(tx *gorm.DB, brand, app, employee string) error {
	return authorizeAccess(tx, Principal{Kind: "employee", EmployeeID: employee, Subject: employee}, brand, "P4", app, "view", false)
}

// Use only the same trusted projection as the owner's result page. An execution
// finishing does not prove that the review passed or its output was archived.
func (a *App) reviewNotificationText(tx *gorm.DB, ex Execution, to TaskNotificationRecipientBinding) (string, error) {
	if !reviewNotificationScope(ex) {
		return "", fail("PERMISSION_DENIED", 403)
	}
	if !armTerminal(ex.State) || to.Kind != "person" || to.BrandID != "" || to.ApplicationID != "" {
		return "", nil
	}
	if ex.State == "EXECUTION_COMPLETED" && ex.ClosureState != "RECEIVED" && ex.Kind != browserReviewKind && !workspaceServerExecution(ex) {
		return "", nil
	}
	if !primaryActivityScope(ex.BrandID, mapString(ex.Envelope, "application_id")) {
		if !a.pilotResultScope(ex, to) {
			return "", fail("PERMISSION_DENIED", 403)
		}
		return a.pilotResultText(tx, ex, to)
	}
	task := mapString(ex.Envelope, "task_id")
	p := Principal{Kind: "employee", EmployeeID: ex.EmployeeID, Subject: ex.EmployeeID}
	scope, err := a.pairedReviewCollectionScope(tx, p, pairedReviewCollectionQuery{brand: ex.BrandID, application: reviewProfiles["primary"].ApplicationID}, false)
	if err != nil {
		return "", err
	}
	var binding serviceTaskBinding
	err = notificationAuthLock(tx).Take(&binding, "id = ?", bindingID(scope.service, task)).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	if binding.ExecutionID != ex.ID || !binding.matchesExecution(ex) {
		return "", nil
	}
	var row serviceTaskWorkspace
	err = tx.Select("task_key, employee_scope, task_id, employee_id, revision, summary").Take(&row, "task_key = ?", scope.key("task", task)).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	trusted, err := trustedReviewCollectionRow(tx, scope, row)
	if err != nil || !trusted {
		return "", err
	}
	summary, ok := reviewCollectionProjection(row, scope)
	if !ok {
		return "", nil
	}
	var identity struct {
		ExecutionID string `json:"execution_id"`
	}
	if json.Unmarshal([]byte(row.Summary), &identity) != nil || identity.ExecutionID != "" && identity.ExecutionID != ex.ID {
		return "", nil
	}
	conclusion := map[string]string{"FAILED": "执行失败", "CANCELLED": "已取消", "EXPIRED": "已过期"}[ex.State]
	file := "暂无可用文件"
	if ex.Kind == browserReviewKind {
		if identity.ExecutionID != ex.ID || mapString(ex.Envelope, "task_type") != browserReviewType {
			return "", nil
		}
		if ex.State == "EXECUTION_COMPLETED" {
			var view struct {
				Job    browserJob `json:"browser_job"`
				Device string     `json:"execution_device"`
			}
			if json.Unmarshal([]byte(row.Summary), &view) != nil || view.Device != "browser" || view.Job.Status != "COMPLETED" || view.Job.Execution != ex.ID || view.Job.Preparation != task {
				return "", nil
			}
			conclusion = "复查结果已回传，请核实商品差异和优惠规则"
		}
		if conclusion == "" {
			return "", nil
		}
		brand := notificationBrand(ex)
		text := fmt.Sprintf("【%s 活动复查】\n任务编号：%s\n%s", brand, task, conclusion)
		if to.EmployeeID != ex.EmployeeID {
			return text + "\n如需查看详情，请联系任务创建人。", nil
		}
		return text + "\n请在员工数字工作站的执行记录中查看。", nil
	}
	if ex.State == "EXECUTION_COMPLETED" {
		if identity.ExecutionID != ex.ID {
			return "", nil
		}
		result, _ := summary["review_result"].(map[string]any)
		if !validID(ex.ResultRef) || result["review_id"] != ex.ResultRef {
			return "", nil
		}
		switch summary["state"] {
		case "COMPLETED":
			conclusion = map[string]string{"PASS": "核对通过", "FAIL": "核对未通过"}[mapString(summary, "review_outcome")]
			if conclusion == "" {
				return "", nil
			}
		case "INCOMPLETE":
			conclusion = "核对未完成"
		case "FAILED":
			conclusion = "核对失败"
		default:
			return "", nil
		}
		archive, _ := summary["file_archive"].(map[string]any)
		output, _ := archive["output"].(map[string]any)
		files, _ := output["files"].([]map[string]string)
		if archive["state"] == "VERIFIED" && output["state"] == "VERIFIED" && len(files) == 1 {
			var record FileRecord
			err := tx.Select("id").Take(&record, "id = ? AND task_id = ? AND brand_id = ? AND application_id = ? AND module_id = ? AND created_by = ?", files[0]["file_id"], task, ex.BrandID, scope.app, scope.module, ex.EmployeeID).Error
			if err == nil {
				file = "结果文件已归档"
			} else if !errors.Is(err, gorm.ErrRecordNotFound) {
				return "", err
			}
		}
	}
	if conclusion == "" {
		return "", nil
	}
	brand := notificationBrand(ex)
	text := fmt.Sprintf("【%s 核对结果】\n任务编号：%s\n结论：%s\n文件：%s", brand, task, conclusion, file)
	if to.EmployeeID != ex.EmployeeID {
		return text + "\n如需查看详情，请联系任务创建人。", nil
	}
	if a.Config.PublicOrigin == "https://"+shanghaiPortalHost {
		return text + "\n登录查看：" + a.Config.PublicOrigin + "/workspace/review-result?brand_id=" + url.QueryEscape(ex.BrandID) + "&task_id=" + url.QueryEscape(task), nil
	}
	return text + "\n请登录员工工作站查看详情。", nil
}
