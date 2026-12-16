package core

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"maps"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"gorm.io/gorm"
)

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
		&BrandMembership{Confirmed: true, EmployeeID: user, BrandID: bioreToolkitBrand, Active: true, Epoch: 1, Revision: 1},
		&ModuleMembership{Confirmed: true, EmployeeID: user, BrandID: bioreToolkitBrand, ModuleID: "P1", Active: true, Epoch: 1, Revision: 1},
		&Grant{StartsAt: syntheticGrantStart(), ID: "fixture-grant", EmployeeID: user, BrandID: bioreToolkitBrand, ModuleID: "P1", ApplicationID: bioreDailyApp, Epoch: 1, Actions: []string{"execute"}, Status: "ACTIVE", Revision: 1},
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
	create := func(id string) {
		raw, _ := json.Marshal(createWorkspaceRequest{TaskID: id, EmployeeID: user, IdempotencyKey: id, RequestSHA256: textHash(id), Payload: json.RawMessage("{}"), Summary: json.RawMessage("{}")})
		archiveTestRequest(t, one, "POST", base, bearer, bytes.NewReader(raw), nil, 201)
	}
	read := func(a *App, id string, status int) map[string]any {
		return archiveTestRequest(t, a, "GET", base+"/"+id+"/report-rules", bearer, nil, nil, status)
	}
	archiveTestRequest(t, one, "GET", base+"/missing/report-rules", archiveBearer, nil, nil, 401)
	archiveTestRequest(t, one, "GET", strings.Replace(base, bioreToolkitBrand, "another-brand", 1)+"/missing/report-rules", bearer, nil, nil, 403)
	read(one, "missing", 404)
	create("before-first-version")
	read(one, "before-first-version", 503)
	for range 2 {
		if _, err := maintain(nil); err != nil {
			t.Fatal(err)
		}
	}
	if err := Migrate(db); err != nil {
		t.Fatal(err)
	}
	create("concurrent-first-read")
	read(one, "before-first-version", 409)
	files := map[string]string{}
	for _, name := range bioreRuleNames {
		files[name] = "synthetic_rows: []\n"
		if dir := os.Getenv("BIORE_RULES_PROBE_FIXTURES"); dir != "" {
			data, err := os.ReadFile(filepath.Join(dir, name))
			if err != nil {
				t.Fatal("cannot read synthetic probe fixture")
			}
			files[name] = string(data)
		}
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
	if got := read(one, "before-first-version", 200); got["version"] != "synthetic-v1" || got["sha256"] != first {
		t.Fatal("missing first pin")
	}
	create("pinned-at-create")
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
	// Two handlers read the same previously unbound task concurrently.
	statuses := make(chan int, 2)
	for _, app := range []*App{one, two} {
		go func() {
			req := httptest.NewRequest("GET", "/api/core/v1"+base+"/concurrent-first-read/report-rules", nil)
			req.Header.Set("Authorization", "Bearer "+bearer)
			out := httptest.NewRecorder()
			app.ServeHTTP(out, req)
			var bundle bioreRuleEnvelope
			if json.Unmarshal(out.Body.Bytes(), &bundle) != nil || bundle.SHA256 != second {
				statuses <- 0
				return
			}
			statuses <- out.Code
		}()
	}
	for range 2 {
		if <-statuses != 200 {
			t.Fatal("concurrent reads failed to select one version")
		}
	}
	readBack := read(two, "pinned-at-create", 200)
	if readBack["version"] != "synthetic-v1" || readBack["sha256"] != first || readBack["brand_id"] != bioreToolkitBrand || readBack["application_id"] != bioreDailyApp || readBack["task_id"] != "pinned-at-create" {
		t.Fatal("created task lost version across activation or restart")
	}
	received := readBack["files"].(map[string]any)
	for k, v := range files {
		if received[k] != v {
			t.Fatal("stored file changed")
		}
	}
	create("pinned-to-new")
	if got := read(two, "pinned-to-new", 200); got["sha256"] != second {
		t.Fatal("new task did not select new rules")
	}

	if script := os.Getenv("BIORE_RULES_PROBE_SCRIPT"); script != "" {
		srv := httptest.NewServer(two)
		defer srv.Close()
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
		defer cancel()
		cmd := exec.CommandContext(ctx, os.Getenv("BIORE_RULES_PROBE_PYTHON"), script, srv.URL+"/api/core/v1/", bioreToolkitBrand, bioreDailyApp, "pinned-at-create", "synthetic-v1", first)
		for _, key := range []string{"SystemRoot", "PATH", "TEMP", "TMP", "PYTHONUTF8", "VIRTUAL_ENV", "LD_LIBRARY_PATH"} {
			if v, ok := os.LookupEnv(key); ok {
				cmd.Env = append(cmd.Env, key+"="+v)
			}
		}
		cmd.Env = append(cmd.Env, "BIORE_RULES_PROBE_BEARER="+bearer)
		output, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("Functions synthetic HTTP probe failed: %v: %s", err, output)
		}
		t.Logf("Functions synthetic HTTP probe: %s", output)
	}
	if err := db.Create(&serviceTaskBinding{ID: bindingID("fixture", "pinned-to-new"), ServiceID: "fixture", EmployeeID: user,
		SharedTaskScope: SharedTaskScope{ModuleID: "P1", ApplicationID: bioreDailyApp, BrandID: bioreToolkitBrand, TaskID: "pinned-to-new"}, Revoked: true}).Error; err != nil {
		t.Fatal(err)
	}
	read(two, "pinned-to-new", 403)
	if err := db.Model(&bioreRuleVersion{}).Where("version = ?", "synthetic-v2").Update("files", "{}").Error; err != nil {
		t.Fatal(err)
	}
	read(two, "concurrent-first-read", 503)
	if err := db.Model(&Grant{}).Where("id = ?", "fixture-grant").Update("status", "REVOKED").Error; err != nil {
		t.Fatal(err)
	}
	read(two, "pinned-at-create", 403)
}
