package core

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"gorm.io/driver/postgres"
	"gorm.io/gorm"
)

func requireClearancePostgresFixture(t *testing.T, db *gorm.DB) {
	t.Helper()
	var directory string
	expected := filepath.Join(os.TempDir(), "p3-postgres-queue-check", "data")
	if err := db.Raw("SHOW data_directory").Scan(&directory).Error; err != nil ||
		!strings.EqualFold(filepath.Clean(directory), filepath.Clean(expected)) {
		t.Fatal("not the dedicated local PostgreSQL fixture")
	}
}

// This test uses only the dedicated local fixture created for this task.
func TestClearanceQueuePostgresFixture(t *testing.T) {
	if os.Getenv("OPS_CLEARANCE_QUEUE_POSTGRES_FIXTURE") != "1" {
		t.Skip("isolated PostgreSQL fixture not enabled")
	}
	db, err := gorm.Open(postgres.Open("postgres://p3_fixture@127.0.0.1:29657/ops_core_test_clearance_queue?sslmode=disable"), &gorm.Config{})
	if err != nil {
		t.Fatal("dedicated PostgreSQL fixture unavailable")
	}
	pool, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	requireClearancePostgresFixture(t, db)
	if db.Migrator().HasTable(&Execution{}) {
		t.Fatal("fixture database must be empty")
	}
	if err := db.AutoMigrate(&Execution{}); err != nil {
		t.Fatal(err)
	}
	stamp := time.Now().UTC().Add(-time.Hour).Truncate(time.Microsecond)
	for i := 0; i < 125; i++ {
		row := Execution{ID: fmt.Sprintf("legacy-%03d", i), Kind: "EMPLOYEE_AGENT", State: "QUEUED",
			CreatedAt: stamp, ExpiresAt: stamp.Add(2 * time.Hour), Envelope: map[string]any{"application_id": clearanceWorkspaceApplication}}
		if err := db.Create(&row).Error; err != nil {
			t.Fatal(err)
		}
	}
	if err := db.Exec("UPDATE executions SET envelope = ? WHERE id = ?", "{", "legacy-000").Error; err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"valid-a", "valid-b"} {
		row := Execution{ID: id, Kind: "EMPLOYEE_AGENT", State: "QUEUED", CreatedAt: stamp.Add(time.Minute),
			ExpiresAt: stamp.Add(2 * time.Hour), Envelope: map[string]any{"application_id": "other-p3"}}
		if err := db.Create(&row).Error; err != nil {
			t.Fatal(err)
		}
	}
	// Legacy rows can have a NULL creation time. PostgreSQL sorts NULL last;
	// they must still be paged by ID without starving a valid later row.
	for i := 0; i < 125; i++ {
		row := Execution{ID: fmt.Sprintf("null-legacy-%03d", i), Kind: "EMPLOYEE_AGENT", State: "QUEUED",
			CreatedAt: stamp, ExpiresAt: stamp.Add(2 * time.Hour), Envelope: map[string]any{"application_id": clearanceWorkspaceApplication}}
		if err := db.Create(&row).Error; err != nil {
			t.Fatal(err)
		}
		if err := db.Model(&Execution{}).Where("id = ?", row.ID).UpdateColumn("created_at", nil).Error; err != nil {
			t.Fatal(err)
		}
	}
	last := Execution{ID: "null-valid", Kind: "EMPLOYEE_AGENT", State: "QUEUED", CreatedAt: stamp,
		ExpiresAt: stamp.Add(2 * time.Hour), Envelope: map[string]any{"application_id": "other-p3"}}
	if err := db.Create(&last).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&Execution{}).Where("id = ?", last.ID).UpdateColumn("created_at", nil).Error; err != nil {
		t.Fatal(err)
	}
	query := func(tx *gorm.DB) *gorm.DB {
		return tx.Model(&Execution{}).Where("state = ? AND kind = ? AND expires_at > ?", "QUEUED", "EMPLOYEE_AGENT", time.Now())
	}
	tx1 := db.Begin()
	defer tx1.Rollback()
	first, err := postgresSharedQueueCandidates(query(tx1).Where("id = ?", "valid-a"))
	if err != nil || len(first) != 1 || first[0].ID != "valid-a" {
		t.Fatalf("first fixture claim: count=%d err=%v", len(first), err)
	}
	tx2 := db.Begin()
	defer tx2.Rollback()
	second, err := postgresSharedQueueCandidates(query(tx2))
	if err != nil || len(second) != 2 || second[0].ID != "valid-b" || second[1].ID != "null-valid" {
		t.Fatalf("locked, legacy or malformed rows escaped: count=%d err=%v", len(second), err)
	}
}

