package core

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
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
	if err := coreTransaction(db, func(tx *gorm.DB) error {
		if err := tx.Create(&row).Error; err != nil {
			return err
		}
		if s.bioreDaily() {
			_, err := pinBioreReportRules(tx, row.TaskKey, false)
			return err
		}
		return nil
	}); err != nil {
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
	archiveTestRequest(t, a, "POST", base, bearer, bytes.NewReader(mustJSON(create)), nil, 403)
	archiveTestRequest(t, a, "GET", item, bearer, nil, nil, 403)
	archiveTestRequest(t, a, "PUT", item, bearer, bytes.NewReader(mustJSON(update)), nil, 403)
	archiveTestRequest(t, a, "GET", item+"/files/source", bearer, nil, nil, 403)
	archiveTestRequest(t, a, "GET", item+"/files/source/content", bearer, nil, nil, 403)
	archiveTestRequest(t, a, "PUT", item+"/files/source", bearer, strings.NewReader("fixture"), map[string]string{
		"Content-Type": "application/octet-stream", "Content-Disposition": "attachment; filename=fixture.xlsx",
		"X-File-Role": "original", "X-File-SHA256": textHash("fixture"), "X-File-Size": "7",
	}, 403)
	archiveTestRequest(t, a, "GET", item+"/report-rules", "", nil, nil, 401)
	archiveTestRequest(t, a, "GET", item+"/report-rules", bearer, nil, nil, 403)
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

func checkHistoricalRulePin(t *testing.T, db *gorm.DB, row serviceTaskWorkspace, version, digest string) map[string]string {
	t.Helper()
	var pin bioreRulePointer
	if err := db.Take(&pin, "id = ?", row.TaskKey).Error; err != nil || pin.Version != version || pin.SHA256 != digest {
		t.Fatal("wrong historical rule pin", row.TaskID, err)
	}
	var record bioreRuleVersion
	if err := db.Take(&record, "version = ?", pin.Version).Error; err != nil || record.SHA256 != pin.SHA256 {
		t.Fatal("stored rule version differs from task pin", err)
	}
	var files map[string]string
	if err := json.Unmarshal([]byte(record.Files), &files); err != nil {
		t.Fatal(err)
	}
	if actual, err := bioreRuleDigest(files); err != nil || actual != digest {
		t.Fatal("stored rule content changed", err)
	}
	return files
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
	operator, err := UACRegistrationOperator()
	if err != nil {
		t.Fatal(err)
	}
	c.BioreRuleOperators = map[string]string{operator: "synthetic-admin"}
	maintain := testBioreRuleMaintenance(t, db, c, vault)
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
	archiveTestRequest(t, one, "GET", base+"/missing/report-rules", archiveBearer, nil, nil, 401)
	archiveTestRequest(t, one, "GET", strings.Replace(base, bioreToolkitBrand, "another-brand", 1)+"/missing/report-rules", bearer, nil, nil, 403)
	archiveTestRequest(t, one, "GET", base+"/missing/report-rules", bearer, nil, nil, 403)
	before := seedHistoricalDailyWorkspace(t, db, scope, user, "before-first-version")
	checkRetiredDailyWorkspace(t, one, scope, before, bearer)
	if _, err := pinBioreReportRules(db, before.TaskKey, true); err == nil || err.Error() != "REPORT_RULES_UNAVAILABLE" {
		t.Fatal("missing migration was not detected", err)
	}
	for range 2 {
		if _, err := maintain(nil); err != nil {
			t.Fatal(err)
		}
	}
	if err := Migrate(db); err != nil {
		t.Fatal(err)
	}
	concurrent := seedHistoricalDailyWorkspace(t, db, scope, user, "concurrent-first-read")
	if pin, err := pinBioreReportRules(db, before.TaskKey, true); err != nil || pin.Version != "" {
		t.Fatal("unexpected pin before publication", err)
	}
	files := map[string]string{}
	for _, name := range bioreRuleNames {
		files[name] = "synthetic_rows: []\n"
	}
	publish := func(version, expected string, files map[string]string) (string, error) {
		dir := t.TempDir()
		for name, data := range files {
			if err := os.WriteFile(filepath.Join(dir, name), []byte(data), 0600); err != nil {
				t.Fatal(err)
			}
		}
		return maintain(&BioreRuleChange{Directory: dir, Version: version, ExpectedActive: expected, Reason: "synthetic-acceptance"})
	}
	first, err := publish("synthetic-v1", "", files)
	if err != nil {
		t.Fatal(err)
	}
	if replay, err := publish("synthetic-v1", "", files); err != nil || replay != first {
		t.Fatal("publication retry was not idempotent")
	}
	if _, err := pinBioreReportRules(db, before.TaskKey, true); err != nil {
		t.Fatal(err)
	}
	checkHistoricalRulePin(t, db, before, "synthetic-v1", first)
	pinned := seedHistoricalDailyWorkspace(t, db, scope, user, "pinned-at-create")
	modified := maps.Clone(files)
	modified[bioreRuleNames[0]] += "\n# synthetic second revision\n"
	if _, err := publish("synthetic-v1", "synthetic-v1", modified); err == nil {
		t.Fatal("accepted mutable named version")
	}
	second, err := publish("synthetic-v2", "synthetic-v1", modified)
	if err != nil || second == first {
		t.Fatalf("failed to activate second synthetic revision: %v", err)
	}
	if _, err := publish("synthetic-v1", "", files); err == nil {
		t.Fatal("stale publication rolled back active revision")
	}
	var audits []AuditEvent
	if err := db.Where("action = ? AND actor_id = ? AND brand_id = ? AND application_id = ?", "biore.report_rules.publish", "synthetic-admin", bioreToolkitBrand, bioreDailyApp).Find(&audits).Error; err != nil || len(audits) != 2 {
		t.Fatal("publish audit is missing or duplicated on retry")
	}
	sawSecond := false
	for _, a := range audits {
		if a.Details["version"] == "synthetic-v2" && a.Details["previous_version"] == "synthetic-v1" && a.Details["sha256"] == second && len(a.Details) == 4 {
			sawSecond = true
		}
	}
	if !sawSecond {
		t.Fatal("audit failed to identify previous version and new digest")
	}
	if err := db.Model(&Employee{}).Where("id = ?", "synthetic-admin").Update("superadmin", false).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := publish("denied", "synthetic-v2", files); err == nil {
		t.Fatal("publication accepted after administrator permission was removed")
	}
	two := open()
	checkRetiredDailyWorkspace(t, two, scope, concurrent, bearer)
	var pins int64
	if err := db.Model(&bioreRulePointer{}).Where("id = ?", concurrent.TaskKey).Count(&pins).Error; err != nil || pins != 0 {
		t.Fatal("denial pinned a previously unbound task", err)
	}
	// Concurrent first pins must agree, even for two pre-upgrade readers.
	outcomes := make(chan error, 2)
	for _, app := range []*App{one, two} {
		go func() {
			outcomes <- coreTransaction(app.DB, func(tx *gorm.DB) error {
				pin, err := pinBioreReportRules(tx, concurrent.TaskKey, true)
				if err != nil {
					return err
				}
				if pin.ID != concurrent.TaskKey || pin.Version != "synthetic-v2" || pin.SHA256 != second {
					return errors.New("concurrent readers got inconsistent pins")
				}
				return nil
			})
		}()
	}
	for range 2 {
		if err := <-outcomes; err != nil {
			t.Error(err)
		}
	}
	checkHistoricalRulePin(t, two.DB, concurrent, "synthetic-v2", second)
	checkRetiredDailyWorkspace(t, two, scope, pinned, bearer)
	if !maps.Equal(checkHistoricalRulePin(t, two.DB, pinned, "synthetic-v1", first), files) {
		t.Fatal("stored files changed across activation or restart")
	}
	newer := seedHistoricalDailyWorkspace(t, db, scope, user, "pinned-to-new")
	if !maps.Equal(checkHistoricalRulePin(t, two.DB, newer, "synthetic-v2", second), modified) {
		t.Fatal("later task did not pin the second version")
	}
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
	if err := db.Model(&bioreRuleVersion{}).Where("version = ?", "synthetic-v2").Update("files", "{}").Error; err != nil {
		t.Fatal(err)
	}
	var damaged bioreRuleVersion
	if err := db.Take(&damaged, "version = ?", "synthetic-v2").Error; err != nil || damaged.SHA256 != second {
		t.Fatal("failed to reconstruct damaged historical version", err)
	}
	var damagedFiles map[string]string
	if err := json.Unmarshal([]byte(damaged.Files), &damagedFiles); err != nil {
		t.Fatal(err)
	}
	if _, err := bioreRuleDigest(damagedFiles); err == nil {
		t.Fatal("incomplete historical rules validated")
	}
	checkRetiredDailyWorkspace(t, two, scope, concurrent, bearer)
	if err := db.Model(&Grant{}).Where("id = ?", "fixture-grant").Update("status", "REVOKED").Error; err != nil {
		t.Fatal(err)
	}
	checkRetiredDailyWorkspace(t, two, scope, pinned, bearer)
	checkHistoricalRulePin(t, two.DB, pinned, "synthetic-v1", first)
}
