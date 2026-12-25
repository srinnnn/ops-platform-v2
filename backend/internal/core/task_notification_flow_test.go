package core

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/srinnnn/ops-core/internal/feishu"
)

type capturedCard struct{ to, title, body, link string }
type cardCapture struct {
	notificationTestSender
	cards []capturedCard
}

func (c *cardCapture) SendCard(_ context.Context, _ string, to feishu.Recipient, title, body, link string) feishu.Result {
	c.cards = append(c.cards, capturedCard{to.ID, title, body, link})
	return feishu.Result{Status: feishu.Accepted, MessageID: "om_card"}
}

func TestTaskNotificationSearchReuseAndOwnerOnly(t *testing.T) {
	a := reviewNotifyFixture(t, "11111111111111111111111111111111")
	if err := MigrateFeishuEmployeeIdentities(a.DB); err != nil {
		t.Fatal(err)
	}
	trustedNumber(t, a, "target", "00_17")
	q := "?brand_id=" + "11111111111111111111111111111111" + "&application_id=" + "p4-paired-review"
	_, res := requestIDCall(t, a, "GET", "/me/task-notification-employees"+q+"&q=00_17", "user", "", nil, 200)
	if len(res["items"].([]any)) != 1 || res["items"].([]any)[0].(map[string]any)["employee_number"] != "00_17" {
		t.Fatal(res)
	}
	requestIDCall(t, a, "POST", reviewNotifyPath, "user", "", taskNotificationInput{RecipientID: peerBinding, IncludeResult: true}, 200)
	last := func(n int) {
		_, res := requestIDCall(t, a, "GET", "/me/task-notification-last"+q, "user", "", nil, 200)
		if len(res["items"].([]any)) != n {
			t.Fatal(res)
		}
	}
	last(1)
	sender := &cardCapture{}
	pass := func() {
		if err := a.RunTaskNotificationPass(context.Background(), sender); err != nil {
			t.Fatal(err)
		}
	}
	pass()
	if len(sender.cards) != 1 || sender.cards[0].link != "" || sender.cards[0].to != "ou_synthetic_target" {
		t.Fatal(sender.cards)
	}
	until := now().Add(time.Hour)
	if err := a.DB.Create(&Resource{ID: "nr", EmployeeID: "user", State: "BUSY"}).Error; err != nil {
		t.Fatal(err)
	}
	if err := a.DB.Model(&Execution{}).Where("id = ?", "review-ex").Updates(map[string]any{"state": "AUTH_EXPIRED", "event_revision": 1, "resource_id": "nr", "lease_id": "nl", "fence": 7, "lease_expires_at": until}).Error; err != nil {
		t.Fatal(err)
	}
	event := ResourceEvent{ID: newID(), Sender: "synthetic", EventID: newID(), ExecutionID: "review-ex", Report: map[string]any{"status": "AUTH_EXPIRED", "event_revision": 1, "task_id": "review-task", "execution_id": "review-ex", "lease_id": "nl", "fencing_token": 7}}
	event.Receipt = map[string]any{"receipt_id": newID(), "event_id": event.EventID, "business_validation_required": false}
	if err := a.DB.Create(&event).Error; err != nil {
		t.Fatal(err)
	}
	a.Config.PublicOrigin = "https://" + shanghaiPortalHost + "@evil.invalid"
	pass()
	pass()
	if len(sender.cards) != 2 || sender.cards[1].to != "ou_fixture" || !strings.Contains(sender.cards[1].title, "本人") || sender.cards[1].link != "" {
		t.Fatal(sender.cards)
	}
	if err := a.DB.Model(&Grant{}).Where("id = ?", "target-access").Update("status", "REVOKED").Error; err != nil {
		t.Fatal(err)
	}
	last(0)
}

func TestTaskNotificationHistorySafeRetry(t *testing.T) {
	for _, status := range []feishu.Status{feishu.Rejected, feishu.Unknown} {
		a := notificationFixture(t)
		n := notificationCreate(t, a)
		sender := &notificationTestSender{result: feishu.Result{Status: status}}
		pass := func() {
			if err := a.RunTaskNotificationPass(context.Background(), sender); err != nil {
				t.Fatal(err)
			}
		}
		pass()
		const path = "/me/executions/ne/notifications"
		_, body := requestIDCall(t, a, "GET", path+"/history", "user", "", nil, 200)
		if len(body["items"].([]any)) != 1 || strings.Contains(string(mustJSON(body)), "ou_fixture") {
			t.Fatal(body)
		}
		b := retryNotificationInput{n.ID, 3}
		if status == feishu.Unknown {
			requestIDCall(t, a, "POST", path+"/retry", "user", "", b, 409)
			pass()
			if sender.calls != 1 {
				t.Fatal(sender.calls)
			}
			continue
		}
		a = appWithReceipts(t, a)
		raw, _ := json.Marshal(b)
		for i := 0; i < 2; i++ {
			requireReceiptHTTP(t, receiptHTTP(a, "POST", "/api/core/v1"+path+"/retry", "user", testReceiptID, testReceiptKey, string(raw)), 200, "")
		}
		sender.result = feishu.Result{Status: feishu.Accepted, MessageID: "om_fixture"}
		pass()
		pass()
		if sender.calls != 2 {
			t.Fatal(sender.calls)
		}
	}
}

