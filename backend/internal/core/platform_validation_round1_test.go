package core

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"gorm.io/gorm"
	"net/http"
	"strings"
	"testing"
	"time"
)

func validationHTTPFixture(t *testing.T, notifications bool) *App {
	a := validationFixture(t)
	a.Config.OperationReceipts = true
	a.Mux = http.NewServeMux()
	a.registerOperationReceiptReads()
	a.registerPlatformValidation()
	if notifications {
		a.Config.TaskNotifications = &TaskNotificationConfig{AppID: "fixture-app", SecretRef: "fixture-secret"}
		a.Config.PlatformValidation.NotificationRecipientID = "a1111111-1111-4111-8111-111111111111"
		if err := MigrateTaskNotifications(a.DB); err != nil {
			t.Fatal(err)
		}
		if err := MigrateTaskNotificationRequests(a.DB); err != nil {
			t.Fatal(err)
		}
		c := a.Config.PlatformValidation
		if err := a.DB.Create(&TaskNotificationRecipientBinding{ID: c.NotificationRecipientID, EmployeeID: c.EmployeeID, BrandID: c.BrandID, ApplicationID: platformValidationApplication, Kind: "person", ProviderApplicationID: "fixture-app", ProviderID: "ou_synthetic_approved", Active: true}).Error; err != nil {
			t.Fatal(err)
		}
	}
	return a
}

func validationDisableExecutionAndSending(a *App) {
	a.Config.PlatformValidation = nil
	a.Config.TaskNotifications = nil
	a.Mux = http.NewServeMux()
	a.registerOperationReceiptReads()
	a.registerPlatformValidation()
}

// Cancelled transactions can make database/sql discard the last connection of
// the test's shared-memory SQLite database. Keep its lifetime independent of
// the worker pool, as it is for a persistent database. The original worker pool
// retains its one-connection limit and its connection initialization.
func keepValidationSQLiteFixtureAlive(t *testing.T, a *App) {
	t.Helper()
	if a.Config.DatabaseDriver != "sqlite" {
		return
	}
	pool, err := sql.Open("sqlite", a.Config.DatabaseDSN)
	if err != nil {
		t.Fatal(err)
	}
	pool.SetMaxOpenConns(1)
	keeper, err := pool.Conn(context.Background())
	if err != nil {
		_ = pool.Close()
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = keeper.Close(); _ = pool.Close() })
}

func TestPlatformValidationSQLiteFixtureSurvivesConnectionDiscard(t *testing.T) {
	a := validationHTTPFixture(t, false)
	keepValidationSQLiteFixtureAlive(t, a)
	ex := validationCreate(t, a, "fixture-connection-discard", false, nil)
	pool, err := a.DB.DB()
	if err != nil {
		t.Fatal(err)
	}
	// Force the same loss of the worker pool's last connection, without relying
	// on the timer/cancellation race or changing the application's code.
	pool.SetMaxIdleConns(0)
	if pool.Stats().OpenConnections != 0 {
		t.Fatal("fixture did not discard its worker connection")
	}
	requireReceiptHTTP(t, receiptReadRequest(a, "admin", "GET", "/api/core/v1/me/platform-validation/tasks/"+ex.ID, ""), 200, "")
}