func TestClearanceQueuePostgresHTTPFixture(t *testing.T) {
	if os.Getenv("OPS_CLEARANCE_QUEUE_POSTGRES_FIXTURE") != "1" {
		t.Skip("isolated PostgreSQL fixture not enabled")
	}
	db, err := gorm.Open(postgres.Open("postgres://p3_fixture@127.0.0.1:29657/ops_core_test_clearance_http?sslmode=disable"), &gorm.Config{})
	if err != nil {
		t.Fatal("dedicated PostgreSQL fixture unavailable")
	}
	pool, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	requireClearancePostgresFixture(t, db)
	if db.Migrator().HasTable(&Execution{}) {
		t.Fatal("fixture database must be empty")
	}
	if err := Migrate(db); err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&[]Employee{{ID: "admin", Name: "fixture-admin", Status: "ACTIVE", Superadmin: true, Revision: 1},
		{ID: "user", Name: "fixture-user", Status: "ACTIVE", Revision: 1}}).Error; err != nil {
		t.Fatal(err)
	}
	a := testApp(t)
	a.DB = db
	a.Config.DatabaseDriver = "postgres"
	brand := mgSeed(t, a)
	identity := a.Identity.(*SyntheticIdentity)
	identity.Principals["service"] = Principal{Subject: "service", Kind: "service", EmployeeID: "admin", SourceApplication: "ops-p1-data", Scopes: map[string]bool{"automation.enroll": true, "automation.execute": true}}
	a.RuntimePolicy = &SyntheticRuntimePolicy{Enrollments: map[string]Enrollment{"approval": {Subject: "service", EmployeeID: "admin", Kind: "SERVER_WORKER", Version: "1.0.0", Capabilities: []string{"report"}}}}
	resource := armReady(t, a)
	for i := 0; i < 125; i++ {
		row := Execution{ID: fmt.Sprintf("http-legacy-%03d", i), SourceApplication: "ops-p3-config", BrandID: brand,
			Kind: "SERVER_WORKER", AccountRef: fmt.Sprintf("http-legacy-%03d", i), State: "QUEUED", Revision: 1,
			CreatedAt: now().Add(-time.Hour), ExpiresAt: now().Add(time.Hour), Envelope: map[string]any{"application_id": clearanceWorkspaceApplication}}
		if err := db.Create(&row).Error; err != nil {
			t.Fatal(err)
		}
	}
	if err := db.Exec("UPDATE executions SET envelope = ? WHERE id = ?", "{", "http-legacy-000").Error; err != nil {
		t.Fatal(err)
	}
	mgRequest(t, a, "POST", "/automation/executions", "service", "", armBody(brand, "pg-valid"), 202)
	result := mgRequest(t, a, "POST", "/automation/resources/"+resource+"/claims", resource, "",
		map[string]any{"resource_generation": 1, "expected_revision": 2, "idempotency_key": "pg-claim"}, 200)
	assignment, ok := result["assignment"].(map[string]any)
	if !ok || assignment["task_id"] != "task-pg-valid" {
		t.Fatalf("ordinary task was not claimed: %v", result)
	}
	var remaining int64
	if err := db.Model(&Execution{}).Where("source_application = ? AND state = ?", "ops-p3-config", "QUEUED").Count(&remaining).Error; err != nil || remaining != 125 {
		t.Fatalf("legacy tasks changed: count=%d err=%v", remaining, err)
	}
}
