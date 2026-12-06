package core

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"reflect"
	"strings"
	"sync"
	"testing"

	"gorm.io/driver/postgres"
	"gorm.io/gorm"
)

const displayNamePath = "/api/core/v1/me/executions/ne/display-name"

func displayNameFixture(t *testing.T, a *App) *App {
	t.Helper()
	if a == nil {
		a = notificationFixture(t)
	}
	if err := MigrateExecutionDisplayNames(a.DB); err != nil {
		t.Fatal(err)
	}
	if err := a.DB.Model(&Execution{}).Where("id = ?", "ne").Updates(map[string]any{"source_application": "ops-p1-data", "created_at": now(), "envelope": `{"application_id":"na","task_id":"task-ne"}`}).Error; err != nil {
		t.Fatal(err)
	}
	return a
}

func checkExecutionDisplayNameFlow(t *testing.T, a *App) {
	t.Helper()
	var original Execution
	a.DB.Take(&original, "id = ?", "ne")
	requestIDCall(t, a, "GET", "/me/executions/ne/display-name", "user", "", nil, 404)
	_, response := requestIDCall(t, a, "PUT", "/me/executions/ne/display-name", "user", "", map[string]any{"display_name": "  本月中文任务😀  "}, 200)
	if response["display_name"] != "本月中文任务😀" || response["revision"] != float64(1) || response["execution_id"] != "ne" {
		t.Fatal(response)
	}
	var first executionDisplayName
	a.DB.First(&first)
	requestIDCall(t, a, "PUT", "/me/executions/ne/display-name", "user", "", map[string]any{"display_name": "本月中文任务😀"}, 200)
	var same executionDisplayName
	a.DB.First(&same)
	if !reflect.DeepEqual(first, same) {
		t.Fatal("same name changed its version or timestamp")
	}
	_, page := requestIDCall(t, a, "GET", "/me/platform-tasks?view=tasks&q="+url.QueryEscape("中文任务😀"), "user", "", nil, 200)
	items := page["items"].([]any)
	if len(items) != 1 || items[0].(map[string]any)["display_name"] != first.DisplayName {
		t.Fatal("name was not searchable", page)
	}
	_, detail := requestIDCall(t, a, "GET", "/me/platform-tasks/ne", "user", "", nil, 200)
	if detail["display_name"] != first.DisplayName {
		t.Fatal("detail lost display name", detail)
	}
	_, changed := requestIDCall(t, a, "PUT", "/me/executions/ne/display-name", "user", "", map[string]any{"display_name": "更新后的名称"}, 200)
	if changed["revision"] != float64(2) {
		t.Fatal(changed)
	}
	_, get := requestIDCall(t, a, "GET", "/me/executions/ne/display-name", "user", "", nil, 200)
	if get["display_name"] != changed["display_name"] || get["revision"] != float64(2) {
		t.Fatal(get)
	}
	// Ninety Unicode characters may exceed the old notification byte limit.
	longName := strings.Repeat("名", 89) + "😀"
	requestIDCall(t, a, "PUT", "/me/executions/ne/display-name", "user", "", map[string]any{"display_name": longName}, 200)
	requestIDCall(t, a, "POST", "/me/executions/ne/notifications", "user", "", map[string]any{"recipient_id": immediateNotificationRecipient}, 200)
	var notification TaskNotification
	a.DB.First(&notification)
	if !strings.Contains(notification.Text, longName) {
		t.Fatal("notification did not preserve the full Unicode name")
	}
	var current Execution
	a.DB.Take(&current, "id = ?", "ne")
	if !reflect.DeepEqual(original, current) {
		t.Fatalf("display metadata changed coordination state: before=%+v after=%+v", original, current)
	}
	if err := Migrate(a.DB); err != nil {
		t.Fatal("base migration rejected 0024", err)
	}
	if err := MigrateExecutionDisplayNames(a.DB); err != nil {
		t.Fatal("repeat 0024 migration failed", err)
	}
}

func TestExecutionDisplayNamesFlow(t *testing.T) {
	checkExecutionDisplayNameFlow(t, displayNameFixture(t, nil))
}

