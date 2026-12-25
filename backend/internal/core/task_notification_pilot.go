package core

import (
	"encoding/json"
	"errors"
	"fmt"

	"gorm.io/gorm"
)

// The owner remains primary. Additional staff use the existing directory and per-delivery access checks.
func (a *App) pilotResultOwner(ex Execution, to TaskNotificationRecipientBinding) bool {
	return to.EmployeeID == ex.EmployeeID && a.pilotResultScope(ex, to)
}
func (a *App) pilotResultScope(ex Execution, to TaskNotificationRecipientBinding) bool {
	return to.Kind == "person" && validID(to.EmployeeID) && to.BrandID == "" && to.ApplicationID == "" && a.pilotNotificationExecution(ex)
}
func (a *App) pilotNotificationExecution(ex Execution) bool {
	app := mapString(ex.Envelope, "application_id")
	return ex.SourceApplication == "ops-p4-review" && validID(mapString(ex.Envelope, "task_id")) &&
		mapString(ex.Envelope, "task_type") == "review" && (ex.Kind == "EMPLOYEE_AGENT" || workspaceServerExecution(ex)) &&
		notificationReviewPair(ex.BrandID, app) && !primaryActivityScope(ex.BrandID, app) &&
		(a.registeredPilotScope(ex.BrandID, app) || !basePlatformDelivery && a.reviewScopeEnabled(ex.BrandID, app))
}

// Both enrollment and delivery must still refer to the original assignment.
// The caller has locked the execution, its owner and the recipient.
func (a *App) pilotResultContext(tx *gorm.DB, ex Execution) (workspaceScope, serviceTaskWorkspace, serviceTaskBinding, error) {
	s := workspaceScope{service: a.Config.SharedWorkload.ServiceID, module: "P4", brand: ex.BrandID, app: mapString(ex.Envelope, "application_id")}
	task := mapString(ex.Envelope, "task_id")
	var row serviceTaskWorkspace
	var b serviceTaskBinding
	if err := authorizationLookup(notificationAuthLock(tx).Take(&b, "id = ?", bindingID(s.service, task)).Error, "PERMISSION_DENIED", 403); err != nil {
		return s, row, b, err
	}
	if b.ServiceID != s.service || b.ExecutionID != ex.ID || !b.matchesExecution(ex) || b.Report != "" || b.Revoked || b.Revision < 1 || b.ExpiresAt == nil {
		return s, row, b, fail("PERMISSION_DENIED", 403)
	}
	if err := releasedReviewOwner(tx, s, ex.EmployeeID); err != nil {
		return s, row, b, err
	}
	if err := authorizationLookup(notificationAuthLock(tx).Take(&row, "task_key = ?", s.key("task", task)).Error, "PERMISSION_DENIED", 403); err != nil {
		return s, row, b, err
	}
	if row.TaskID != task || row.EmployeeID != ex.EmployeeID || row.EmployeeScope != s.key("employee", ex.EmployeeID) || row.Revision < 1 ||
		row.OwnerKey != s.key("request", ex.EmployeeID, row.IdempotencyKey) || !a.registeredExecutionAccount(ex) || !a.registeredPilotMatches(row.Summary, row.Payload, s, task, ex.EmployeeID) {
		return s, row, b, fail("PERMISSION_DENIED", 403)
	}
	return s, row, b, nil
}

