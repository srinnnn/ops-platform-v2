package core

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"reflect"
	"testing"
	"time"

	"github.com/srinnnn/ops-core/internal/feishu"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"
)

const immediateNotificationRecipient = "a1111111-1111-4111-8111-111111111111"

func checkImmediateNotification(t *testing.T, a *App) {
	t.Helper()
	a = appWithReceipts(t, a)
	const path = "/api/core/v1/me/executions/ne/notifications"
	raw := `{"recipient_id":"` + immediateNotificationRecipient + `"}`
	before := now()
	first := receiptHTTP(a, "POST", path, "user", testReceiptID, testReceiptKey, raw)
	requireReceiptHTTP(t, first, 200, "")
	var created TaskNotification
	if err := json.Unmarshal(first.Body.Bytes(), &created); err != nil {
		t.Fatal(err)
	}
	if !created.Immediate || created.Status != "PENDING" || created.RemindAt.Before(before) || created.RemindAt.After(now()) {
		t.Fatalf("immediate request was not queued at server time: %+v", created)
	}
	replay := receiptHTTP(a, "POST", path, "user", testReceiptID, testReceiptKey, raw)
	requireReceiptHTTP(t, replay, 200, "")
	var replayed map[string]any
	if err := json.Unmarshal(replay.Body.Bytes(), &replayed); err != nil {
		t.Fatal(err)
	}
	ref, ok := replayed["result_ref"].(map[string]any)
	if !ok || replayed["state"] != "COMMITTED" || ref["type"] != "task-notification" || ref["id"] != created.ID || ref["execution_id"] != "ne" {
		t.Fatalf("same operation lost its committed result reference: %s", replay.Body.String())
	}
	requestIDCall(t, a, "GET", "/me/executions/ne/notifications", "user", "", nil, 200)
	requireReceiptHTTP(t, receiptHTTP(a, "PUT", "/api/core/v1/operations/"+testReceiptID+"/acknowledgement", "user", "", "", `{"mode":"OBJECT_VERIFIED"}`), 200, "ACKNOWLEDGED")
	duplicated := receiptHTTP(a, "POST", path, "user", testReceiptID2, testReceiptKey2, raw)
	requireReceiptHTTP(t, duplicated, 200, "")
	var duplicate map[string]any
	if err := json.Unmarshal(duplicated.Body.Bytes(), &duplicate); err != nil {
		t.Fatal(err)
	}
	duplicateTime, err := time.Parse(time.RFC3339Nano, duplicate["remind_at"].(string))
	if err != nil || duplicate["notification_id"] != created.ID || !duplicateTime.Equal(created.RemindAt) || duplicate["immediate"] != true {
		t.Fatal("different idempotency key changed queue time", duplicate)
	}
	_, got := requestIDCall(t, a, "GET", "/me/executions/ne/notifications", "user", "", nil, 200)
	if got["immediate"] != true || got["status"] != "PENDING" {
		t.Fatal("GET lost immediate mode", got)
	}
	requireReceiptHTTP(t, receiptHTTP(a, "PUT", "/api/core/v1/operations/"+testReceiptID2+"/acknowledgement", "user", "", "", `{"mode":"OBJECT_VERIFIED"}`), 200, "ACKNOWLEDGED")
	explicit, _ := json.Marshal(map[string]any{"recipient_id": immediateNotificationRecipient, "remind_at": created.RemindAt})
	requireReceiptHTTP(t, receiptHTTP(a, "POST", path, "user", "550e8400-e29b-41d4-a716-446655440003", "550e8400-e29b-41d4-a716-446655449003", string(explicit)), 409, "TASK_NOTIFICATION_CONFLICT")
	changed, _ := json.Marshal(map[string]any{"recipient_id": immediateNotificationRecipient, "remind_at": now().Add(time.Minute)})
	requireReceiptHTTP(t, receiptHTTP(a, "POST", path, "user", testReceiptID, testReceiptKey, string(changed)), 409, "")
	sender := &notificationTestSender{result: feishu.Result{Status: feishu.Accepted, MessageID: "om_synthetic_immediate"}}
	for i := 0; i < 3; i++ {
		if err := a.RunTaskNotificationPass(context.Background(), sender); err != nil {
			t.Fatal(err)
		}
	}
	if sender.calls != 1 {
		t.Fatal("immediate notification sent more than once", sender.calls)
	}
	_, got = requestIDCall(t, a, "GET", "/me/executions/ne/notifications", "user", "", nil, 200)
	if got["immediate"] != true || got["status"] != "ACCEPTED" || got["message_id"] != "om_synthetic_immediate" {
		t.Fatal("GET did not return actual sender status", got)
	}
	requireReceiptHTTP(t, receiptHTTP(a, "GET", "/api/core/v1/operations/"+testReceiptID, "user", "", "", ""), 200, "COMMITTED")
}

func TestTaskNotificationsImmediate(t *testing.T) {
	checkImmediateNotification(t, notificationFixture(t))
}