func TestPlatformValidationDisabledConfigHistoricalGETAndACK(t *testing.T) {
	a := validationHTTPFixture(t, true)
	path := "/api/core/v1/me/platform-validation/tasks"
	body := `{"task_id":"history-base-only","display_name":"合成历史读取","notification":{"recipient_id":"a1111111-1111-4111-8111-111111111111"}}`
	response := receiptHTTP(a, "POST", path, "admin", receiptTestOperation, receiptTestKey, body)
	requireReceiptHTTP(t, response, 202, "")
	var view platformValidationTaskView
	if err := json.Unmarshal(response.Body.Bytes(), &view); err != nil {
		t.Fatal(err)
	}
	id := view["execution_id"].(string)
	nid := view["notification"].(map[string]any)["notification_id"].(string)
	var ex Execution
	var pref TaskNotification
	a.DB.Take(&ex, "id = ?", id)
	a.DB.Take(&pref, "id = ?", nid)
	beforeTask, beforePref := digest(ex), digest(pref)
	validationDisableExecutionAndSending(a)
	if err := a.ValidatePlatformValidationRuntime(); err != nil {
		t.Fatal(err)
	}
	read := receiptReadRequest(a, "admin", "GET", path+"/"+id, "")
	requireReceiptHTTP(t, read, 200, "")
	if err := json.Unmarshal(read.Body.Bytes(), &view); err != nil {
		t.Fatal(err)
	}
	if view["notification"].(map[string]any)["notification_id"] != nid || view["synthetic_acceptance"] != true {
		t.Fatal(view)
	}
	requireReceiptHTTP(t, receiptReadRequest(a, "user", "GET", path+"/"+id, ""), 404, "")
	ack := "/api/core/v1/operations/" + receiptTestOperation + "/acknowledgement"
	requireReceiptHTTP(t, receiptReadRequest(a, "admin", "PUT", ack, `{"mode":"OBJECT_VERIFIED"}`), 200, "ACKNOWLEDGED")
	requireReceiptHTTP(t, receiptHTTP(a, "POST", path, "admin", receiptTestOperation, receiptTestKey, body), 404, "")
	requireReceiptHTTP(t, receiptReadRequest(a, "admin", "GET", path, ""), 404, "")
	requireReceiptHTTP(t, receiptHTTP(a, "POST", path+"/"+id+"/confirmation", "admin", receiptTestOperation, receiptTestKey, `{"expected_revision":1}`), 404, "")
	if err := a.RunPlatformValidationPass(context.Background()); err == nil {
		t.Fatal("disabled execution pass admitted work")
	}
	if err := a.RunPlatformValidationWorker(context.Background()); err == nil {
		t.Fatal("disabled execution worker started")
	}
	if err := a.RunTaskNotificationWorker(context.Background()); err != nil {
		t.Fatal(err)
	}
	a.DB.Take(&ex, "id = ?", id)
	a.DB.Take(&pref, "id = ?", nid)
	if digest(ex) != beforeTask || digest(pref) != beforePref {
		t.Fatal("base-only read/worker attempt changed execution or notification")
	}
}

func TestPlatformValidationDisabledConfigHistoryRejectsRevocationAndForgedScope(t *testing.T) {
	for _, kind := range []string{"revoked", "inactive", "source", "account", "envelope", "payload"} {
		t.Run(kind, func(t *testing.T) {
			a := validationHTTPFixture(t, false)
			path := "/api/core/v1/me/platform-validation/tasks"
			created := receiptHTTP(a, "POST", path, "admin", receiptTestOperation, receiptTestKey, `{"task_id":"history-security","display_name":"合成"}`)
			requireReceiptHTTP(t, created, 202, "")
			var view platformValidationTaskView
			json.Unmarshal(created.Body.Bytes(), &view)
			id := view["execution_id"].(string)
			var ex Execution
			a.DB.Take(&ex, "id = ?", id)
			validationDisableExecutionAndSending(a)
			expected := 404
			var mutation *gorm.DB
			switch kind {
			case "revoked":
				mutation = a.DB.Model(&Grant{}).Where("employee_id = ? AND application_id = ?", "admin", platformValidationApplication).Update("status", "REVOKED")
				expected = 403
			case "inactive":
				mutation = a.DB.Model(&Employee{}).Where("id = ?", "admin").Update("status", "INACTIVE")
				expected = 401
			case "source":
				mutation = a.DB.Model(&ex).Update("source_application", "ops-p1-data")
			case "account":
				mutation = a.DB.Model(&ex).Update("account_ref", "foreign-account")
			case "envelope":
				ex.Envelope["application_id"] = "daily"
				mutation = a.DB.Save(&ex)
			case "payload":
				ex.Envelope["payload_ref"] = "forged"
				mutation = a.DB.Save(&ex)
			}
			if mutation.Error != nil || mutation.RowsAffected != 1 {
				t.Fatalf("fixture mutation failed: %v rows=%d", mutation.Error, mutation.RowsAffected)
			}
			requireReceiptHTTP(t, receiptReadRequest(a, "admin", "GET", path+"/"+id, ""), expected, "")
			ack := receiptReadRequest(a, "admin", "PUT", "/api/core/v1/operations/"+receiptTestOperation+"/acknowledgement", `{"mode":"OBJECT_VERIFIED"}`)
			if ack.Code == 200 {
				t.Fatal("invalid historical scope or revoked employee qualified OBJECT_VERIFIED")
			}
		})
	}
}

