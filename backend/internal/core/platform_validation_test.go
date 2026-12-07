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
	first := validationCreate(t, a, "isolated-unknown", false, nil)
	validationCreate(t, a, "isolated-other", false, nil)
	if err := a.RunPlatformValidationPass(context.Background()); err != nil {
		t.Fatal(err)
	}
	if err := a.DB.Model(&Execution{}).Where("id = ?", first.ID).Update("lease_expires_at", now().Add(-time.Second)).Error; err != nil {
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

func TestPlatformValidationNotificationScansDoNotTouchOutsideScope(t *testing.T) {
	a := notificationFixture(t)
	a.Config.PlatformValidation = &PlatformValidationConfig{BrandID: "nb", EmployeeID: "user", NotificationRecipientID: "a1111111-1111-4111-8111-111111111111"}
	rows := []TaskNotification{
		{ID: "outside-pending", ExecutionID: "ne", EmployeeID: "user", Trigger: "REMINDER", Enabled: true, Status: "PENDING", RemindAt: now().Add(-time.Minute), Revision: 1},
		{ID: "outside-claimed", ExecutionID: "ne", EmployeeID: "user", Trigger: "WAITING_FOR_USER", EventRevision: 4, Status: "CLAIMED", ClaimUntil: now().Add(-time.Minute), Revision: 1},
	}
	if err := a.DB.Create(&rows).Error; err != nil {
		t.Fatal(err)
	}
	if err := a.DB.Model(&Execution{}).Where("id = ?", "ne").Update("state", "WAITING_FOR_USER").Error; err != nil {
		t.Fatal(err)
	}
	sender := &notificationTestSender{}
	if err := a.RunTaskNotificationPass(context.Background(), sender); err != nil {
		t.Fatal(err)
	}
	var after []TaskNotification
	if err := a.DB.Order("id").Find(&after).Error; err != nil {
		t.Fatal(err)
	}
	// Store and compare in deterministic order rather than accepting a zero send
	// count alone: expiry/suppression/WAIT enqueue are writes too.
	if len(after) != 2 || sender.calls != 0 {
		t.Fatalf("rows%d sends%d", len(after), sender.calls)
	}
	for _, row := range after {
		for _, old := range rows {
			if row.ID == old.ID && digest(row) != digest(old) {
				t.Fatalf("outside row changed: %s", row.ID)
			}
		}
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
