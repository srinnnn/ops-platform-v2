package core

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/srinnnn/ops-core/internal/feishu"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"
)

type notificationTestSender struct {
	calls  int
	result feishu.Result
}

func (s *notificationTestSender) SendText(_ context.Context, id string, r feishu.Recipient, text string) feishu.Result {
	s.calls++
	return s.result
}

func notificationFixture(t *testing.T) *App {
	t.Helper()
	a := testApp(t)
	return seedNotificationFixture(t, a)
}

func seedNotificationFixture(t *testing.T, a *App) *App {
	a.Config.TaskNotifications = &TaskNotificationConfig{AppID: "fixture-app", SecretRef: "fixture-feishu"}
	if err := a.Vault.Put("fixture-feishu", "fixture-secret"); err != nil {
		t.Fatal(err)
	}
	if err := MigrateTaskNotifications(a.DB); err != nil {
		t.Fatal(err)
	}
	if err := MigrateTaskNotificationRequests(a.DB); err != nil {
		t.Fatal(err)
	}
	if err := MigrateTaskNotifications(a.DB); err != nil {
		t.Fatal(err)
	}
	for _, row := range []any{
		&Brand{ID: "nb", Name: "合成通知品牌", Status: "ACTIVE", Epoch: 1},
		&Application{ID: "na", Name: "合成通知应用", ModuleID: "P1", Active: true, Actions: []string{"view", "execute"}},
		&BrandApplication{BrandID: "nb", ApplicationID: "na", Active: true},
		&BrandMembership{EmployeeID: "user", BrandID: "nb", Active: true, Confirmed: true, Epoch: 1},
		&ModuleMembership{EmployeeID: "user", BrandID: "nb", ModuleID: "P1", Active: true, Confirmed: true, Epoch: 1},
		&Grant{ID: "ng", EmployeeID: "user", BrandID: "nb", ApplicationID: "na", ModuleID: "P1", Epoch: 1, Status: "ACTIVE", Actions: []string{"view", "execute"}, StartsAt: syntheticGrantStart()},
		&Execution{ID: "ne", EmployeeID: "user", BrandID: "nb", Envelope: map[string]any{"application_id": "na", "task_id": "模拟项目通知任务"}, State: "QUEUED", ExpiresAt: now().Add(time.Hour)},
		// Ordinary employees send only to their explicitly registered own account.
		&TaskNotificationRecipientBinding{ID: "a1111111-1111-4111-8111-111111111111", EmployeeID: "user", Kind: "person", ProviderApplicationID: "fixture-app", ProviderID: "ou_fixture", Name: "合成本人", Active: true},
	} {
		if err := a.DB.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	return a
}

func TestTaskNotificationsOperationReceipt(t *testing.T) {
	a := appWithReceipts(t, notificationFixture(t))
	const path = "/api/core/v1/me/executions/ne/notifications"
	raw, _ := json.Marshal(map[string]any{"recipient_id": "a1111111-1111-4111-8111-111111111111", "remind_at": now().Add(time.Minute)})
	response := receiptHTTP(a, "POST", path, "user", testReceiptID, testReceiptKey, string(raw))
	requireReceiptHTTP(t, response, 200, "")
	for _, kind := range []string{"service", "resource"} {
		actor := "notification-forged-" + kind
		a.Identity.(*SyntheticIdentity).Principals[actor] = Principal{Kind: kind, Subject: actor, EmployeeID: "user"}
		requireReceiptHTTP(t, receiptHTTP(a, "POST", path, actor, testReceiptID, testReceiptKey, string(raw)), 403, "PERMISSION_DENIED")
	}
	requireReceiptHTTP(t, receiptHTTP(a, "POST", path, "user", testReceiptID, testReceiptKey, string(raw)), 200, "")
	var receipt OperationReceipt
	if err := a.DB.Where("operation_id_hash = ?", textHash(testReceiptID)).First(&receipt).Error; err != nil {
		if err := a.DB.First(&receipt).Error; err != nil {
			t.Fatal(err)
		}
	}
	if receipt.State != "COMMITTED" {
		t.Fatalf("receipt %s", receipt.State)
	}
	raw, _ = json.Marshal(map[string]any{"recipient_id": "a1111111-1111-4111-8111-111111111111", "remind_at": now().Add(2 * time.Minute)})
	requireReceiptHTTP(t, receiptHTTP(a, "POST", path, "user", testReceiptID, testReceiptKey, string(raw)), 409, "")
	var count int64
	a.DB.Model(&TaskNotification{}).Count(&count)
	if count != 1 {
		t.Fatal(count)
	}
}

type concurrentNotificationSender struct {
	mu    sync.Mutex
	calls int
}

type blockingNotificationSender struct {
	entered chan struct{}
	release chan struct{}
}

func (s *blockingNotificationSender) SendText(_ context.Context, _ string, _ feishu.Recipient, _ string) feishu.Result {
	close(s.entered)
	<-s.release
	return feishu.Result{Status: feishu.Accepted, MessageID: "om_blocking_fixture"}
}

func (s *concurrentNotificationSender) SendText(_ context.Context, _ string, _ feishu.Recipient, _ string) feishu.Result {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.calls++
	return feishu.Result{Status: feishu.Accepted, MessageID: "om_synthetic_pg"}
}

func TestTaskNotificationsPostgresConcurrent(t *testing.T) {
	admin := openLocalOutcomePostgres(t)
	schema := "synthetic_notification_" + newID()
	if err := admin.Exec("CREATE SCHEMA " + schema).Error; err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { admin.Exec("DROP SCHEMA " + schema + " CASCADE") })
	db, err := gorm.Open(postgres.Open(fmt.Sprintf("postgres://outcome_fixture@127.0.0.1:%s/ops_core_test_outcomes?sslmode=disable&search_path=%s", os.Getenv("OPS_OUTCOME_FIXTURE_PORT"), schema)))
	if err != nil {
		t.Fatal(err)
	}
	pool, _ := db.DB()
	t.Cleanup(func() { pool.Close() })
	if err := Migrate(db); err != nil {
		t.Fatal(err)
	}
	a := testApp(t)
	a.DB = db
	a.Config.DatabaseDriver = "postgres"
	if err := db.Create(&[]Employee{{ID: "user", Status: "ACTIVE", Revision: 1}, {ID: "admin", Status: "ACTIVE", Superadmin: true, Revision: 1}}).Error; err != nil {
		t.Fatal(err)
	}
	seedNotificationFixture(t, a)
	notificationCreate(t, a)
	sender := &concurrentNotificationSender{}
	var group sync.WaitGroup
	for i := 0; i < 4; i++ {
		group.Add(1)
		go func() {
			defer group.Done()
			if err := a.RunTaskNotificationPass(context.Background(), sender); err != nil {
				t.Error(err)
			}
		}()
	}
	group.Wait()
	var row TaskNotification
	db.First(&row)
	if sender.calls != 1 || row.Status != "ACCEPTED" {
		t.Fatalf("calls=%d status=%s", sender.calls, row.Status)
	}
	roleID := "notification-executor"
	if err := db.Create(&Role{ID: roleID, Name: "合成执行角色", Revision: 1, Permissions: []Permission{{ModuleID: "P1", ApplicationID: "na", Action: "execute"}}}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&Grant{}).Where("id = ?", "ng").Select("Actions", "RoleID").Updates(&Grant{Actions: []string{"view"}, RoleID: &roleID}).Error; err != nil {
		t.Fatal(err)
	}
	// A management transaction that owns an authorization row must prevent the
	// worker from passing its final authorization check and reaching the provider.
	reset := func() {
		t.Helper()
		if err := db.Model(&TaskNotification{}).Where("id = ?", row.ID).Updates(map[string]any{"status": "PENDING", "retry_after": time.Time{}, "message_id": ""}).Error; err != nil {
			t.Fatal(err)
		}
	}
	reset()
	adminTx := db.Begin()
	defer adminTx.Rollback()
	if err := adminTx.Model(&Application{}).Where("id = ?", "na").Update("active", false).Error; err != nil {
		t.Fatal(err)
	}
	blocked := &notificationTestSender{result: feishu.Result{Status: feishu.Accepted}}
	if err := a.RunTaskNotificationPass(context.Background(), blocked); err != nil {
		t.Fatal(err)
	}
	var pending TaskNotification
	db.First(&pending, "id = ?", row.ID)
	if blocked.calls != 0 || pending.Status != "PENDING" || !pending.RetryAfter.After(now()) {
		t.Fatal("known lock conflict was not recovered without send")
	}
	if err := adminTx.Commit().Error; err != nil {
		t.Fatal(err)
	}
	db.Model(&TaskNotification{}).Where("id = ?", row.ID).Update("retry_after", time.Time{})
	if err := a.RunTaskNotificationPass(context.Background(), blocked); err != nil {
		t.Fatal(err)
	}
	db.First(&pending, "id = ?", row.ID)
	if blocked.calls != 0 || pending.Status != "SUPPRESSED" {
		t.Fatal("disabled application reached provider")
	}
	if err := db.Model(&Application{}).Where("id = ?", "na").Update("active", true).Error; err != nil {
		t.Fatal(err)
	}
	reset()
	// Once sending starts, management cannot commit any decision used by the
	// final authorization until the bounded send transaction finishes.
	blocking := &blockingNotificationSender{entered: make(chan struct{}), release: make(chan struct{})}
	done := make(chan error, 1)
	go func() { done <- a.RunTaskNotificationPass(context.Background(), blocking) }()
	select {
	case <-blocking.entered:
	case <-time.After(5 * time.Second):
		t.Fatal("provider not reached")
	}
	for _, target := range []struct {
		model any
		where string
		args  []any
		field string
		value any
	}{
		{&Brand{}, "id = ?", []any{"nb"}, "status", "DISABLED"},
		{&Application{}, "id = ?", []any{"na"}, "active", false},
		{&BrandApplication{}, "brand_id = ? AND application_id = ?", []any{"nb", "na"}, "active", false},
		{&Role{}, "id = ?", []any{roleID}, "permissions", "[]"},
	} {
		ctx, cancel := context.WithTimeout(context.Background(), 150*time.Millisecond)
		update := db.WithContext(ctx).Model(target.model).Where(target.where, target.args...).Update(target.field, target.value)
		if update.Error == nil || ctx.Err() != context.DeadlineExceeded {
			cancel()
			close(blocking.release)
			t.Fatalf("authorization write escaped send locks: %v", update.Error)
		}
		cancel()
	}
	close(blocking.release)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}