func TestExecutionDisplayNamesValidationAndAccess(t *testing.T) {
	for _, value := range []any{"", "   ", strings.Repeat("名", 91), "控制\n字符", "\t任务", "任务\x00名", nil, 7} {
		a := displayNameFixture(t, nil)
		requestIDCall(t, a, "PUT", "/me/executions/ne/display-name", "user", "", map[string]any{"display_name": value}, 422)
	}
	a := displayNameFixture(t, nil)
	requestIDCall(t, a, "PUT", "/me/executions/ne/display-name", "user", "", map[string]any{"display_name": "名称", "employee_id": "admin"}, 422)
	requestIDCall(t, a, "PUT", "/me/executions/ne/display-name", "admin", "", map[string]any{"display_name": "不能改别人"}, 404)
	for _, kind := range []string{"service", "resource"} {
		a.Identity.(*SyntheticIdentity).Principals[kind] = Principal{Kind: kind, Subject: kind, EmployeeID: "user"}
		requestIDCall(t, a, "PUT", "/me/executions/ne/display-name", kind, "", map[string]any{"display_name": "非员工"}, 403)
	}
	requestIDCall(t, a, "PUT", "/me/executions/ne/display-name", "user", "", map[string]any{"display_name": "正式名称"}, 200)
	if err := a.DB.Model(&Grant{}).Where("id = ?", "ng").Update("actions", `["view"]`).Error; err != nil {
		t.Fatal(err)
	}
	requestIDCall(t, a, "GET", "/me/executions/ne/display-name", "user", "", nil, 403)
	requestIDCall(t, a, "PUT", "/me/executions/ne/display-name", "user", "", map[string]any{"display_name": "已撤权"}, 403)
}

func checkExecutionDisplayNameReceipt(t *testing.T, a *App) {
	t.Helper()
	a = appWithReceipts(t, a)
	raw := `{"display_name":"  回执中文任务  "}`
	first := receiptHTTP(a, "PUT", displayNamePath, "user", testReceiptID, testReceiptKey, raw)
	requireReceiptHTTP(t, first, 200, "回执中文任务")
	replay := receiptHTTP(a, "PUT", displayNamePath, "user", testReceiptID, testReceiptKey, `{"display_name":"回执中文任务"}`)
	requireReceiptHTTP(t, replay, 200, "COMMITTED")
	var receipt map[string]any
	json.Unmarshal(replay.Body.Bytes(), &receipt)
	ref := receipt["result_ref"].(map[string]any)
	if receipt["operation_type"] != "execution.display-name.update" || ref["type"] != "execution-display-name" || ref["id"] != "ne" || ref["revision"] != float64(1) || ref["employee_id"] != "user" {
		t.Fatal(receipt)
	}
	requireReceiptHTTP(t, receiptHTTP(a, "PUT", displayNamePath, "user", testReceiptID, testReceiptKey, `{"display_name":"更换请求"}`), 409, "OPERATION_ID_CONFLICT")
	for _, kind := range []string{"service", "resource"} {
		a.Identity.(*SyntheticIdentity).Principals[kind] = Principal{Kind: kind, Subject: kind, EmployeeID: "user"}
		requireReceiptHTTP(t, receiptHTTP(a, "PUT", displayNamePath, kind, testReceiptID, testReceiptKey, raw), 403, "PERMISSION_DENIED")
	}
	requireReceiptHTTP(t, receiptHTTP(a, "GET", displayNamePath, "user", "", "", ""), 200, "回执中文任务")
	requireReceiptHTTP(t, receiptHTTP(a, "PUT", "/api/core/v1/operations/"+testReceiptID+"/acknowledgement", "user", "", "", `{"mode":"OBJECT_VERIFIED"}`), 200, "ACKNOWLEDGED")
	// A notification after name ACK proves the shared employee gate is released.
	notification := `{"recipient_id":"` + immediateNotificationRecipient + `"}`
	requireReceiptHTTP(t, receiptHTTP(a, "POST", "/api/core/v1/me/executions/ne/notifications", "user", testReceiptID2, testReceiptKey2, notification), 200, "PENDING")
}