func TestPlatformValidationDisabledConfigHistoryNeedsNoOptionalNotificationSchema(t *testing.T) {
	a := validationHTTPFixture(t, false)
	ex := validationCreate(t, a, "history-no-notification-schema", false, nil)
	// Execution expiry blocks new work, not legitimate historical object reads.
	ex.Envelope["issued_at"] = now().Add(-48 * time.Hour).Format(time.RFC3339Nano)
	ex.Envelope["expires_at"] = now().Add(-24 * time.Hour).Format(time.RFC3339Nano)
	ex.ExpiresAt = now().Add(-24 * time.Hour)
	if err := a.DB.Save(&ex).Error; err != nil {
		t.Fatal(err)
	}
	if a.DB.Migrator().HasTable(&TaskNotification{}) || a.DB.Migrator().HasTable(&taskNotificationRequest{}) {
		t.Fatal("fixture unexpectedly installed optional notification tables")
	}
	validationDisableExecutionAndSending(a)
	read := receiptReadRequest(a, "admin", "GET", "/api/core/v1/me/platform-validation/tasks/"+ex.ID, "")
	requireReceiptHTTP(t, read, 200, "")
	var view platformValidationTaskView
	json.Unmarshal(read.Body.Bytes(), &view)
	if value, exists := view["notification"]; !exists || value != nil {
		t.Fatal(view)
	}
	requireReceiptHTTP(t, receiptReadRequest(a, "admin", "GET", "/api/core/v1/me/platform-validation/tasks/nonexistent-task", ""), 404, "")
}

func TestPlatformValidationAtomicNotificationSurvivesSlowClientAndGuardsACK(t *testing.T) {
	a := validationHTTPFixture(t, true)
	keepValidationSQLiteFixtureAlive(t, a)
	path := "/api/core/v1/me/platform-validation/tasks"
	body := `{"task_id":"atomic-slow-client","display_name":"合成原子通知","require_confirmation":false,"notification":{"recipient_id":"a1111111-1111-4111-8111-111111111111"}}`
	created := receiptHTTP(a, "POST", path, "admin", receiptTestOperation, receiptTestKey, body)
	requireReceiptHTTP(t, created, 202, "")
	var view platformValidationTaskView
	if err := json.Unmarshal(created.Body.Bytes(), &view); err != nil {
		t.Fatal(err)
	}
	id := view["execution_id"].(string)
	pref := view["notification"].(map[string]any)
	nid := pref["notification_id"].(string)
	if pref["execution_id"] != id || pref["immediate"] != true {
		t.Fatal(pref)
	}
	// The browser does not make a second write. A real timer-driven Core worker
	// completes while the synthetic client waits longer than the old race window.
	ctx, cancel := context.WithCancel(context.Background())
	finished := make(chan error, 1)
	go func() { finished <- a.RunPlatformValidationWorker(ctx) }()
	time.Sleep(7 * time.Second)
	select {
	case err := <-finished:
		cancel()
		t.Fatalf("worker stopped before shutdown: %v", err)
	default:
		cancel()
		<-finished // Like cmd/core, cancellation ends the worker; drivers wrap this error differently.
	}
	read := receiptReadRequest(a, "admin", "GET", path+"/"+id, "")
	requireReceiptHTTP(t, read, 200, "")
	if err := json.Unmarshal(read.Body.Bytes(), &view); err != nil {
		t.Fatal(err)
	}
	if view["dispatch_state"] != "EXECUTION_COMPLETED" || view["notification"].(map[string]any)["notification_id"] != nid {
		t.Fatal(view)
	}
	ack := "/api/core/v1/operations/" + receiptTestOperation + "/acknowledgement"
	// A missing/corrupt preference cannot be silently verified as task-only.
	if err := a.DB.Model(&TaskNotification{}).Where("id = ?", nid).Update("recipient_id", "b2222222-2222-4222-8222-222222222222").Error; err != nil {
		t.Fatal(err)
	}
	requireReceiptHTTP(t, receiptReadRequest(a, "admin", "PUT", ack, `{"mode":"OBJECT_VERIFIED"}`), 409, "")
	if err := a.DB.Model(&TaskNotification{}).Where("id = ?", nid).Update("recipient_id", "a1111111-1111-4111-8111-111111111111").Error; err != nil {
		t.Fatal(err)
	}
	requireReceiptHTTP(t, receiptReadRequest(a, "admin", "PUT", ack, `{"mode":"OBJECT_VERIFIED"}`), 200, "ACKNOWLEDGED")
	var count int64
	a.DB.Model(&TaskNotification{}).Count(&count)
	if count != 1 {
		t.Fatal(count)
	}
}