func notificationCreate(t *testing.T, a *App) TaskNotification {
	t.Helper()
	requestIDCall(t, a, "POST", "/me/executions/ne/notifications", "user", "", map[string]any{"recipient_id": "a1111111-1111-4111-8111-111111111111", "remind_at": now().Add(time.Minute)}, 200)
	var row TaskNotification
	if err := a.DB.First(&row).Error; err != nil {
		t.Fatal(err)
	}
	if err := a.DB.Model(&row).Update("remind_at", now().Add(-time.Second)).Error; err != nil {
		t.Fatal(err)
	}
	return row
}

func TestTaskNotificationsAutoPassAndNoRepeat(t *testing.T) {
	a := notificationFixture(t)
	notificationCreate(t, a)
	sender := &notificationTestSender{result: feishu.Result{Status: feishu.Accepted, MessageID: "om_fixture"}}
	for i := 0; i < 3; i++ {
		if err := a.RunTaskNotificationPass(context.Background(), sender); err != nil {
			t.Fatal(err)
		}
	}
	var row TaskNotification
	a.DB.First(&row)
	if sender.calls != 1 || row.Status != "ACCEPTED" || row.MessageID != "om_fixture" || row.Revision != 3 {
		t.Fatalf("wrong outcome calls=%d row=%+v", sender.calls, row)
	}
	requestIDCall(t, a, "GET", "/me/executions/ne/notifications", "user", "", nil, 200)
	requestIDCall(t, a, "GET", "/me/executions/ne/notifications", "admin", "", nil, 404)
}

