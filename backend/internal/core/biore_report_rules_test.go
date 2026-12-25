package core

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"strconv"
	"strings"
	"testing"

	"gorm.io/gorm"
)

// Reconstruct a pre-upgrade row without enabling the retired creation endpoint.
func seedHistoricalDailyWorkspace(t *testing.T, db *gorm.DB, s workspaceScope, owner, task string) serviceTaskWorkspace {
	t.Helper()
	row := serviceTaskWorkspace{
		TaskKey: s.key("task", task), OwnerKey: s.key("request", owner, task), EmployeeScope: s.key("employee", owner),
		CreationNonce: newID(), TaskID: task, EmployeeID: owner, IdempotencyKey: task, RequestSHA256: textHash(task),
		Revision: 1, Payload: `{"state":"queued"}`, Summary: `{"state":"queued"}`,
	}
	if err := db.Create(&row).Error; err != nil {
		t.Fatal(err)
	}
	return row
}

func checkRetiredDailyWorkspace(t *testing.T, a *App, s workspaceScope, row serviceTaskWorkspace, bearer string) {
	t.Helper()
	base := "/service-task-workspaces/" + s.module + "/" + s.app + "/" + s.brand + "/tasks"
	item := base + "/" + row.TaskID
	newTask := row.TaskID + "-new"
	create := createWorkspaceRequest{TaskID: newTask, EmployeeID: row.EmployeeID, IdempotencyKey: newTask, RequestSHA256: textHash(newTask), Payload: json.RawMessage("{}"), Summary: json.RawMessage("{}")}
	update := replaceWorkspaceRequest{ExpectedRevision: row.Revision, Payload: json.RawMessage("{}"), Summary: json.RawMessage("{}")}
	archiveTestRequest(t, a, "GET", base, bearer, nil, nil, 403)
	archiveTestRequest(t, a, "GET", base+"?employee_id="+row.EmployeeID, bearer, nil, nil, 403)
	checkHistoricalWorkspaceRequest(t, a, "POST", base, bearer, mustJSON(create), 403)
	archiveTestRequest(t, a, "GET", item, bearer, nil, nil, 403)
	checkHistoricalWorkspaceRequest(t, a, "PUT", item, bearer, mustJSON(update), 403)
	archiveTestRequest(t, a, "GET", item+"/files/source", bearer, nil, nil, 403)
	archiveTestRequest(t, a, "GET", item+"/files/source/content", bearer, nil, nil, 403)
	archiveTestRequest(t, a, "PUT", item+"/files/source", bearer, strings.NewReader("fixture"), map[string]string{
		"Content-Type": "application/octet-stream", "Content-Disposition": "attachment; filename=fixture.xlsx",
		"X-File-Role": "original", "X-File-SHA256": textHash("fixture"), "X-File-Size": "7",
	}, 403)
	checkHistoricalWorkspaceRequest(t, a, "GET", item+"/report-rules", "", nil, 401)
	checkHistoricalWorkspaceRequest(t, a, "GET", item+"/report-rules", bearer, nil, 403)
	if stored, err := findWorkspace(a.DB, s, row.TaskID); err != nil || stored != row {
		t.Fatal("denial changed a historical workspace", err)
	}
	var count int64
	if err := a.DB.Model(&serviceTaskWorkspace{}).Where("task_key = ?", s.key("task", newTask)).Count(&count).Error; err != nil || count != 0 {
		t.Fatal("denial created a workspace", err)
	}
	if err := a.DB.Model(&FileRecord{}).Where("brand_id = ? AND application_id = ? AND task_id = ?", s.brand, s.app, row.TaskID).Count(&count).Error; err != nil || count != 0 {
		t.Fatal("denial archived a file", err)
	}
}