func TestExecutionDisplayNamesOperationReceipt(t *testing.T) {
	checkExecutionDisplayNameReceipt(t, displayNameFixture(t, nil))
}

func TestExecutionDisplayNamesReceiptRechecksRevocation(t *testing.T) {
	a := appWithReceipts(t, displayNameFixture(t, nil))
	raw := `{"display_name":"授权期间保存"}`
	requireReceiptHTTP(t, receiptHTTP(a, "PUT", displayNamePath, "user", testReceiptID, testReceiptKey, raw), 200, "授权期间保存")
	if err := a.DB.Model(&Grant{}).Where("id = ?", "ng").Update("status", "REVOKED").Error; err != nil {
		t.Fatal(err)
	}
	view := receiptHTTP(a, "GET", "/api/core/v1/operations/"+testReceiptID, "user", "", "", "")
	requireReceiptHTTP(t, view, 200, "COMMITTED")
	if strings.Contains(view.Body.String(), "result_ref") {
		t.Fatal("revoked access exposed object reference")
	}
	requireReceiptHTTP(t, receiptHTTP(a, "GET", displayNamePath, "user", "", "", ""), 403, "PERMISSION_DENIED")
	requireReceiptHTTP(t, receiptHTTP(a, "PUT", "/api/core/v1/operations/"+testReceiptID+"/acknowledgement", "user", "", "", `{"mode":"OBJECT_VERIFIED"}`), 409, "ACKNOWLEDGEMENT_MODE_NOT_ALLOWED")
	requireReceiptHTTP(t, receiptHTTP(a, "PUT", "/api/core/v1/operations/"+testReceiptID+"/acknowledgement", "user", "", "", `{"mode":"OUTCOME_ACKNOWLEDGED"}`), 200, "ACKNOWLEDGED")
}

func TestExecutionDisplayNamesAtomicAndMigration(t *testing.T) {
	a := displayNameFixture(t, nil)
	a.DB.Callback().Create().Before("gorm:create").Register("synthetic_name_audit_failure", func(tx *gorm.DB) {
		if tx.Statement.Table == "audit_events" {
			tx.AddError(errors.New("synthetic failure"))
		}
	})
	requestIDCall(t, a, "PUT", "/me/executions/ne/display-name", "user", "", map[string]any{"display_name": "事务回滚"}, 503)
	a.DB.Callback().Create().Remove("synthetic_name_audit_failure")
	var count int64
	a.DB.Model(&executionDisplayName{}).Count(&count)
	if count != 0 {
		t.Fatal("audit failure left a committed name")
	}
	if err := a.DB.Delete(&SchemaMigration{}, "version = ?", executionDisplayNameSchema).Error; err != nil {
		t.Fatal(err)
	}
	if err := MigrateExecutionDisplayNames(a.DB); err == nil {
		t.Fatal("partial migration was adopted")
	}
	if err := Migrate(a.DB); err == nil {
		t.Fatal("base migration accepted untracked display table")
	}
}

func TestExecutionDisplayNamesPostgres(t *testing.T) {
	for _, mode := range []string{"flow", "receipt", "concurrent"} {
		t.Run(mode, func(t *testing.T) {
			admin := openLocalOutcomePostgres(t)
			schema := "synthetic_name_" + newID()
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
			displayNameFixture(t, seedNotificationFixture(t, a))
			switch mode {
			case "flow":
				checkExecutionDisplayNameFlow(t, a)
			case "receipt":
				checkExecutionDisplayNameReceipt(t, a)
			case "concurrent":
				var group sync.WaitGroup
				for i := 0; i < 6; i++ {
					group.Add(1)
					go func() {
						defer group.Done()
						response := receiptHTTP(a, "PUT", displayNamePath, "user", "", newID(), `{"display_name":"并发同名"}`)
						if response.Code != 200 {
							t.Error(response.Code, response.Body.String())
						}
					}()
				}
				group.Wait()
				var metadata executionDisplayName
				db.First(&metadata)
				if metadata.Revision != 1 {
					t.Fatal("same-name concurrency incremented revision", metadata)
				}
			}
		})
	}
}