func TestTaskNotificationRegisteredBrands(t *testing.T) {
	for _, tool := range []string{"export", "coupon", "workbook"} {
		t.Run(tool, func(t *testing.T) {
			f := newP4RegisteredFixture(t, tool)
			a := seedNotificationFixture(t, f.a)
			const task = "synthetic-notification"
			f.send(t, "POST", f.workspacePath(), "", f.workspace, f.source(task), 201)
			f.prepareOriginal(t, task)
			eid := f.send(t, "POST", "/automation/my-review-executions", f.login, "", f.envelope(task), 202)["execution_id"].(string)
			var ex Execution
			if err := a.DB.Take(&ex, "id = ?", eid).Error; err != nil {
				t.Fatal(err)
			}
			p := Principal{Kind: "employee", EmployeeID: "user", Subject: "user"}
			b, err := a.notificationBinding(a.DB, ex, immediateNotificationRecipient)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := a.persistTaskNotification(a.DB, p, ex, b, taskNotificationInput{RecipientID: b.ID, IncludeResult: true}); err != nil {
				t.Fatal(err)
			}
			c := &cardCapture{}
			pass := func() {
				if err := a.RunTaskNotificationPass(context.Background(), c); err != nil {
					t.Fatal(err)
				}
			}
			pass()
			if len(c.cards) != 1 || !strings.Contains(strings.ToLower(c.cards[0].title), tool) {
				t.Fatal(c.cards)
			}
			if basePlatformDelivery {
				if err := a.DB.Model(&ex).Update("state", "FAILED").Error; err != nil {
					t.Fatal(err)
				}
				pass()
				if len(c.cards) != 2 || !strings.Contains(c.cards[1].title, "失败") {
					t.Fatal(c.cards)
				}
			}
		})
	}
}

func TestTaskNotificationHistoryRequiresCurrentViewAndBinding(t *testing.T) {
	for _, which := range []string{"view", "binding"} {
		a := reviewNotifyFixture(t, "11111111111111111111111111111111")
		requestIDCall(t, a, "POST", reviewNotifyPath, "user", "", taskNotificationInput{RecipientID: immediateNotificationRecipient, IncludeResult: true}, 200)
		requestIDCall(t, a, "GET", reviewNotifyPath+"/history", "user", "", nil, 200)
		if which == "view" {
			if err := a.DB.Model(&Grant{}).Where("employee_id = ? AND brand_id = ? AND id <> ?", "user", "11111111111111111111111111111111", "owner-exec").Update("status", "REVOKED").Error; err != nil {
				t.Fatal(err)
			}
		} else {
			if err := a.DB.Model(&serviceTaskBinding{}).Where("execution_id = ?", "review-ex").Update("revoked", true).Error; err != nil {
				t.Fatal(err)
			}
		}
		requestIDCall(t, a, "GET", reviewNotifyPath+"/history", "user", "", nil, 403)
		sender := &cardCapture{}
		if err := a.RunTaskNotificationPass(context.Background(), sender); err != nil || len(sender.cards) != 0 {
			t.Fatal(which, err, sender.cards)
		}
	}
}

func TestTaskNotificationReconcileExactClaim(t *testing.T) {
	a := notificationFixture(t)
	row := notificationCreate(t, a)
	if err := a.DB.Model(&row).Updates(map[string]any{"status": "UNKNOWN", "revision": 3}).Error; err != nil {
		t.Fatal(err)
	}
	d := map[string]any{"execution_id": row.ExecutionID, "notification_id": row.ID, "message_id": "om_synthetic", "claim_revision": 2}
	receipt := AuditEvent{ID: newID(), Source: "ops-core", EventID: row.ID, ActorID: row.EmployeeID, Category: "MANAGEMENT", Action: "task-notification.ack", Status: "success", Details: d, ContentHash: digest(d), OccurredAt: now(), ReceivedAt: now()}
	if err := a.DB.Create(&receipt).Error; err != nil {
		t.Fatal(err)
	}
	sender := &cardCapture{}
	for i := 0; i < 2; i++ {
		if err := a.RunTaskNotificationPass(context.Background(), sender); err != nil {
			t.Fatal(err)
		}
	}
	var got TaskNotification
	if err := a.DB.Take(&got, "id = ?", row.ID).Error; err != nil || got.Status != "ACCEPTED" || got.MessageID != "om_synthetic" || got.Revision != 4 || len(sender.cards) != 0 {
		t.Fatal(err, got.Status, got.Revision)
	}
}