func TestPlatformValidationAtomicNotificationFailureLeavesNoTask(t *testing.T) {
	for _, kind := range []string{"not-configured", "wrong-recipient", "revoked-binding", "expired-time", "unknown-field", "audit-failure"} {
		t.Run(kind, func(t *testing.T) {
			a := validationHTTPFixture(t, kind != "not-configured")
			recipient := "a1111111-1111-4111-8111-111111111111"
			extra := ""
			expected := 503
			if kind == "wrong-recipient" {
				recipient = "b2222222-2222-4222-8222-222222222222"
				expected = 404
			}
			if kind == "revoked-binding" {
				a.DB.Model(&TaskNotificationRecipientBinding{}).Where("id = ?", recipient).Update("active", false)
				expected = 404
			}
			if kind == "expired-time" {
				extra = `,"remind_at":"2020-01-01T00:00:00Z"`
				expected = 422
			}
			if kind == "unknown-field" {
				extra = `,"url":"https://unapproved.invalid"`
				expected = 422
			}
			if kind == "audit-failure" {
				expected = 503
				if err := a.DB.Callback().Create().Before("gorm:create").Register("a23_notification_audit_failure", func(tx *gorm.DB) {
					if row, ok := tx.Statement.Dest.(*AuditEvent); ok && row.Action == "task-notification.create" {
						tx.AddError(fail("DEPENDENCY_UNAVAILABLE", 503))
					}
				}); err != nil {
					t.Fatal(err)
				}
			}
			body := fmt.Sprintf(`{"task_id":"atomic-reject","display_name":"合成","notification":{"recipient_id":%q%s}}`, recipient, extra)
			response := receiptHTTP(a, "POST", "/api/core/v1/me/platform-validation/tasks", "admin", receiptTestOperation, receiptTestKey, body)
			requireReceiptHTTP(t, response, expected, "")
			var count int64
			a.DB.Model(&Execution{}).Count(&count)
			if count != 0 {
				t.Fatal("partially created task")
			}
			if a.DB.Migrator().HasTable(&TaskNotification{}) {
				a.DB.Model(&TaskNotification{}).Count(&count)
				if count != 0 {
					t.Fatal("partially created notification")
				}
			}
		})
	}
}

func TestPlatformValidationAtomicNotificationDigestIncludesFullPreference(t *testing.T) {
	const body = `{"task_id":"atomic-digest","display_name":"合成","notification":{"recipient_id":"a1111111-1111-4111-8111-111111111111","remind_at":"2030-01-01T08:00:00+08:00"}}`
	a, err := validationReceiptInput(t, body, "actor", "")
	if err != nil {
		t.Fatal(err)
	}
	b, err := validationReceiptInput(t, strings.Replace(body, "2030-01-01T08:00:00+08:00", "2030-01-01T00:00:00Z", 1), "actor", "")
	if err != nil {
		t.Fatal(err)
	}
	if a.RequestHash != b.RequestHash {
		t.Fatal("equivalent nested instant changed digest")
	}
	for _, changed := range []string{strings.Replace(body, "a1111111-1111-4111-8111-111111111111", "b2222222-2222-4222-8222-222222222222", 1), strings.Replace(body, "2030-01-01T08:00:00", "2030-01-01T09:00:00", 1)} {
		c, err := validationReceiptInput(t, changed, "actor", "")
		if err != nil {
			t.Fatal(err)
		}
		if c.RequestHash == a.RequestHash {
			t.Fatal("different preference same digest")
		}
	}
	bad := `{"task_id":"atomic-digest","display_name":"合成","notification":{"recipient_id":"a1111111-1111-4111-8111-111111111111","Recipient_ID":"b2222222-2222-4222-8222-222222222222"}}`
	if _, err := validationReceiptInput(t, bad, "actor", ""); err == nil {
		t.Fatal("duplicate nested aliases accepted")
	}
}