func TestTaskNotificationsSuppressRevocationCancellationAndIdentity(t *testing.T) {
	for _, mode := range []string{"revoke", "inactive", "cancel", "binding", "wrong-provider", "terminal"} {
		t.Run(mode, func(t *testing.T) {
			a := notificationFixture(t)
			notificationCreate(t, a)
			switch mode {
			case "revoke":
				a.DB.Model(&Grant{}).Where("id = ?", "ng").Update("status", "REVOKED")
			case "inactive":
				a.DB.Model(&Employee{}).Where("id = ?", "user").Update("status", "INACTIVE")
			case "cancel":
				requestIDCall(t, a, "POST", "/me/executions/ne/notifications/cancellations", "user", "", map[string]any{}, 200)
			case "binding":
				a.DB.Model(&TaskNotificationRecipientBinding{}).Where("employee_id = ?", "user").Update("active", false)
			case "wrong-provider":
				a.DB.Model(&TaskNotificationRecipientBinding{}).Where("employee_id = ?", "user").Update("provider_application_id", "another-app")
			case "terminal":
				a.DB.Model(&Execution{}).Where("id = ?", "ne").Update("state", "EXECUTION_COMPLETED")
			}
			sender := &notificationTestSender{result: feishu.Result{Status: feishu.Accepted}}
			if err := a.RunTaskNotificationPass(context.Background(), sender); err != nil {
				t.Fatal(err)
			}
			if sender.calls != 0 {
				t.Fatal("suppressed notification sent")
			}
			var row TaskNotification
			a.DB.First(&row)
			if row.Status != "SUPPRESSED" && row.Status != "CANCELLED" {
				t.Fatal(row.Status)
			}
		})
	}
}

