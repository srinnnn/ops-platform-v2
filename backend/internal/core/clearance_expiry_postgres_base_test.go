//go:build baseplatform

package core

import (
	"context"
	"fmt"
	"os"
	"testing"
	"time"

	"gorm.io/driver/postgres"
	"gorm.io/gorm"
)

// Only the task's dedicated loopback PostgreSQL fixture is allowed here.
func TestClearanceExpiryPostgresLockAndRenewal(t *testing.T) {
	if os.Getenv("OPS_CLEARANCE_QUEUE_POSTGRES_FIXTURE") != "1" {
		t.Skip("isolated PostgreSQL fixture not enabled")
	}
	base := "postgres://p3_fixture@127.0.0.1:29657/ops_core_test_clearance_queue?sslmode=disable"
	admin, err := gorm.Open(postgres.Open(base), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	adminPool, err := admin.DB()
	if err != nil {
		t.Fatal(err)
	}
	defer adminPool.Close()
	requireClearancePostgresFixture(t, admin)
	schema := "p3_expiry_" + newID()[:12]
	if err := admin.Exec("CREATE SCHEMA " + schema).Error; err != nil {
		t.Fatal(err)
	}
	db, err := gorm.Open(postgres.Open(base+"&search_path="+schema), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	pool, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	if err := Migrate(db); err != nil {
		t.Fatal(err)
	}
	if err := MigrateTaskBindings(db); err != nil {
		t.Fatal(err)
	}
	if err := MigrateTaskWorkspaces(db); err != nil {
		t.Fatal(err)
	}
	c, _, _ := clearanceScopeFixture(t)
	a := c.a
	a.DB = db
	a.Config.DatabaseDriver = "postgres"
	for i, row := range []struct{ id, brand, shop string }{{"a-locked", anfToolkitBrand, "ANF0S01"}, {"b-valid", hcoToolkitBrand, "HCO0S01"}} {
		task := fmt.Sprintf("pg-task-%d", i)
		device := fmt.Sprintf("pg-device-%d", i)
		resourceID := "clearance-" + digest([]string{row.id, device})
		account := digest([]string{row.brand, row.shop})
		ws := workspaceScope{service: a.Config.SharedWorkload.ServiceID, module: "P3", app: clearanceWorkspaceApplication, brand: row.brand}
		payload := map[string]any{"employee_id": "user", "brand_id": row.brand, "execution_scope": map[string]any{"shop_id": row.shop, "resource_id": device}}
		workspace := serviceTaskWorkspace{TaskKey: ws.key("task", task), OwnerKey: ws.key("request", "user", task), EmployeeScope: ws.key("employee", "user"), TaskID: task, EmployeeID: "user", Payload: workspaceJSON(mustJSON(payload)), Summary: workspaceJSON("{}")}
		expires := now().Add(-time.Minute)
		envelope := map[string]any{"task_id": task, "application_id": clearanceWorkspaceApplication, "brand_id": row.brand, "source_application": "ops-p3-config", "target_account_ref": account, "payload_ref": task, "task_type": "clearance"}
		execution := Execution{ID: row.id, ResourceID: resourceID, SourceApplication: "ops-p3-config", EmployeeID: "user", BrandID: row.brand, Kind: "EMPLOYEE_AGENT", AccountRef: account, State: "RUNNING", Revision: 1, LeaseID: "lease", Fence: 1, LeaseExpiresAt: &expires, Envelope: envelope}
		resource := Resource{ID: resourceID, Kind: "EMPLOYEE_AGENT", EmployeeID: "user", State: "BUSY", Revision: 1}
		for _, v := range []any{&workspace, &resource, &execution, &AccountLock{AccountRef: account, ExecutionID: row.id, Fence: 1}} {
			if err := db.Create(v).Error; err != nil {
				t.Fatal(err)
			}
		}
	}
	var first Execution
	if err := db.Take(&first, "id = ?", "a-locked").Error; err != nil {
		t.Fatal(err)
	}
	locked := db.Begin()
	defer locked.Rollback()
	var res Resource
	if err := lock(locked).Take(&res, "id = ?", first.ResourceID).Error; err != nil {
		t.Fatal(err)
	}
	cursor, failures, err := a.ReconcileClearanceLeasesPage(context.Background(), ClearanceLeaseCursor{})
	if err != nil || cursor.After != "b-valid" || len(failures) != 1 || failures[0].ExecutionRef != textHash("a-locked")[:32] {
		t.Fatalf("scan %+v %+v %v", cursor, failures, err)
	}
	var second Execution
	if err := db.Take(&second, "id = ?", "b-valid").Error; err != nil || second.State != "OUTCOME_UNKNOWN" {
		t.Fatalf("other account: %+v %v", second, err)
	}
	if err := locked.Model(&Execution{}).Where("id = ?", first.ID).Update("lease_expires_at", now().Add(time.Minute)).Error; err != nil {
		t.Fatal(err)
	}
	if err := locked.Commit().Error; err != nil {
		t.Fatal(err)
	}
	if cursor, failures, err = a.ReconcileClearanceLeasesPage(context.Background(), cursor); err != nil || cursor != (ClearanceLeaseCursor{}) || len(failures) != 0 {
		t.Fatalf("wrap: %+v %+v %v", cursor, failures, err)
	}
	if _, failures, err = a.ReconcileClearanceLeasesPage(context.Background(), cursor); err != nil || len(failures) != 0 {
		t.Fatalf("renewed scan: %+v %v", failures, err)
	}
	if err := db.Take(&first, "id = ?", first.ID).Error; err != nil || first.State != "RUNNING" {
		t.Fatalf("renewed execution: %+v %v", first, err)
	}
	if err := db.Model(&Execution{}).Where("id = ?", first.ID).Update("lease_expires_at", now().Add(-time.Second)).Error; err != nil {
		t.Fatal(err)
	}
	if _, failures, err = a.ReconcileClearanceLeasesPage(context.Background(), ClearanceLeaseCursor{}); err != nil || len(failures) != 0 {
		t.Fatalf("expired scan: %+v %v", failures, err)
	}
	if err := db.Take(&first, "id = ?", first.ID).Error; err != nil || first.State != "OUTCOME_UNKNOWN" {
		t.Fatalf("expired execution: %+v %v", first, err)
	}
	var account AccountLock
	if err := db.Take(&account, "account_ref = ?", first.AccountRef).Error; err != nil || account.ExecutionID != first.ID || account.Fence != first.Fence {
		t.Fatalf("fence: %+v %v", account, err)
	}
}
