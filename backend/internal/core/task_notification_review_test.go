package core

import (
	"context"
	"encoding/json"
	"github.com/srinnnn/ops-core/internal/feishu"
	"os"
	"strings"
	"testing"
	"time"
)

type reviewMessages map[string][]string

func (s reviewMessages) SendText(_ context.Context, id string, to feishu.Recipient, text string) feishu.Result {
	s[to.ID] = append(s[to.ID], text)
	return feishu.Result{Status: feishu.Accepted, MessageID: id}
}

const peerBinding = "d4444444-4444-4444-8444-444444444444"
const reviewNotifyPath = "/me/executions/review-ex/notifications"

func reviewNotifyFixture(t *testing.T, brand string) *App {
	t.Helper()
	a := seedNotificationFixture(t, reviewCollectionFixture(t))
	a.Config.PublicOrigin = "https://" + shanghaiPortalHost
	a.Config.SharedWorkload.ReviewPilots = []ReviewPilotScope{{BrandID: brand, ApplicationID: anfHcoToolkitApp}}
	addSelfTarget(t, a, peerBinding)
	for _, v := range []any{
		&BrandMembership{EmployeeID: "target", BrandID: brand, Active: true, Confirmed: true, Epoch: 1, Revision: 1},
		&ModuleMembership{EmployeeID: "target", BrandID: brand, ModuleID: "P4", Active: true, Confirmed: true, Epoch: 1, Revision: 1},
		&Grant{ID: "target-access", EmployeeID: "target", BrandID: brand, Epoch: 1, ModuleID: "P4", ApplicationID: anfHcoToolkitApp, Actions: []string{"view"}, StartsAt: syntheticGrantStart(), Status: "ACTIVE", Revision: 1},
		&Grant{ID: "owner-exec", EmployeeID: "user", BrandID: brand, Epoch: 1, ModuleID: "P4", ApplicationID: anfHcoToolkitApp, Actions: []string{"execute"}, StartsAt: syntheticGrantStart(), Status: "ACTIVE", Revision: 1},
		&Execution{ID: "review-ex", EmployeeID: "user", BrandID: brand, Envelope: map[string]any{"application_id": anfHcoToolkitApp, "task_id": "review-task"}, SourceApplication: "ops-p4-review", State: "RUNNING", ExpiresAt: now().Add(time.Hour)},
	} {
		if err := a.DB.Create(v).Error; err != nil {
			t.Fatal(err)
		}
	}
	reviewCollectionRow(t, a, brand, "review-task", "user")
	if err := a.DB.Model(&serviceTaskBinding{}).Where("task_id = ?", "review-task").Update("execution_id", "review-ex").Error; err != nil {
		t.Fatal(err)
	}
	return a
}
func finishReviewNotify(t *testing.T, a *App, brand string) {
	t.Helper()
	if err := a.DB.Create(&FileRecord{ID: "sensitive-id", BrandID: brand, ModuleID: "P4", ApplicationID: anfHcoToolkitApp, TaskID: "review-task", CreatedBy: "user", StorageKey: "synthetic", LineageID: "synthetic", Version: 1}).Error; err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile("testdata/af_hco_review_result_pass_v1.json")
	if err != nil {
		t.Fatal(err)
	}
	summary, err := json.Marshal(map[string]any{"task_id": "review-task", "brand_id": brand, "application_id": anfHcoToolkitApp, "employee_id": "user", "execution_id": "review-ex", "state": "COMPLETED", "review_outcome": "PASS", "review_result": json.RawMessage(raw), "file_archive": map[string]any{"state": "VERIFIED", "inputs": map[string]any{"state": "VERIFIED"}, "output": map[string]any{"state": "VERIFIED", "files": []any{map[string]any{"file_id": "sensitive-id"}}}}})
	if err != nil {
		t.Fatal(err)
	}
	if err := a.DB.Model(&serviceTaskWorkspace{}).Where("task_id = ?", "review-task").Update("summary", string(summary)).Error; err != nil {
		t.Fatal(err)
	}
	if err := a.DB.Model(&Execution{}).Where("id = ?", "review-ex").Updates(map[string]any{"state": "EXECUTION_COMPLETED", "closure_state": "RECEIVED", "result_ref": "synthetic-review", "event_revision": 4}).Error; err != nil {
		t.Fatal(err)
	}
}
func TestTaskNotificationReviewFanout(t *testing.T) {
	for _, brand := range []string{anfToolkitBrand, hcoToolkitBrand} {
		a := reviewNotifyFixture(t, brand)
		path := "/me/task-notification-employees?brand_id=" + brand + "&application_id=" + anfHcoToolkitApp + "&q=目标"
		_, res := requestIDCall(t, a, "GET", path, "user", "", nil, 200)
		if len(res["items"].([]any)) != 1 {
			t.Fatal(res)
		}
		input := taskNotificationInput{RecipientID: immediateNotificationRecipient, AdditionalRecipientIDs: []string{peerBinding}, IncludeResult: true}
		requestIDCall(t, a, "POST", reviewNotifyPath, "user", "", input, 200)
		requestIDCall(t, a, "POST", reviewNotifyPath, "user", "", input, 200)
		_, read := requestIDCall(t, a, "GET", reviewNotifyPath, "user", "", nil, 200)
		if read["immediate"] != true || read["include_result"] != true || read["additional_recipient_ids"].([]any)[0] != peerBinding {
			t.Fatal(read)
		}
		input.AdditionalRecipientIDs = nil
		requestIDCall(t, a, "POST", reviewNotifyPath, "user", "", input, 409)
		messages := reviewMessages{}
		pass := func() {
			if err := a.RunTaskNotificationPass(context.Background(), messages); err != nil {
				t.Fatal(err)
			}
		}
		pass()
		if len(messages["ou_fixture"]) != 1 || len(messages["ou_synthetic_target"]) != 1 {
			t.Fatal(messages)
		}
		finishReviewNotify(t, a, brand)
		pass()
		pass()
		owner, peer := messages["ou_fixture"], messages["ou_synthetic_target"]
		if len(owner) != 2 || len(peer) != 2 || !strings.Contains(owner[1], "/workspace/review-result?brand_id="+brand+"&task_id=review-task") || strings.Contains(peer[1], "https:") || !strings.Contains(peer[1], "联系任务创建人") || !strings.Contains(peer[1], "核对通过") || !strings.Contains(peer[1], "已归档") || strings.Contains(peer[1], "sensitive-id") {
			t.Fatal(messages)
		}
	}
}
func TestTaskNotificationReviewRevocation(t *testing.T) {
	a := reviewNotifyFixture(t, anfToolkitBrand)
	input := taskNotificationInput{RecipientID: immediateNotificationRecipient, AdditionalRecipientIDs: []string{immediateNotificationRecipient}, IncludeResult: true}
	requestIDCall(t, a, "POST", reviewNotifyPath, "user", "", input, 422)
	input.AdditionalRecipientIDs = []string{peerBinding}
	requestIDCall(t, a, "POST", reviewNotifyPath, "user", "", input, 200)
	if err := a.DB.Model(&Grant{}).Where("id = ?", "target-access").Update("status", "REVOKED").Error; err != nil {
		t.Fatal(err)
	}
	_, res := requestIDCall(t, a, "GET", "/me/task-notification-employees?brand_id="+anfToolkitBrand+"&application_id="+anfHcoToolkitApp+"&q=目标", "user", "", nil, 200)
	if len(res["items"].([]any)) != 0 {
		t.Fatal(res)
	}
	messages := reviewMessages{}
	if err := a.RunTaskNotificationPass(context.Background(), messages); err != nil {
		t.Fatal(err)
	}
	finishReviewNotify(t, a, anfToolkitBrand)
	if err := a.RunTaskNotificationPass(context.Background(), messages); err != nil {
		t.Fatal(err)
	}
	if len(messages) != 1 || len(messages["ou_fixture"]) != 2 {
		t.Fatal(messages)
	}
}
func TestTaskNotificationReviewResultGuards(t *testing.T) {
	for _, tc := range []string{"no-opt-in", "cancel", "late-closure", "mismatch", "untrusted-origin", "unknown", "failed-execution", "expired-unconfirmed", "failed-check", "missing-file", "too-many", "not-allowed", "scheduled"} {
		t.Run(tc, func(t *testing.T) {
			a := reviewNotifyFixture(t, hcoToolkitBrand)
			input := taskNotificationInput{RecipientID: immediateNotificationRecipient, IncludeResult: tc != "no-opt-in"}
			if tc == "too-many" {
				input.AdditionalRecipientIDs = make([]string, 20)
				requestIDCall(t, a, "POST", reviewNotifyPath, "user", "", input, 422)
				return
			}
			if tc == "not-allowed" {
				if err := a.DB.Model(&Grant{}).Where("id = ?", "target-access").Update("status", "REVOKED").Error; err != nil {
					t.Fatal(err)
				}
				input.AdditionalRecipientIDs = []string{peerBinding}
				requestIDCall(t, a, "POST", reviewNotifyPath, "user", "", input, 403)
				return
			}
			if tc == "scheduled" {
				at := now().Add(time.Minute)
				input.RemindAt = &at
				input.AdditionalRecipientIDs = []string{peerBinding}
			}
			requestIDCall(t, a, "POST", reviewNotifyPath, "user", "", input, 200)
			if tc == "cancel" {
				requestIDCall(t, a, "POST", reviewNotifyPath+"/cancellations", "user", "", map[string]any{}, 200)
			}
			finishReviewNotify(t, a, hcoToolkitBrand)
			must := func(err error) {
				if err != nil {
					t.Fatal(err)
				}
			}
			exec := a.DB.Model(&Execution{}).Where("id = ?", "review-ex")
			switch tc {
			case "late-closure":
				must(exec.Update("closure_state", "REVIEW_REQUIRED").Error)
			case "failed-execution":
				must(exec.Updates(map[string]any{"state": "FAILED", "closure_state": "", "result_ref": ""}).Error)
			case "expired-unconfirmed":
				must(exec.Updates(map[string]any{"closure_state": "REVIEW_REQUIRED", "expires_at": now().Add(-time.Minute)}).Error)
			case "mismatch":
				must(exec.Update("result_ref", "other-review").Error)
			case "unknown":
				must(exec.Update("state", "OUTCOME_UNKNOWN").Error)
			case "untrusted-origin":
				a.Config.PublicOrigin = "https://" + shanghaiPortalHost + ".invalid"
			case "missing-file":
				must(a.DB.Model(&FileRecord{}).Where("id = ?", "sensitive-id").Update("task_id", "other-task").Error)
			case "failed-check":
				var row serviceTaskWorkspace
				must(a.DB.Take(&row, "task_id = ?", "review-task").Error)
				var summary map[string]any
				must(json.Unmarshal([]byte(row.Summary), &summary))
				raw, err := os.ReadFile("testdata/af_hco_review_result_v1.json")
				must(err)
				summary["review_result"] = json.RawMessage(raw)
				summary["review_outcome"] = "FAIL"
				data, err := json.Marshal(summary)
				must(err)
				must(a.DB.Model(&row).Update("summary", string(data)).Error)
			}
			m := reviewMessages{}
			pass := func() { must(a.RunTaskNotificationPass(context.Background(), m)) }
			pass()
			switch tc {
			case "unknown":
				pass()
				if len(m["ou_fixture"]) != 1 || !strings.Contains(m["ou_fixture"][0], "结果待确认") {
					t.Fatal(m)
				}
			case "late-closure":
				if len(m) != 0 {
					t.Fatal(m)
				}
				must(a.DB.Model(&Execution{}).Where("id = ?", "review-ex").Update("closure_state", "RECEIVED").Error)
				must(a.DB.Model(&TaskNotification{}).Where("status = ?", "AWAITING").Update("retry_after", now().Add(-time.Minute)).Error)
				pass()
				if len(m["ou_fixture"]) != 1 {
					t.Fatal(m)
				}
			case "expired-unconfirmed":
				var result TaskNotification
				must(a.DB.Take(&result, "trigger = ?", "RESULT:00").Error)
				if result.Status != "SUPPRESSED" || len(m) != 0 {
					t.Fatal(result.Status, m)
				}
			case "failed-execution", "untrusted-origin", "failed-check", "missing-file":
				expect := map[string]string{"failed-execution": "执行失败", "untrusted-origin": "请登录员工工作站", "failed-check": "核对未通过", "missing-file": "暂无可用文件"}[tc]
				if len(m["ou_fixture"]) != 1 || !strings.Contains(m["ou_fixture"][0], expect) || strings.Contains(m["ou_fixture"][0], ".invalid") {
					t.Fatal(m)
				}
			default:
				if len(m) != 0 {
					t.Fatal(m)
				}
			}
		})
	}
}
func TestTaskNotificationReviewReadRetry(t *testing.T) {
	a := reviewNotifyFixture(t, anfToolkitBrand)
	requestIDCall(t, a, "POST", reviewNotifyPath, "user", "", taskNotificationInput{RecipientID: immediateNotificationRecipient, IncludeResult: true}, 200)
	finishReviewNotify(t, a, anfToolkitBrand)
	requestIDCall(t, a, "POST", "/me/executions/ne/notifications", "user", "", taskNotificationInput{RecipientID: immediateNotificationRecipient}, 200)
	key := taskWorkspaceScopeKey{"P4", anfHcoToolkitApp, anfToolkitBrand}
	grant := a.taskWorkspaceGrants[key]
	delete(a.taskWorkspaceGrants, key)
	m := reviewMessages{}
	if err := a.RunTaskNotificationPass(context.Background(), m); err != nil {
		t.Fatal(err)
	}
	var result TaskNotification
	if err := a.DB.Take(&result, "trigger = ?", "RESULT:00").Error; err != nil {
		t.Fatal(err)
	}
	if result.Status != "AWAITING" || !result.RetryAfter.After(now()) || len(m["ou_fixture"]) != 1 || !strings.Contains(m["ou_fixture"][0], "任务提醒") {
		t.Fatal(result.Status, m)
	}
	a.taskWorkspaceGrants[key] = grant
	if err := a.DB.Model(&result).Update("retry_after", now().Add(-time.Second)).Error; err != nil {
		t.Fatal(err)
	}
	if err := a.RunTaskNotificationPass(context.Background(), m); err != nil {
		t.Fatal(err)
	}
	if len(m["ou_fixture"]) != 2 || !strings.Contains(m["ou_fixture"][1], "核对通过") {
		t.Fatal(m)
	}
}
func TestTaskNotificationReviewUnknownNeverReplays(t *testing.T) {
	a := reviewNotifyFixture(t, anfToolkitBrand)
	requestIDCall(t, a, "POST", reviewNotifyPath, "user", "", taskNotificationInput{RecipientID: immediateNotificationRecipient, IncludeResult: true}, 200)
	finishReviewNotify(t, a, anfToolkitBrand)
	sender := &notificationTestSender{result: feishu.Result{Status: feishu.Unknown}}
	for i := 0; i < 2; i++ {
		if err := a.RunTaskNotificationPass(context.Background(), sender); err != nil {
			t.Fatal(err)
		}
	}
	var result TaskNotification
	if err := a.DB.Take(&result, "trigger = ?", "RESULT:00").Error; err != nil {
		t.Fatal(err)
	}
	if result.Status != "UNKNOWN" || sender.calls != 1 {
		t.Fatal(result.Status, sender.calls)
	}
	// The audit records a persisted transition. Only its delivery_status describes delivery.
	var events []AuditEvent
	if err := a.DB.Where("action = ? AND brand_id = ? AND application_id = ?", "task-notification.delivery", anfToolkitBrand, anfHcoToolkitApp).Find(&events).Error; err != nil {
		t.Fatal(err)
	}
	matched := 0
	for _, event := range events {
		if event.Details["notification_id"] != result.ID {
			continue
		}
		matched++
		if event.Details["delivery_status"] != "UNKNOWN" || event.Details["execution_id"] != "review-ex" || event.Details["message_id"] != "" {
			t.Fatal("unknown delivery misreported")
		}
	}
	if matched != 1 {
		t.Fatal("delivery audit count", matched)
	}
}