func TestTaskNotificationsExplicitAndImmediateValidation(t *testing.T) {
	for _, mode := range []string{"zero", "past", "expiry", "expired-execution", "terminal"} {
		t.Run(mode, func(t *testing.T) {
			a := notificationFixture(t)
			input := map[string]any{"recipient_id": immediateNotificationRecipient}
			switch mode {
			case "zero":
				input["remind_at"] = time.Time{}
			case "past":
				input["remind_at"] = now().Add(-time.Minute)
			case "expiry":
				var ex Execution
				a.DB.Take(&ex, "id = ?", "ne")
				input["remind_at"] = ex.ExpiresAt
			case "expired-execution":
				a.DB.Model(&Execution{}).Where("id = ?", "ne").Update("expires_at", now().Add(-time.Minute))
			case "terminal":
				a.DB.Model(&Execution{}).Where("id = ?", "ne").Update("state", "EXECUTION_COMPLETED")
			}
			requestIDCall(t, a, "POST", "/me/executions/ne/notifications", "user", "", input, 422)
			var count int64
			a.DB.Model(&TaskNotification{}).Count(&count)
			if count != 0 {
				t.Fatal("invalid request persisted notification")
			}
		})
	}
	a := notificationFixture(t)
	at := now().Add(time.Minute)
	_, response := requestIDCall(t, a, "POST", "/me/executions/ne/notifications", "user", "", map[string]any{"recipient_id": immediateNotificationRecipient, "remind_at": at}, 200)
	if response["immediate"] != false {
		t.Fatal("explicit request marked immediate")
	}
	// Offset representations identify the same explicit instant.
	requestIDCall(t, a, "POST", "/me/executions/ne/notifications", "user", "", map[string]any{"recipient_id": immediateNotificationRecipient, "remind_at": at.In(time.FixedZone("offset", 8*3600))}, 200)
	requestIDCall(t, a, "POST", "/me/executions/ne/notifications", "user", "", map[string]any{"recipient_id": immediateNotificationRecipient}, 409)
}

func checkNotificationRequestUpgrade(t *testing.T, a *App) {
	t.Helper()
	at := now().Add(time.Minute)
	requestIDCall(t, a, "POST", "/me/executions/ne/notifications", "user", "", map[string]any{"recipient_id": immediateNotificationRecipient, "remind_at": at}, 200)
	var before TaskNotification
	a.DB.First(&before)
	// Recreate a historical 0022-only fixture, never a real environment.
	if err := a.DB.Migrator().DropTable(&taskNotificationRequest{}); err != nil {
		t.Fatal(err)
	}
	if err := a.DB.Delete(&SchemaMigration{}, "version = ?", taskNotificationRequestSchema).Error; err != nil {
		t.Fatal(err)
	}
	if err := a.ValidateTaskNotificationRuntime(); err == nil {
		t.Fatal("old-only schema was accepted at startup")
	}
	requestIDCall(t, a, "POST", "/me/executions/ne/notifications", "user", "", map[string]any{"recipient_id": immediateNotificationRecipient}, 503)
	if err := Migrate(a.DB); err != nil {
		t.Fatal("base migration rejected an existing 0022 database", err)
	}
	for i := 0; i < 2; i++ {
		if err := MigrateTaskNotificationRequests(a.DB); err != nil {
			t.Fatal(err)
		}
	}
	if err := a.ValidateTaskNotificationRuntime(); err != nil {
		t.Fatal("upgraded runtime rejected", err)
	}
	var after TaskNotification
	a.DB.First(&after)
	if !reflect.DeepEqual(before, after) {
		t.Fatalf("0023 changed an existing notification: before=%+v after=%+v", before, after)
	}
	var count int64
	a.DB.Model(&taskNotificationRequest{}).Count(&count)
	if count != 1 {
		t.Fatal("upgrade lost or duplicated request snapshot", count)
	}
	requestIDCall(t, a, "POST", "/me/executions/ne/notifications", "user", "", map[string]any{"recipient_id": immediateNotificationRecipient, "remind_at": after.RemindAt}, 200)
	requestIDCall(t, a, "POST", "/me/executions/ne/notifications", "user", "", map[string]any{"recipient_id": immediateNotificationRecipient}, 409)
}

func TestTaskNotificationsRequestUpgrade(t *testing.T) {
	checkNotificationRequestUpgrade(t, notificationFixture(t))
}

func TestTaskNotificationsSnapshotFailureAtomic(t *testing.T) {
	a := notificationFixture(t)
	a.DB.Callback().Create().Before("gorm:create").Register("synthetic_snapshot_failure", func(tx *gorm.DB) {
		if tx.Statement.Table == "task_notification_requests" {
			tx.AddError(errors.New("synthetic snapshot failure"))
		}
	})
	t.Cleanup(func() { a.DB.Callback().Create().Remove("synthetic_snapshot_failure") })
	requestIDCall(t, a, "POST", "/me/executions/ne/notifications", "user", "", map[string]any{"recipient_id": immediateNotificationRecipient}, 503)
	var count int64
	a.DB.Model(&TaskNotification{}).Count(&count)
	if count != 0 {
		t.Fatal("snapshot failure left an unsnapshotted notification")
	}
}

func TestTaskNotificationsRequestMigrationRejectsPartialSchema(t *testing.T) {
	a := notificationFixture(t)
	if err := a.DB.Delete(&SchemaMigration{}, "version = ?", taskNotificationRequestSchema).Error; err != nil {
		t.Fatal(err)
	}
	if err := MigrateTaskNotificationRequests(a.DB); err == nil {
		t.Fatal("unknown existing request table was silently adopted")
	}
	if err := Migrate(a.DB); err == nil {
		t.Fatal("base migration accepted a request table without ledger")
	}
}

func TestTaskNotificationsImmediatePostgres(t *testing.T) {
	for _, mode := range []string{"immediate", "upgrade"} {
		t.Run(mode, func(t *testing.T) {
			admin := openLocalOutcomePostgres(t)
			schema := "synthetic_immediate_" + newID()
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
			a.DB, a.Config.DatabaseDriver = db, "postgres"
			if err := db.Create(&[]Employee{{ID: "user", Status: "ACTIVE", Revision: 1}, {ID: "admin", Status: "ACTIVE", Superadmin: true, Revision: 1}}).Error; err != nil {
				t.Fatal(err)
			}
			seedNotificationFixture(t, a)
			if mode == "upgrade" {
				checkNotificationRequestUpgrade(t, a)
			} else {
				checkImmediateNotification(t, a)
			}
		})
	}
}