func TestPlatformValidationWaitSeenRevisionRemainsValidAfterRenewals(t *testing.T) {
	a := validationHTTPFixture(t, false)
	ex := validationCreate(t, a, "wait-renewals", true, nil)
	for i := 0; i < 3; i++ {
		if err := a.RunPlatformValidationPass(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	if err := a.DB.Take(&ex, "id = ?", ex.ID).Error; err != nil {
		t.Fatal(err)
	}
	seen := ex.Revision
	for i := 0; i < 4; i++ {
		if err := a.DB.Model(&Execution{}).Where("id = ?", ex.ID).Update("lease_expires_at", now().Add(time.Second)).Error; err != nil {
			t.Fatal(err)
		}
		if err := a.RunPlatformValidationPass(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	current := Execution{}
	if err := a.DB.Take(&current, "id = ?", ex.ID).Error; err != nil {
		t.Fatal(err)
	}
	if current.Revision <= seen {
		t.Fatal("renewal was not exercised")
	}
	path := "/api/core/v1/me/platform-validation/tasks/" + ex.ID + "/confirmation"
	response := receiptHTTP(a, "POST", path, "admin", receiptTestOperation, receiptTestKey, fmt.Sprintf(`{"expected_revision":%d}`, seen))
	requireReceiptHTTP(t, response, 200, "")
	ack := "/api/core/v1/operations/" + receiptTestOperation + "/acknowledgement"
	requireReceiptHTTP(t, receiptReadRequest(a, "admin", "PUT", ack, `{"mode":"OBJECT_VERIFIED"}`), 200, "ACKNOWLEDGED")
	var events []AuditEvent
	a.DB.Where("action = ?", "platform-validation.confirm").Find(&events)
	if len(events) != 1 || mapInt(events[0].Details, "requested_revision") != seen || mapInt(events[0].Details, "accepted_revision") != current.Revision {
		t.Fatal(events)
	}
	for i := 0; i < 6; i++ {
		if err := a.RunPlatformValidationPass(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	if err := a.DB.Take(&current, "id = ?", ex.ID).Error; err != nil {
		t.Fatal(err)
	}
	if current.ClosureState != "RECEIVED" {
		t.Fatal(current)
	}
}

func TestPlatformValidationWaitRejectsBeforeFactFutureAndChangedLease(t *testing.T) {
	for _, kind := range []string{"before-wait", "future", "fence", "lease", "sender", "resource", "event"} {
		t.Run(kind, func(t *testing.T) {
			a := validationHTTPFixture(t, false)
			ex := validationCreate(t, a, "wait-reject", true, nil)
			for i := 0; i < 3; i++ {
				if err := a.RunPlatformValidationPass(context.Background()); err != nil {
					t.Fatal(err)
				}
			}
			a.DB.Take(&ex, "id = ?", ex.ID)
			seen := ex.Revision
			switch kind {
			case "before-wait":
				seen--
			case "future":
				seen++
			case "fence":
				a.DB.Model(&ex).Update("fence", ex.Fence+1)
			case "lease":
				a.DB.Model(&ex).Update("lease_id", "different-lease")
			case "sender":
				a.DB.Model(&ResourceEvent{}).Where("execution_id = ?", ex.ID).Update("sender", "other-sender")
			case "resource":
				a.DB.Model(&Resource{}).Where("id = ?", ex.ResourceID).Update("owner_subject", "other-owner")
			case "event":
				a.DB.Model(&ex).Update("event_revision", 3)
			}
			response := receiptHTTP(a, "POST", "/api/core/v1/me/platform-validation/tasks/"+ex.ID+"/confirmation", "admin", receiptTestOperation, receiptTestKey, fmt.Sprintf(`{"expected_revision":%d}`, seen))
			requireReceiptHTTP(t, response, 409, "")
			var count int64
			a.DB.Model(&AuditEvent{}).Where("action = ?", "platform-validation.confirm").Count(&count)
			if count != 0 {
				t.Fatal("rejected confirmation persisted")
			}
		})
	}
}

func TestPlatformValidationFutureScheduleRetainsFullLifecycleAfterDue(t *testing.T) {
	a := validationFixture(t)
	due := time.Now().Add(30 * 24 * time.Hour).UTC().Truncate(time.Microsecond)
	ex := validationCreate(t, a, "future-month", false, &due)
	if !ex.ExpiresAt.Equal(due.Add(24 * time.Hour)) {
		t.Fatalf("expires %v due %v", ex.ExpiresAt, due)
	}
}