// Reconstruct the old ledger and rows directly. Runtime code must never
// install this schema, publish rules or bind a task to a new version.
func seedHistoricalRulePin(t *testing.T, db *gorm.DB, row serviceTaskWorkspace) func(*gorm.DB) {
	t.Helper()
	if err := db.Migrator().CreateTable(&bioreRuleVersion{}, &bioreRulePointer{}); err != nil {
		t.Fatal(err)
	}
	version := bioreRuleVersion{Version: "V1", SHA256: textHash("fixture"), Files: workspaceJSON(`{"fixture":"sample"}`)}
	active := bioreRulePointer{ID: "active", Version: version.Version, SHA256: version.SHA256}
	pin := active
	pin.ID = row.TaskKey
	for _, model := range []any{&SchemaMigration{Version: bioreRulesSchema, AppliedAt: now()}, &version, &active, &pin} {
		if err := db.Create(model).Error; err != nil {
			t.Fatal(err)
		}
	}
	return func(db *gorm.DB) {
		t.Helper()
		for _, want := range []bioreRulePointer{active, pin} {
			var got bioreRulePointer
			if err := db.Take(&got, "id = ?", want.ID).Error; err != nil || got != want {
				t.Fatal("historical pointer changed", err)
			}
		}
		var got bioreRuleVersion
		if err := db.Take(&got, "version = ?", version.Version).Error; err != nil || got != version {
			t.Fatal("historical version changed", err)
		}
		var count int64
		if err := db.Model(&bioreRulePointer{}).Count(&count).Error; err != nil || count != 2 {
			t.Fatal("unexpected rule pin", count, err)
		}
	}
}

// Exercise workspace re-enrollment and HA checks on SQLite. The full historical
// schema was PostgreSQL-only and is covered by TestBioreReportRulesPostgres.
func TestRetiredReportRulesMigration(t *testing.T) {
	a := testApp(t)
	for _, migrate := range []func(*gorm.DB) error{MigrateTaskBindings, MigrateTaskWorkspaces} {
		if err := migrate(a.DB); err != nil {
			t.Fatal(err)
		}
	}
	scope := workspaceScope{service: "fixture", module: "P1", app: bioreDailyApp, brand: bioreToolkitBrand}
	row := seedHistoricalDailyWorkspace(t, a.DB, scope, "admin", "historical")
	check := seedHistoricalRulePin(t, a.DB, row)
	for _, verify := range []func(*gorm.DB) error{MigrateTaskWorkspaces, checkHASchema} {
		if err := verify(a.DB); err != nil {
			t.Fatal(err)
		}
		check(a.DB)
	}
	if err := a.DB.Migrator().DropTable(&bioreRulePointer{}); err != nil {
		t.Fatal(err)
	}
	if MigrateTaskWorkspaces(a.DB) == nil || checkHASchema(a.DB) == nil || a.DB.Migrator().HasTable(&bioreRulePointer{}) {
		t.Fatal("damaged rule history accepted or recreated")
	}
}

func checkMissingHistoricalRules(t *testing.T, a *App, base, archiveBearer, bearer string) {
	t.Helper()
	checkHistoricalWorkspaceRequest(t, a, "GET", base+"/missing/report-rules", archiveBearer, nil, 401)
	checkHistoricalWorkspaceRequest(t, a, "GET", strings.Replace(base, bioreToolkitBrand, "another-brand", 1)+"/missing/report-rules", bearer, nil, 403)
	checkHistoricalWorkspaceRequest(t, a, "GET", base+"/missing/report-rules", bearer, nil, 403)
}