func (a *App) pilotResultText(tx *gorm.DB, ex Execution, to TaskNotificationRecipientBinding) (string, error) {
	s, row, b, err := a.pilotResultContext(tx, ex)
	if err != nil {
		return "", err
	}
	brand := notificationBrand(ex)
	if brand == "" {
		return "", nil
	}
	var identity struct {
		ExecutionID string `json:"execution_id"`
	}
	if json.Unmarshal([]byte(row.Summary), &identity) != nil || identity.ExecutionID != "" && identity.ExecutionID != ex.ID {
		return "", nil
	}
	conclusion := map[string]string{"FAILED": "执行失败", "CANCELLED": "已取消", "EXPIRED": "已过期"}[ex.State]
	if ex.State == "EXECUTION_COMPLETED" {
		item := a.projectReviewCollection(row, s, &b)
		files := item.FileArchive
		if files == nil || files.State != "VERIFIED" || len(files.Inputs.Files) != 1 || len(files.Output.Files) != 1 {
			return "", nil
		}
		in, out := files.Inputs.Files[0], files.Output.Files[0]
		if in.FileID == out.FileID || !registeredPilotOriginal(tx, s, row) {
			return "", nil
		}
		if err := verifyReviewArchive(tx, s, &item); err != nil {
			return "", err
		}
		if item.chromeExport {
			if _, err := a.reconcileDocumentReview(tx, ex, &item); err != nil {
				return "", err
			}
		}
		if files.State != "VERIFIED" {
			return "", nil
		}
		// Device tasks report the task ID after a verified stop. Workbook server
		// runs instead commit the result file ID, without a device closure.
		if workspaceServerExecution(ex) {
			if ex.ResultRef != out.FileID || a.verifyWorkspaceServiceResult(tx, s, row, b, ex.ResultRef) != nil {
				return "", nil
			}
		} else if ex.ClosureState != "RECEIVED" || ex.ResultRef != row.TaskID {
			return "", nil
		}
		if ex.Kind == "EMPLOYEE_AGENT" {
			matched, err := pilotClosureMatches(tx, s, ex, row, out)
			if err != nil || !matched {
				return "", err
			}
		}
		claim := sharedCredential{ServiceID: s.service, EmployeeID: row.EmployeeID, Scope: b.SharedTaskScope}
		if err := a.verifyReviewResultArchive(tx, claim, reviewClosureProof{OutputFileID: out.FileID, OutputSHA256: out.SHA256}); err != nil {
			var api *APIError
			if errors.As(err, &api) && api.Code == "REVIEW_RESULT_ARCHIVE_MISMATCH" {
				return "", nil
			}
			return "", err
		}
		switch item.State {
		case "COMPLETED":
			if item.ReviewResult == nil || item.ReviewResult.StandardSHA256 != in.SHA256 {
				return "", nil
			}
			conclusion = map[string]string{"PASS": "核对通过", "FAIL": "发现业务差异"}[item.Outcome]
		case "INCOMPLETE":
			conclusion = "核对未完成"
		}
	}
	if conclusion == "" {
		return "", nil
	}
	text := fmt.Sprintf("【%s 复查结果】\n任务编号：%s\n结论：%s", brand, row.TaskID, conclusion)
	if to.EmployeeID != ex.EmployeeID {
		return text + "\n如需查看详情，请联系任务创建人。", nil
	}
	return text + "\n请登录员工工作站查看详情。", nil
}

// A coupon revision may replace the workspace output after closure. A valid
// newer archive is not proof that the original execution produced it.
func pilotClosureMatches(tx *gorm.DB, s workspaceScope, ex Execution, row serviceTaskWorkspace, out reviewCollectionArchiveFile) (bool, error) {
	var res Resource
	if err := tx.Select("id,generation,employee_id").Take(&res, "id = ?", ex.ResourceID).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return false, nil
		}
		return false, err
	}
	if res.EmployeeID != ex.EmployeeID {
		return false, nil
	}
	key := digest([]any{"service", s.service, reviewClosureScope, reviewClosureKey(ex, res)})
	var receipt IdempotencyRecord
	if err := tx.Take(&receipt, "key_hash = ?", key).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return false, nil
		}
		return false, err
	}
	var proof reviewClosureProof
	if json.Unmarshal([]byte(receipt.Response), &proof) != nil || !proof.valid() || receipt.RequestHash != digest(proof) || !proof.matches(ex, res) ||
		proof.ResultID != row.TaskID || proof.OutputFileID != out.FileID || proof.OutputSHA256 != out.SHA256 {
		return false, nil
	}
	var doc struct {
		Result  reviewCollectionResult `json:"review_result"`
		Receipt struct {
			Task      string `json:"task_id"`
			Execution string `json:"execution_id"`
			Result    string `json:"result_id"`
			SHA       string `json:"result_sha256"`
		} `json:"result_receipt"`
	}
	if json.Unmarshal([]byte(row.Summary), &doc) != nil {
		return false, nil
	}
	// EXPORT certifies the details digest; its public review_result hashes the summary.
	if s.app == reviewProfiles["export"].ApplicationID {
		r := doc.Receipt
		return r.Task == row.TaskID && r.Execution == ex.ID && r.Result == proof.ResultID && r.SHA == proof.ResultSHA256, nil
	}
	return doc.Result.ResultSHA256 == proof.ResultSHA256, nil
}
