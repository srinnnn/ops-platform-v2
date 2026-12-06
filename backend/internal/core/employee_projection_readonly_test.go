package core

import (
	"testing"
)

// The app receives the connection pool, as in production. A fixture holding
// an ambient transaction would only exercise nested GORM savepoints.
func TestEmployeeProjectionHTTPReadOnlyPG(t *testing.T) {
	db := openLocalOutcomePostgres(t)
	tables, err := db.Migrator().GetTables()
	if err != nil || len(tables) != 0 {
		t.Fatal("requires empty disposable local PostgreSQL database")
	}
	models := []any{&Employee{}, &Brand{}, &Application{}, &BrandApplication{}, &BrandMembership{}, &ModuleMembership{}, &Grant{}, &Execution{}}
	if err := db.AutoMigrate(models...); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := db.Migrator().DropTable(models...); err != nil {
			t.Error(err)
		}
	})
	receiptReadInsert(t, db, &Employee{ID: "user", Status: "ACTIVE"}, &Brand{ID: "b", Name: "test", Status: "ACTIVE", Epoch: 1}, &Application{ID: "app", ModuleID: "P1", Active: true, Actions: []string{"view", "execute"}}, &BrandApplication{BrandID: "b", ApplicationID: "app", Active: true}, &BrandMembership{EmployeeID: "user", BrandID: "b", Confirmed: true, Active: true, Epoch: 1}, &ModuleMembership{EmployeeID: "user", BrandID: "b", ModuleID: "P1", Confirmed: true, Active: true, Epoch: 1}, &Grant{ID: "g", EmployeeID: "user", BrandID: "b", ModuleID: "P1", ApplicationID: "app", Status: "ACTIVE", Actions: []string{"view", "execute"}, StartsAt: syntheticGrantStart(), Epoch: 1}, &Execution{ID: "ex", EmployeeID: "user", BrandID: "b", SourceApplication: "ops-p1-data", State: "QUEUED", CreatedAt: now(), ExpiresAt: now(), Envelope: map[string]any{"application_id": "app", "task_id": "task"}})
	view := func(create, remove string) {
		t.Helper()
		if err := db.Exec(create).Error; err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			if err := db.Exec(remove).Error; err != nil {
				t.Error(err)
			}
		})
	}
	view(`CREATE VIEW public.ops_task_notification_directories AS SELECT 'user'::text employee_id,'b'::text brand_id,'P1'::text module_id,'app'::text application_id,'person'::text kind,current_setting('transaction_read_only')='on' AS complete,'[]'::jsonb recipients`, "DROP VIEW public.ops_task_notification_directories")
	view(`CREATE VIEW public.ops_employee_task_evidence AS SELECT 'user'::text employee_id,'b'::text brand_id,'P1'::text module_id,'app'::text application_id,'ex'::text execution_id,'task'::text task_id,'COMPLETED'::text business_state,'public-result'::text evidence_ref,NULL::text operation_id WHERE current_setting('transaction_read_only')='on'`, "DROP VIEW public.ops_employee_task_evidence")
	var setting string
	if err := db.Raw("SELECT current_setting('transaction_read_only')").Scan(&setting).Error; err != nil || setting != "off" {
		t.Fatalf("fixture default must be writable; got %q, %v", setting, err)
	}
	a := testApp(t)
	a.DB = db
	a.Config.EmployeeTaskEvidenceView = true
	a.Config.TaskNotificationDirectoryView = true
	directory := mgRequest(t, a, "GET", "/me/task-notification-recipients?brand_id=b&application_id=app&kind=person&q=te", "user", "", nil, 200)
	if directory["state"] != "AVAILABLE" {
		t.Fatalf("directory projection did not observe transaction_read_only=on: %v", directory)
	}
	task := mgRequest(t, a, "GET", "/me/platform-tasks/ex", "user", "", nil, 200)
	if task["source_state"] != "AVAILABLE" || task["business_state"] != "COMPLETED" {
		t.Fatalf("task projection did not observe transaction_read_only=on: %v", task)
	}
}