func TestTaskNotificationsUnknownAndNotSentRecovery(t *testing.T) {
	for _, status := range []feishu.Status{feishu.Unknown, feishu.NotSent, feishu.Rejected} {
		t.Run(string(status), func(t *testing.T) {
			a := notificationFixture(t)
			notificationCreate(t, a)
			sender := &notificationTestSender{result: feishu.Result{Status: status}}
			if err := a.RunTaskNotificationPass(context.Background(), sender); err != nil {
				t.Fatal(err)
			}
			if err := a.RunTaskNotificationPass(context.Background(), sender); err != nil {
				t.Fatal(err)
			}
			if sender.calls != 1 {
				t.Fatal("unexpected retry")
			}
			var row TaskNotification
			a.DB.First(&row)
			if status == feishu.NotSent {
				if row.Status != "PENDING" || !row.RetryAfter.After(now()) {
					t.Fatal(row)
				}
			} else if row.Status != string(status) {
				t.Fatal(row.Status)
			}
		})
	}
	a := notificationFixture(t)
	notificationCreate(t, a)
	a.DB.Model(&TaskNotification{}).Where("execution_id = ?", "ne").Updates(map[string]any{"status": "CLAIMED", "claim_until": now().Add(-time.Second)})
	sender := &notificationTestSender{result: feishu.Result{Status: feishu.Accepted}}
	if err := a.RunTaskNotificationPass(context.Background(), sender); err != nil {
		t.Fatal(err)
	}
	var row TaskNotification
	a.DB.First(&row)
	if row.Status != "UNKNOWN" || sender.calls != 0 {
		t.Fatal("expired claim replayed")
	}
}

func TestTaskNotificationsRejectUnboundAndConflictingInputs(t *testing.T) {
	a := notificationFixture(t)
	requestIDCall(t, a, "POST", "/me/executions/ne/notifications", "user", "", map[string]any{"recipient_id": "b1111111-1111-4111-8111-111111111111", "remind_at": now().Add(time.Minute)}, 404)
	notificationCreate(t, a)
	requestIDCall(t, a, "POST", "/me/executions/ne/notifications", "user", "", map[string]any{"recipient_id": "a1111111-1111-4111-8111-111111111111", "remind_at": now().Add(time.Hour)}, 409)
}

func seedTrustedNotificationWait(t *testing.T, a *App, revision int64) {
	t.Helper()
	until := now().Add(time.Hour)
	if err := a.DB.Create(&Resource{ID: "nr", EmployeeID: "user", State: "BUSY"}).Error; err != nil {
		t.Fatal(err)
	}
	if err := a.DB.Model(&Execution{}).Where("id = ?", "ne").Updates(map[string]any{"state": "WAITING_FOR_USER", "event_revision": revision, "resource_id": "nr", "lease_id": "nl", "fence": 7, "lease_expires_at": until}).Error; err != nil {
		t.Fatal(err)
	}
	event := ResourceEvent{ID: newID(), Sender: "synthetic-device", EventID: newID(), ExecutionID: "ne", Report: map[string]any{"status": "WAITING_FOR_USER", "event_revision": revision, "task_id": "模拟项目通知任务", "execution_id": "ne", "lease_id": "nl", "fencing_token": 7}}
	event.Receipt = map[string]any{"receipt_id": newID(), "event_id": event.EventID, "business_validation_required": false}
	if err := a.DB.Create(&event).Error; err != nil {
		t.Fatal(err)
	}
}

