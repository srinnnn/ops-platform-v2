package core

import (
	"context"
	"encoding/json"
	"github.com/srinnnn/ops-core/internal/feishu"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"
	"net/http"
	"os"
	"strings"
	"sync"
	"testing"
	"time"
)

func validationFixture(t *testing.T) *App {
	t.Helper()
	a := testApp(t)
	if os.Getenv("OPS_A23_PG_TEST") == "1" {
		admin, err := gorm.Open(postgres.Open("postgres://validation_fixture@127.0.0.1:19691/ops_validation_test?sslmode=disable"))
		if err != nil {
			t.Fatal(err)
		}
		schema := "a23_component_" + newID()
		if err = admin.Exec("CREATE SCHEMA " + schema).Error; err != nil {
			t.Fatal(err)
		}
		pool, _ := admin.DB()
		t.Cleanup(func() { admin.Exec("DROP SCHEMA " + schema + " CASCADE"); pool.Close() })
		db, err := gorm.Open(postgres.Open("postgres://validation_fixture@127.0.0.1:19691/ops_validation_test?sslmode=disable&search_path=" + schema))
		if err != nil {
			t.Fatal(err)
		}
		childPool, _ := db.DB()
		t.Cleanup(func() { childPool.Close() })
		if err = Migrate(db); err != nil {
			t.Fatal(err)
		}
		if err = db.Create(&[]Employee{{ID: "admin", Status: "ACTIVE", Superadmin: true, Revision: 1}, {ID: "user", Status: "ACTIVE", Revision: 1}}).Error; err != nil {
			t.Fatal(err)
		}
		a.DB = db
		a.Config.DatabaseDriver = "postgres"
	}
	brand := mgSeed(t, a)
	a.Config.PlatformValidation = &PlatformValidationConfig{BrandID: brand, EmployeeID: "admin"}
	if err := a.DB.Create(&Application{ID: platformValidationApplication, ModuleID: "P1", Name: "合成验收", Actions: []string{"view", "execute"}, Active: true, Revision: 1}).Error; err != nil {
		t.Fatal(err)
	}
	if err := a.DB.Create(&BrandApplication{BrandID: brand, ApplicationID: platformValidationApplication, Active: true, Revision: 1}).Error; err != nil {
		t.Fatal(err)
	}
	for _, row := range []any{
		&BrandMembership{EmployeeID: "admin", BrandID: brand, Active: true, Confirmed: true, Epoch: 1, Revision: 1},
		&ModuleMembership{EmployeeID: "admin", BrandID: brand, ModuleID: "P1", Active: true, Confirmed: true, Epoch: 1, Revision: 1},
		&Grant{ID: newID(), EmployeeID: "admin", BrandID: brand, ModuleID: "P1", ApplicationID: platformValidationApplication, Epoch: 1, Status: "ACTIVE", Actions: []string{"view", "execute"}, StartsAt: syntheticGrantStart(), Revision: 1},
	} {
		if err := a.DB.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	if err := a.DB.AutoMigrate(&reviewSchedule{}); err != nil {
		t.Fatal(err)
	}
	if err := MigrateExecutionDisplayNames(a.DB); err != nil {
		t.Fatal(err)
	}
	return a
}
func validationCreate(t *testing.T, a *App, id string, confirm bool, due *time.Time) Execution {
	t.Helper()
	raw, _ := json.Marshal(platformValidationCreate{TaskID: id, DisplayName: "合成任务", RunAt: due, RequireConfirmation: confirm})
	r, _ := http.NewRequest("POST", "https://internal.invalid", strings.NewReader(string(raw)))
	r.Header.Set("Idempotency-Key", newID())
	var out any
	err := coreTransaction(a.DB, func(tx *gorm.DB) error {
		var e error
		out, e = a.createPlatformValidationTask(tx, r, Principal{Kind: "employee", Subject: "admin", EmployeeID: "admin"})
		return e
	})
	if err != nil {
		t.Fatal(err)
	}
	rid := out.(Result).Body.(platformValidationTaskView)["execution_id"].(string)
	var ex Execution
	if err = a.DB.Take(&ex, "id = ?", rid).Error; err != nil {
		t.Fatal(err)
	}
	return ex
}
func TestPlatformValidationDeterministicLifecycleLeavesLegacyUntouched(t *testing.T) {
	a := validationFixture(t)
	old := Execution{ID: "historical-queued", SourceApplication: "ops-p1-data", EmployeeID: "admin", BrandID: a.Config.PlatformValidation.BrandID, AccountRef: "historical-account", Kind: "SERVER_WORKER", Envelope: armBody(a.Config.PlatformValidation.BrandID, "old"), State: "QUEUED", Revision: 1, ExpiresAt: now().Add(time.Hour), CreatedAt: now().Add(-time.Hour)}
	if err := a.DB.Create(&old).Error; err != nil {
		t.Fatal(err)
	}
	ex := validationCreate(t, a, "isolated-immediate", false, nil)
	for i := 0; i < 9; i++ {
		if err := a.RunPlatformValidationPass(context.Background()); err != nil {
			t.Fatalf("pass%d: %v", i, err)
		}
	}
	var got Execution
	if err := a.DB.Take(&got, "id = ?", ex.ID).Error; err != nil {
		t.Fatal(err)
	}
	if got.State != "EXECUTION_COMPLETED" || got.ClosureState != "RECEIVED" {
		t.Fatalf("incomplete: %+v", got)
	}
	var history Execution
	a.DB.Take(&history, "id = ?", old.ID)
	if digest(old) != digest(history) {
		t.Fatal("historical row changed")
	}
	var events int64
	a.DB.Model(&ResourceEvent{}).Where("execution_id = ?", ex.ID).Count(&events)
	if events != 4 {
		t.Fatalf("events %d", events)
	}
}
func TestPlatformValidationScheduleConfirmationAndRestart(t *testing.T) {
	a := validationFixture(t)
	due := now().Add(time.Minute)
	ex := validationCreate(t, a, "isolated-scheduled", true, &due)
	if err := a.RunPlatformValidationPass(context.Background()); err != nil {
		t.Fatal(err)
	}
	var got Execution
	a.DB.Take(&got, "id = ?", ex.ID)
	if got.State != "SCHEDULED" {
		t.Fatal(got.State)
	}
	a.DB.Model(&reviewSchedule{}).Where("execution_id = ?", ex.ID).Update("due_at", now().Add(-time.Second))
	for i := 0; i < 3; i++ {
		if err := a.RunPlatformValidationPass(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	a.DB.Take(&got, "id = ?", ex.ID)
	if got.State != "WAITING_FOR_USER" {
		t.Fatal(got.State)
	}
	// A new app instance has no in-memory assignment state; the persisted lease,
	// fence and event history are the only source used for continuation.
	restarted := &App{Config: a.Config, DB: a.DB}
	if err := restarted.RunPlatformValidationPass(context.Background()); err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(platformValidationConfirm{ExpectedRevision: got.Revision + 1})
	r := validationRequest("execution_id", ex.ID, json.RawMessage(raw))
	r.Header.Set("Idempotency-Key", newID())
	a.DB.Take(&got, "id = ?", ex.ID)
	raw, _ = json.Marshal(platformValidationConfirm{ExpectedRevision: got.Revision})
	r.Body = http.NoBody
	r = validationRequest("execution_id", ex.ID, json.RawMessage(raw))
	r.Header.Set("Idempotency-Key", newID())
	if err := coreTransaction(a.DB, func(tx *gorm.DB) error {
		_, e := a.confirmPlatformValidationTask(tx, r, Principal{Kind: "employee", Subject: "admin", EmployeeID: "admin"})
		return e
	}); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 6; i++ {
		if err := restarted.RunPlatformValidationPass(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	a.DB.Take(&got, "id = ?", ex.ID)
	if got.State != "EXECUTION_COMPLETED" || got.ClosureState != "RECEIVED" {
		t.Fatalf("state %s closure %s", got.State, got.ClosureState)
	}
}
func TestPlatformValidationPostgresConcurrentSingleClaim(t *testing.T) {
	if os.Getenv("OPS_A23_PG_TEST") != "1" {
		t.Skip("dedicated local PostgreSQL fixture not requested")
	}
	a := validationFixture(t)
	ex := validationCreate(t, a, "concurrent-task", false, nil)
	var group sync.WaitGroup
	for i := 0; i < 4; i++ {
		group.Add(1)
		go func() {
			defer group.Done()
			if err := a.RunPlatformValidationPass(context.Background()); err != nil {
				t.Error(err)
			}
		}()
	}
	group.Wait()
	var got Execution
	if err := a.DB.Take(&got, "id = ?", ex.ID).Error; err != nil {
		t.Fatal(err)
	}
	if got.Fence != 1 || got.ResourceID != a.platformValidationScope().ResourceID {
		t.Fatalf("bad assignment %+v", got)
	}
	var accounts int64
	a.DB.Model(&AccountLock{}).Where("execution_id = ?", ex.ID).Count(&accounts)
	if accounts != 1 {
		t.Fatal(accounts)
	}
}

func TestPlatformValidationScopeAndConfigFailClosed(t *testing.T) {
	a := validationFixture(t)
	if _, err := a.platformValidationOwner(a.DB, Principal{Kind: "employee", Subject: "user", EmployeeID: "user"}); err == nil {
		t.Fatal("wrong employee admitted")
	}
	c := Config{Mode: "production", PublicOrigin: "https://rscsiyu-sit.baozun.com", HA: &HAConfig{DeploymentEnvironment: "sit"}, OperationReceipts: true, PlatformValidation: &PlatformValidationConfig{BrandID: "isolated", EmployeeID: "owner"}}
	if err := c.validatePlatformValidation(); err != nil {
		t.Fatal(err)
	}
	for _, mode := range []string{"test", "local"} {
		bad := c
		bad.Mode = mode
		if bad.validatePlatformValidation() == nil {
			t.Fatal("non-SIT mode accepted")
		}
	}
	bad := c
	bad.PublicOrigin = "https://prod.example.com"
	if bad.validatePlatformValidation() == nil {
		t.Fatal("wrong origin")
	}
	a.Config.PlatformValidation = nil
	if a.RunPlatformValidationPass(context.Background()) == nil {
		t.Fatal("disabled worker started")
	}
}

func TestPlatformValidationUnknownDoesNotStartAnotherExecution(t *testing.T) {
	a := validationFixture(t)
	validationCreate(t, a, "isolated-unknown", false, nil)
	validationCreate(t, a, "isolated-other", false, nil)
	if err := a.RunPlatformValidationPass(context.Background()); err != nil {
		t.Fatal(err)
	}
	// Equal creation times are ordered by generated ID, so expire the execution
	// actually claimed by the worker rather than assuming the first fixture won.
	var active Execution
	scope := a.platformValidationScope()
	if err := scope.executions(a.DB).Where("state = ? AND resource_id = ? AND closure_state = ?", "CLAIMED", scope.ResourceID, "").Take(&active).Error; err != nil {
		t.Fatal(err)
	}
	if err := a.DB.Model(&Execution{}).Where("id = ?", active.ID).Update("lease_expires_at", now().Add(-time.Second)).Error; err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 3; i++ {
		if err := a.RunPlatformValidationPass(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	var rows []Execution
	if err := a.platformValidationScope().executions(a.DB).Find(&rows).Error; err != nil {
		t.Fatal(err)
	}
	states := map[string]int{}
	for _, ex := range rows {
		states[ex.State]++
	}
	if states["OUTCOME_UNKNOWN"] != 1 || states["QUEUED"] != 1 {
		t.Fatal(states)
	}
}

func TestPlatformValidationConfigurationCoexistsWithBusinessNotifications(t *testing.T) {
	for _, revoked := range []bool{false, true} {
		t.Run(map[bool]string{false: "authorized", true: "revoked"}[revoked], func(t *testing.T) {
			a := notificationFixture(t)
			// Retain an unrelated acceptance configuration whose application/brand
			// is not enabled. It must neither grant access nor close business work.
			a.Config.PlatformValidation = &PlatformValidationConfig{BrandID: "disabled-validation", EmployeeID: "admin", NotificationRecipientID: "b2222222-2222-4222-8222-222222222222"}
			configuration := digest(a.Config.PlatformValidation)
			pref := notificationCreate(t, a)
			seedTrustedNotificationWait(t, a, 1)
			stale := TaskNotification{ID: "business-expired-claim", ExecutionID: "ne", EmployeeID: "user", Trigger: "WAITING_FOR_USER", EventRevision: 9, Status: "CLAIMED", ClaimUntil: now().Add(-time.Minute), Revision: 1}
			if err := a.DB.Create(&stale).Error; err != nil {
				t.Fatal(err)
			}
			if revoked {
				if err := a.DB.Model(&Grant{}).Where("id = ?", "ng").Update("status", "REVOKED").Error; err != nil {
					t.Fatal(err)
				}
			}
			sender := &notificationTestSender{result: feishu.Result{Status: feishu.Accepted, MessageID: "om_synthetic_business"}}
			for i := 0; i < 2; i++ {
				if err := a.RunTaskNotificationPass(context.Background(), sender); err != nil {
					t.Fatal(err)
				}
			}
			var reminder, wait, expired TaskNotification
			if err := a.DB.Take(&reminder, "id = ?", pref.ID).Error; err != nil {
				t.Fatal(err)
			}
			if err := a.DB.Take(&wait, "execution_id = ? AND trigger = ? AND event_revision = ?", "ne", "WAITING_FOR_USER", 1).Error; err != nil {
				t.Fatal(err)
			}
			if err := a.DB.Take(&expired, "id = ?", stale.ID).Error; err != nil {
				t.Fatal(err)
			}
			status, calls := "ACCEPTED", 2
			if revoked {
				status, calls = "SUPPRESSED", 0
			}
			if reminder.Status != status || wait.Status != status || expired.Status != "UNKNOWN" || sender.calls != calls || configuration != digest(a.Config.PlatformValidation) {
				t.Fatalf("reminder=%s wait=%s expired=%s calls=%d", reminder.Status, wait.Status, expired.Status, sender.calls)
			}
			if _, err := a.platformValidationOwner(a.DB, Principal{Kind: "employee", EmployeeID: "admin"}); err == nil {
				t.Fatal("disabled acceptance application became authorized")
			}
		})
	}
}

func TestPlatformValidationCreateRejectsOtherConfiguredRecipient(t *testing.T) {
	a := validationHTTPFixture(t, true)
	c := a.Config.PlatformValidation
	other := TaskNotificationRecipientBinding{ID: "b2222222-2222-4222-8222-222222222222", EmployeeID: c.EmployeeID, BrandID: c.BrandID, ApplicationID: platformValidationApplication, Kind: "person", ProviderApplicationID: "fixture-app", ProviderID: "ou_other_synthetic", Active: true}
	if err := a.DB.Create(&other).Error; err != nil {
		t.Fatal(err)
	}
	body := `{"task_id":"reject-other-recipient","display_name":"合成验收","require_confirmation":false,"notification":{"recipient_id":"` + other.ID + `"}}`
	response := receiptHTTP(a, "POST", "/api/core/v1/me/platform-validation/tasks", "admin", receiptTestOperation, receiptTestKey, body)
	requireReceiptHTTP(t, response, 403, "PERMISSION_DENIED")
	var count int64
	if err := a.DB.Model(&Execution{}).Where("source_application = ?", platformValidationSource).Count(&count).Error; err != nil || count != 0 {
		t.Fatalf("rejected task persisted: count=%d err=%v", count, err)
	}
}

func TestPlatformValidationAndBusinessNotificationsBothApproved(t *testing.T) {
	a := validationFixture(t)
	seedNotificationFixture(t, a)
	c := a.Config.PlatformValidation
	c.NotificationRecipientID = "b2222222-2222-4222-8222-222222222222"
	business := notificationCreate(t, a)
	ex := validationCreate(t, a, "coexisting-approved", false, nil)
	binding := TaskNotificationRecipientBinding{ID: c.NotificationRecipientID, EmployeeID: c.EmployeeID, BrandID: c.BrandID, ApplicationID: platformValidationApplication, Kind: "person", ProviderApplicationID: "fixture-app", ProviderID: "ou_synthetic_acceptance", Active: true}
	if err := a.DB.Create(&binding).Error; err != nil {
		t.Fatal(err)
	}
	acceptance := TaskNotification{ID: newID(), ExecutionID: ex.ID, EmployeeID: ex.EmployeeID, Trigger: "REMINDER", Enabled: true, RecipientID: binding.ID, ProviderID: binding.ProviderID, ProviderApplicationID: binding.ProviderApplicationID, Kind: binding.Kind, Text: "合成验收提醒", Status: "PENDING", RemindAt: now().Add(-time.Minute), Revision: 1}
	if err := a.DB.Create(&acceptance).Error; err != nil {
		t.Fatal(err)
	}
	sender := &notificationTestSender{result: feishu.Result{Status: feishu.Accepted, MessageID: "om_synthetic_coexist"}}
	for i := 0; i < 2; i++ {
		if err := a.RunTaskNotificationPass(context.Background(), sender); err != nil {
			t.Fatal(err)
		}
	}
	for _, id := range []string{business.ID, acceptance.ID} {
		var row TaskNotification
		if err := a.DB.Take(&row, "id = ?", id).Error; err != nil || row.Status != "ACCEPTED" {
			t.Fatalf("status=%s err=%v", row.Status, err)
		}
	}
	if sender.calls != 2 {
		t.Fatalf("calls=%d", sender.calls)
	}
}

func TestPlatformValidationClaimScopeRejectsSameAccountDifferentApplication(t *testing.T) {
	a := validationFixture(t)
	ex := validationCreate(t, a, "isolated-app", false, nil)
	var original Execution
	a.DB.Take(&original, "id = ?", ex.ID)
	foreign := original
	foreign.ID = newID()
	foreign.Envelope = copyMap(original.Envelope)
	foreign.Envelope["application_id"] = "daily"
	foreign.CreatedAt = now().Add(-time.Hour)
	if err := a.DB.Create(&foreign).Error; err != nil {
		t.Fatal(err)
	}
	if err := a.RunPlatformValidationPass(context.Background()); err != nil {
		t.Fatal(err)
	}
	var got Execution
	a.DB.Take(&got, "id = ?", foreign.ID)
	if got.State != "QUEUED" || got.ResourceID != "" {
		t.Fatal("scope claimed other application")
	}
	got = Execution{}
	if err := a.DB.Take(&got, "id = ?", original.ID).Error; err != nil {
		t.Fatal(err)
	}
	if got.State != "CLAIMED" {
		t.Fatal("own application not claimed")
	}
}

func TestPlatformValidationOwnNotificationEligibleAndOtherRecipientRejected(t *testing.T) {
	a := validationFixture(t)
	ex := validationCreate(t, a, "notification-own", false, nil)
	a.Config.TaskNotifications = &TaskNotificationConfig{AppID: "fixture-app", SecretRef: "fixture-secret-ref"}
	c := a.Config.PlatformValidation
	c.NotificationRecipientID = "a1111111-1111-4111-8111-111111111111"
	if err := a.DB.AutoMigrate(&TaskNotification{}, &TaskNotificationRecipientBinding{}); err != nil {
		t.Fatal(err)
	}
	binding := TaskNotificationRecipientBinding{ID: c.NotificationRecipientID, EmployeeID: c.EmployeeID, BrandID: c.BrandID, ApplicationID: platformValidationApplication, Kind: "person", ProviderApplicationID: "fixture-app", ProviderID: "ou_synthetic_fixture", Active: true}
	if err := a.DB.Create(&binding).Error; err != nil {
		t.Fatal(err)
	}
	row := TaskNotification{ID: "owned-notification", ExecutionID: ex.ID, EmployeeID: c.EmployeeID, Trigger: "REMINDER", Enabled: true, Revision: 1, RecipientID: binding.ID, ProviderID: binding.ProviderID, ProviderApplicationID: "fixture-app", Kind: "person", Text: "isolated synthetic notification", Status: "PENDING", RemindAt: now().Add(-time.Second)}
	if err := a.DB.Create(&row).Error; err != nil {
		t.Fatal(err)
	}
	sender := &notificationTestSender{result: feishu.Result{Status: feishu.Accepted, MessageID: "om_synthetic_isolated"}}
	if err := a.RunTaskNotificationPass(context.Background(), sender); err != nil {
		t.Fatal(err)
	}
	var stored TaskNotification
	if err := a.DB.Take(&stored, "id = ?", row.ID).Error; err != nil {
		t.Fatal(err)
	}
	if sender.calls != 1 || stored.Status != "ACCEPTED" {
		t.Fatalf("sends%d status%s", sender.calls, stored.Status)
	}
	if err := a.RunTaskNotificationPass(context.Background(), sender); err != nil {
		t.Fatal(err)
	}
	if sender.calls != 1 {
		t.Fatal("duplicate send")
	}
	binding.ID = "b2222222-2222-4222-8222-222222222222"
	if err := a.DB.Create(&binding).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := a.notificationBinding(a.DB, ex, binding.ID); err == nil {
		t.Fatal("other recipient accepted")
	}
}

func TestPlatformValidationWorkbenchEntryIsNarrowAndRequiresEmployeeGrants(t *testing.T) {
	a := validationFixture(t)
	scope := a.platformValidationScope()
	r, _ := http.NewRequest("GET", "https://internal.invalid?brand_id="+scope.BrandID+"&application_id="+scope.ApplicationID, nil)
	p := Principal{Kind: "employee", Subject: "admin", EmployeeID: "admin"}
	v, err := a.readWorkbenchTaskEntry(a.DB, r, p)
	if err != nil {
		t.Fatal(err)
	}
	if v.(workbenchTaskEntry).Entry != "PLATFORM_VALIDATION" {
		t.Fatal(v)
	}
	a.Config.PlatformValidation = nil
	v, err = a.readWorkbenchTaskEntry(a.DB, r, p)
	if err != nil {
		t.Fatal(err)
	}
	if v.(workbenchTaskEntry).Entry != "" {
		t.Fatal("entry enabled by default")
	}
	a.Config.PlatformValidation = &PlatformValidationConfig{BrandID: scope.BrandID, EmployeeID: scope.EmployeeID}
	a.DB.Model(&Grant{}).Where("employee_id = ? AND application_id = ?", scope.EmployeeID, scope.ApplicationID).Update("status", "REVOKED")
	if _, err = a.readWorkbenchTaskEntry(a.DB, r, p); err == nil {
		t.Fatal("superadmin bypassed employee grant")
	}
}

func TestPlatformValidationRevocationDoesNotBlockBaseRuntimeReadiness(t *testing.T) {
	a := validationFixture(t)
	a.Config.Mode = "production"
	a.Config.PublicOrigin = "https://rscsiyu-sit.baozun.com"
	a.Config.OperationReceipts = true
	a.Config.HA = &HAConfig{DeploymentEnvironment: "sit"}
	if err := a.ValidatePlatformValidationRuntime(); err != nil {
		t.Fatal(err)
	}
	if err := a.DB.Model(&Grant{}).Where("employee_id = ? AND application_id = ?", "admin", platformValidationApplication).Update("status", "REVOKED").Error; err != nil {
		t.Fatal(err)
	}
	// This is the same module readiness gate invoked by cmd/core before serving;
	// it checks configuration/schema only. Revocation must stop the module pass,
	// not fail the entire base platform's startup gate.
	if err := a.ValidatePlatformValidationRuntime(); err != nil {
		t.Fatalf("module revocation blocked base startup: %v", err)
	}
	if err := a.RunPlatformValidationPass(context.Background()); err == nil {
		t.Fatal("revoked module authorization still dispatches")
	}
	var resources int64
	a.DB.Model(&Resource{}).Count(&resources)
	if resources != 0 {
		t.Fatal("revoked module created worker")
	}
}