func TestBioreReportRulesPostgres(t *testing.T) {
	port, name := os.Getenv("BIORE_RULES_PG_TEST_PORT"), os.Getenv("BIORE_RULES_PG_TEST_DATABASE")
	if port == "" && name == "" {
		t.Skip("requires a disposable empty loopback PostgreSQL database")
	}
	n, err := strconv.ParseUint(port, 10, 16)
	if err != nil || n == 0 || !strings.HasPrefix(name, "ops_core_test_") || !validID(name) {
		t.Fatal("invalid synthetic database target")
	}
	c := Config{Mode: "test", DatabaseDriver: "postgres", DatabaseDSN: fmt.Sprintf("postgres://rules_fixture@127.0.0.1:%s/%s?sslmode=disable", port, name), DatabaseSecretRef: "fixture-pg", StorageRoot: t.TempDir(), PublicOrigin: "https://portal.example.test"}
	bearer := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{3}, 32))
	archiveBearer := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{1}, 32))
	vault := &MemoryVault{Values: map[string]string{"fixture-pg": os.Getenv("BIORE_RULES_PG_TEST_PASSWORD"), "daily-verify": textHash(bearer), "archive-verify": textHash(archiveBearer)}}
	db, err := OpenDB(c, vault)
	if err != nil {
		t.Fatal("cannot open isolated PG fixture")
	}
	pool, _ := db.DB()
	t.Cleanup(func() { _ = pool.Close() })
	tables, err := db.Migrator().GetTables()
	if err != nil || len(tables) != 0 {
		t.Fatal("existing database preserved; a fresh empty synthetic database is required")
	}
	for _, migrate := range []func(*gorm.DB) error{Migrate, MigrateTaskBindings, MigrateTaskWorkspaces} {
		if err := migrate(db); err != nil {
			t.Fatal(err)
		}
	}
	const user = "synthetic-user"
	for _, model := range []any{
		&Employee{ID: "synthetic-admin", Name: "Fixture publisher", Status: "ACTIVE", Superadmin: true, Revision: 1},
		&Employee{ID: user, Name: "Synthetic employee", Status: "ACTIVE", Revision: 1},
		&Brand{ID: bioreToolkitBrand, Name: "Fixture brand", Status: "ACTIVE", Epoch: 1, Revision: 1},
		&Application{ID: bioreDailyApp, Name: "Fixture report", ModuleID: "P1", Actions: []string{"execute"}, Active: true, Revision: 1},
		&BrandApplication{BrandID: bioreToolkitBrand, ApplicationID: bioreDailyApp, Active: true, Revision: 1},
		&BrandMembership{EmployeeID: user, BrandID: bioreToolkitBrand, Active: true, Confirmed: true, Epoch: 1, Revision: 1},
		&ModuleMembership{EmployeeID: user, BrandID: bioreToolkitBrand, ModuleID: "P1", Active: true, Confirmed: true, Epoch: 1, Revision: 1},
		&Grant{ID: "fixture-grant", EmployeeID: user, BrandID: bioreToolkitBrand, ModuleID: "P1", ApplicationID: bioreDailyApp, Epoch: 1, Actions: []string{"execute"}, Status: "ACTIVE", StartsAt: syntheticGrantStart(), Revision: 1},
	} {
		if err := db.Create(model).Error; err != nil {
			t.Fatal(err)
		}
	}
	c.SharedNASRoot = t.TempDir()
	c.SharedWorkload = &SharedWorkloadConfig{ServiceID: "fixture", SigningKeyRef: "archive-sign", VerifierRef: "archive-verify", WorkspaceScopes: []TaskWorkspaceScope{{ModuleID: "P1", ApplicationID: bioreDailyApp, BrandID: bioreToolkitBrand, VerifierRef: "daily-verify"}}}
	c.BioreRuleOperators = map[string]string{"fixture-operator": "synthetic-admin"}
	open := func() *App {
		a, err := NewApp(c, db, vault, &SyntheticIdentity{})
		if err != nil {
			t.Fatal(err)
		}
		return a
	}
	one := open()
	const base = "/service-task-workspaces/P1/" + bioreDailyApp + "/" + bioreToolkitBrand + "/tasks"
	scope := workspaceScope{service: c.SharedWorkload.ServiceID, module: "P1", app: bioreDailyApp, brand: bioreToolkitBrand}
	if err := scope.authorize(db, user, "execute"); err == nil || err.Error() != "BRAND_NOT_ENABLED" {
		t.Fatal("historical employee grant re-enabled retired application", err)
	}
	checkMissingHistoricalRules(t, one, base, archiveBearer, bearer)
	before := seedHistoricalDailyWorkspace(t, db, scope, user, "before-first-version")
	checkRetiredDailyWorkspace(t, one, scope, before, bearer)
	check := seedHistoricalRulePin(t, db, before)
	if err := Migrate(db); err != nil {
		t.Fatal(err)
	}
	two := open()
	checkRetiredDailyWorkspace(t, two, scope, before, bearer)
	check(two.DB)
	newer := seedHistoricalDailyWorkspace(t, db, scope, user, "pinned-to-new")
	if err := scope.checkBinding(db, newer, true); err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&serviceTaskBinding{ID: bindingID("fixture", "pinned-to-new"), ServiceID: "fixture", EmployeeID: user,
		SharedTaskScope: SharedTaskScope{ModuleID: "P1", ApplicationID: bioreDailyApp, BrandID: bioreToolkitBrand, TaskID: "pinned-to-new"}, Revoked: true}).Error; err != nil {
		t.Fatal(err)
	}
	if err := scope.checkBinding(db, newer, true); err == nil || err.Error() != "PERMISSION_DENIED" {
		t.Fatal("revoked binding was accepted", err)
	}
	checkRetiredDailyWorkspace(t, two, scope, newer, bearer)
	if err := db.Model(&Grant{}).Where("id = ?", "fixture-grant").Update("status", "REVOKED").Error; err != nil {
		t.Fatal(err)
	}
	checkRetiredDailyWorkspace(t, two, scope, before, bearer)
	check(two.DB)
}