func TestTaskNotificationsWaitingEventAndCancellation(t *testing.T) {
	a := notificationFixture(t)
	notificationCreate(t, a)
	sender := &notificationTestSender{result: feishu.Result{Status: feishu.Accepted, MessageID: "om_fixture"}}
	if err := a.RunTaskNotificationPass(context.Background(), sender); err != nil {
		t.Fatal(err)
	}
	seedTrustedNotificationWait(t, a, 1)
	for i := 0; i < 3; i++ {
		if err := a.RunTaskNotificationPass(context.Background(), sender); err != nil {
			t.Fatal(err)
		}
	}
	var rows []TaskNotification
	a.DB.Order("trigger").Find(&rows)
	if sender.calls != 2 || len(rows) != 2 {
		t.Fatalf("calls=%d rows=%d", sender.calls, len(rows))
	}
	requestIDCall(t, a, "POST", "/me/executions/ne/notifications/cancellations", "user", "", map[string]any{}, 200)
	var pref TaskNotification
	a.DB.Where("trigger = ?", "REMINDER").First(&pref)
	if pref.Enabled || pref.Status != "ACCEPTED" {
		t.Fatalf("cancel lost history %+v", pref)
	}
	a.DB.Model(&Execution{}).Where("id = ?", "ne").Update("event_revision", 2)
	if err := a.RunTaskNotificationPass(context.Background(), sender); err != nil {
		t.Fatal(err)
	}
	if sender.calls != 2 {
		t.Fatal("cancelled preference generated a wait message")
	}
}

func TestTaskNotificationsRejectUnverifiedWaitingAndAuditFailure(t *testing.T) {
	t.Run("unverified wait", func(t *testing.T) {
		a := notificationFixture(t)
		notificationCreate(t, a)
		a.DB.Model(&TaskNotification{}).Where("trigger = ?", "REMINDER").Update("remind_at", now().Add(time.Hour))
		a.DB.Model(&Execution{}).Where("id = ?", "ne").Updates(map[string]any{"state": "WAITING_FOR_USER", "event_revision": 1})
		sender := &notificationTestSender{result: feishu.Result{Status: feishu.Accepted}}
		if err := a.RunTaskNotificationPass(context.Background(), sender); err != nil {
			t.Fatal(err)
		}
		var count int64
		a.DB.Model(&TaskNotification{}).Where("trigger = ?", "WAITING_FOR_USER").Count(&count)
		if sender.calls != 0 || count != 0 {
			t.Fatal("unverified state caused notification")
		}
	})
	t.Run("accepted then audit rollback", func(t *testing.T) {
		a := notificationFixture(t)
		notificationCreate(t, a)
		sender := &notificationTestSender{result: feishu.Result{Status: feishu.Accepted, MessageID: "om_accepted"}}
		a.DB.Callback().Create().Before("gorm:create").Register("notification_audit_failure", func(tx *gorm.DB) {
			if tx.Statement.Table == "audit_events" {
				tx.AddError(errors.New("synthetic audit failure"))
			}
		})
		if err := a.RunTaskNotificationPass(context.Background(), sender); err == nil {
			t.Fatal("audit failure missing")
		}
		a.DB.Callback().Create().Remove("notification_audit_failure")
		a.DB.Model(&TaskNotification{}).Where("execution_id = ?", "ne").Update("claim_until", now().Add(-time.Second))
		if err := a.RunTaskNotificationPass(context.Background(), sender); err != nil {
			t.Fatal(err)
		}
		var row TaskNotification
		a.DB.First(&row)
		if sender.calls != 1 || row.Status != "UNKNOWN" {
			t.Fatalf("accepted send replayed calls=%d status=%s", sender.calls, row.Status)
		}
	})
}
