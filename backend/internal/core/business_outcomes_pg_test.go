package core

import (
	"encoding/json"
	"fmt"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"
	"os"
	"strconv"
	"strings"
	"testing"
)

func openLocalOutcomePostgres(t *testing.T) *gorm.DB {
	t.Helper()
	port := os.Getenv("OPS_OUTCOME_FIXTURE_PORT")
	if port == "" {
		t.Skip("requires isolated local PostgreSQL fixture")
	}
	n, err := strconv.ParseUint(port, 10, 16)
	if err != nil || n == 0 {
		t.Fatal("invalid local fixture port")
	}
	db, err := gorm.Open(postgres.Open(fmt.Sprintf("postgres://outcome_fixture@127.0.0.1:%d/ops_core_test_outcomes?sslmode=disable", n)))
	if err != nil {
		t.Fatal(err)
	}
	pool, _ := db.DB()
	t.Cleanup(func() { pool.Close() })
	return db
}

func localOutcomePostgres(t *testing.T) (*App, *gorm.DB) {
	t.Helper()
	db := openLocalOutcomePostgres(t)
	tx := db.Begin()
	t.Cleanup(func() { tx.Rollback() })
	tables, err := tx.Migrator().GetTables()
	if err != nil || len(tables) != 0 {
		t.Fatal("fixture requires an empty database")
	}
	if err := tx.AutoMigrate(&Employee{}); err != nil {
		t.Fatal(err)
	}
	if err := tx.Create(&[]Employee{{ID: "admin", Status: "ACTIVE", Superadmin: true}, {ID: "user", Status: "ACTIVE"}}).Error; err != nil {
		t.Fatal(err)
	}
	app := testApp(t)
	app.DB = tx
	return app, tx
}

func TestBusinessOutcomesLocalPostgres(t *testing.T) {
	app, tx := localOutcomePostgres(t)
	app.Config.BusinessOutcomesView = true
	const path = "/admin/business-outcomes?from=2025-12-01&to=2025-12-02"
	call := func(suffix string, status int) map[string]any {
		return mgRequest(t, app, "GET", path+suffix, "admin", "", nil, status)
	}
	exec := func(sql string) {
		t.Helper()
		if err := tx.Exec(sql).Error; err != nil {
			t.Fatal(err)
		}
	}
	exec("SAVEPOINT before_missing")
	call("", 503)
	exec("ROLLBACK TO SAVEPOINT before_missing")
	exec("CREATE TABLE synthetic_snapshots(from_date DATE,to_date DATE,brand_scope TEXT,module_scope TEXT,total BIGINT,completed BIGINT,pending BIGINT,failed BIGINT,unknown BIGINT,confirmed_terminal_count BIGINT)")
	exec("CREATE VIEW public.ops_business_outcome_snapshots AS SELECT * FROM synthetic_snapshots")
	exec("INSERT INTO synthetic_snapshots VALUES ('2025-12-01','2025-12-02','b','P1',0,0,0,0,0,0), ('2025-12-01','2025-12-02','b','ALL',10,3,1,2,1,6), ('2025-12-01','2025-12-01','','ALL',8,2,1,2,1,5)")
	empty := call("", 200)
	if empty["totals"].(map[string]any)["total"] != nil {
		t.Fatal(empty)
	}
	got := call("&brand_id=b", 200)
	domains := got["domains"].([]any)
	if domains[0].(map[string]any)["total"] != float64(0) || domains[1].(map[string]any)["total"] != nil || got["totals"].(map[string]any)["confirmed_terminal_count"] != float64(6) {
		t.Fatal(got)
	}
	mgRequest(t, app, "GET", path, "user", "", nil, 403)
	for _, values := range []string{"'P1',0,0,0,0,0,0", "'P9',0,0,0,0,0,0", "'P2',null,0,0,0,0,0", "'P2',3,-1,0,0,0,2", "'P2',3,3,0,0,0,1", "'P2',3,1,3,0,0,1", "'P2',9223372036854775807,0,0,0,0,0", "'P2',11,0,0,0,0,0"} {
		exec("SAVEPOINT invalid_row")
		exec("INSERT INTO synthetic_snapshots VALUES ('2025-12-01','2025-12-02','b'," + values + ")")
		call("&brand_id=b", 503)
		exec("ROLLBACK TO SAVEPOINT invalid_row")
	}
}

func TestHumanEffortLocalPostgres(t *testing.T) {
	app, tx := localOutcomePostgres(t)
	const path = "/admin/execution-timing?to=2025-12-02"
	call := func(scope string) map[string]any {
		return mgRequest(t, app, "GET", path+scope, "admin", "", nil, 200)["human_effort"].(map[string]any)
	}
	check := func(scope, state string, count, saved, ratio any) {
		t.Helper()
		h := call(scope)
		if state != "AVAILABLE" {
			for _, key := range []string{"weekly", "by_module"} {
				groups, ok := h[key].([]any)
				if !ok || len(groups) != 0 {
					t.Fatal(h)
				}
			}
		}
		if h["state"] != state || h["sample_count"] != count || h["saved_ms"] != saved || h["savings_ratio"] != ratio {
			t.Fatal(h)
		}
	}
	check("", "NOT_CONNECTED", nil, nil, nil)
	app.Config.HumanEffortView = true
	check("", "UNAVAILABLE", nil, nil, nil)
	exec := func(s string) {
		t.Helper()
		if err := tx.Exec(s).Error; err != nil {
			t.Fatal(err)
		}
	}
	exec("CREATE TABLE synthetic_effort(task_key text,measurement_date date,brand_id text,module_id text,manual_baseline_ms bigint,human_intervention_ms bigint, baseline_approval_ref text DEFAULT 'synthetic-baseline', execution_evidence_ref text DEFAULT 'synthetic-execution', scope_comparable boolean DEFAULT TRUE, business_status text DEFAULT 'COMPLETED')")
	exec("CREATE VIEW public.ops_human_effort_samples AS SELECT * FROM synthetic_effort")
	check("", "NO_DATA", float64(0), nil, nil)
	exec("INSERT INTO synthetic_effort VALUES ('x','2025-12-01','b','P1',8,4),('y','2025-12-02','b','P4',0,0),('z','2025-12-02','other','P1',4,7),('outside','2025-12-03','b','P4',8,0)")
	for _, fields := range []string{
		"NULL,'e',true,'COMPLETED'", "'b','　',true,'COMPLETED'", "'  ','e',true,'COMPLETED'",
		"'b',NULL,true,'COMPLETED'", "'b','e',false,'COMPLETED'", "'b','e',NULL,'COMPLETED'",
		"'b','e',true,'FAILED'", "'b','e',true,'UNKNOWN'", "'b','e',true,'PARTIAL'", "'b','e',true,NULL",
	} {
		exec("INSERT INTO synthetic_effort VALUES ('excluded-' || gen_random_uuid()::text,'2025-12-01','b','P1',100,30," + fields + ")")
	}
	check("&module_id=P1&brand_id=b", "AVAILABLE", float64(1), float64(4), 0.5)
	check("&from=2025-12-02&brand_id=other", "AVAILABLE", float64(1), float64(-3), -0.75)
	check("&from=2025-12-02&brand_id=b", "AVAILABLE", float64(1), float64(0), nil)
	all := call("")
	if all["sample_count"] != float64(3) || all["manual_baseline_ms"] != float64(12) || all["human_intervention_ms"] != float64(11) {
		t.Fatal(all)
	}
	mgRequest(t, app, "GET", path, "user", "", nil, 403)
	for _, row := range []string{"'x','2025-12-03','other','P2',1,1", "'bad',null,'b','P1',1,1", "'bad','2025-12-01','b','P1',null,1", "'bad','2025-12-01','b','P1',-1,0", "'bad','2025-12-01','b','P1',9007199254740991,0"} {
		exec("SAVEPOINT invalid_input")
		exec("INSERT INTO synthetic_effort VALUES (" + row + ")")
		check("&brand_id=b&module_id=P1", "UNAVAILABLE", nil, nil, nil)
		exec("ROLLBACK TO SAVEPOINT invalid_input")
	}
	exec("INSERT INTO synthetic_effort VALUES ('dec','2025-12-31','year','P4',1,4),('jan','2026-01-01','year','P1',4,2),('jan-later','2026-01-14','year','P1',2,0),('jan-zero','2026-01-20','year','P3',0,0)")
	exec("INSERT INTO synthetic_effort VALUES ('jan-failed','2026-01-14','year','P4',100,0,'b','e',true,'FAILED')")
	year := mgRequest(t, app, "GET", "/admin/execution-timing?from=2025-12-31&to=2026-01-20&brand_id=year", "admin", "", nil, 200)["human_effort"].(map[string]any)
	if year["sample_count"] != float64(4) || year["saved_ms"] != float64(1) {
		t.Fatal(year)
	}
	expected := map[string]string{
		"weekly":    `[{"cumulative_saved_ms":-1,"sample_count":2,"saved_ms":-1,"week_start":"2025-12-29"},{"cumulative_saved_ms":1,"sample_count":1,"saved_ms":2,"week_start":"2026-01-12"},{"cumulative_saved_ms":1,"sample_count":1,"saved_ms":0,"week_start":"2026-01-19"}]`,
		"by_module": `[{"module_id":"P1","sample_count":2,"saved_ms":4},{"module_id":"P3","sample_count":1,"saved_ms":0},{"module_id":"P4","sample_count":1,"saved_ms":-3}]`,
	}
	for key, want := range expected {
		got, err := json.Marshal(year[key])
		if err != nil || string(got) != want {
			t.Fatalf("%s=%s", key, got)
		}
	}

}

func TestEffortOperationSamplesPG(t *testing.T) {
	app, tx := localOutcomePostgres(t)
	app.Config.HumanEffortView = true
	exec := func(s string) {
		t.Helper()
		if err := tx.Exec(s).Error; err != nil {
			t.Fatal(err)
		}
	}
	exec(`CREATE TABLE synthetic_effort(task_key text,measurement_date date,brand_id text,module_id text,manual_baseline_ms bigint,human_intervention_ms bigint,baseline_approval_ref text DEFAULT 'PRIVATE-APPROVAL',execution_evidence_ref text DEFAULT 'PRIVATE-EVIDENCE',scope_comparable bool DEFAULT true,business_status text DEFAULT 'COMPLETED',public_operation jsonb)`)
	exec(`CREATE VIEW public.ops_human_effort_samples AS SELECT * FROM synthetic_effort`)
	exec(`INSERT INTO synthetic_effort(task_key,measurement_date,brand_id,module_id,manual_baseline_ms,human_intervention_ms,public_operation)
 SELECT 'PRIVATE-task-'||i,'2025-01-01','b','P1',20,5,
 jsonb_build_object('operation_id','upload','operation_name','上传','task_ref','task-'||lpad(i::text,2,'0'),'baseline_version','v1','execution_ref','exec-'||i,'result_ref','result-'||i,'machine_ms',CASE WHEN i=1 THEN NULL ELSE 3 END,'other','PRIVATE-OTHER')
 FROM generate_series(1,51) i`)
	const query = "/admin/effort-operation-samples?from=2025-01-01&to=2025-01-01&module_id=P1&brand_id=b&operation_id=upload"
	call := func(q string, code int) map[string]any { return mgRequest(t, app, "GET", q, "admin", "", nil, code) }
	mgRequest(t, app, "GET", query, "user", "", nil, 403)
	call(query+"&brand_id=other", 422)
	page := call(query, 200)
	raw, _ := json.Marshal(page)
	if strings.Contains(string(raw), "PRIVATE") {
		t.Fatalf("leaked unapproved data")
	}
	items := page["items"].([]any)
	if len(items) != 50 || page["next_cursor"] != "task-50" || items[0].(map[string]any)["machine_ms"] != nil {
		t.Fatal(page)
	}
	last := call(query+"&cursor=task-50", 200)
	if len(last["items"].([]any)) != 1 || last["next_cursor"] != "" || last["items"].([]any)[0].(map[string]any)["task_ref"] != "task-51" {
		t.Fatal(last)
	}
	other := call(strings.Replace(query, "brand_id=b", "brand_id=other", 1), 200)
	if len(other["items"].([]any)) != 0 {
		t.Fatal(other)
	}
	summary := func() map[string]any {
		return call("/admin/execution-timing?to=2025-01-01", 200)["human_effort"].(map[string]any)
	}
	group := summary()["operations"].([]any)[0].(map[string]any)
	if group["sample_count"] != float64(51) || group["manual_baseline_ms"] != float64(1020) || group["human_intervention_ms"] != float64(255) || group["machine_total_ms"] != nil {
		t.Fatal(group)
	}
	exec("UPDATE synthetic_effort SET public_operation=jsonb_set(public_operation,'{machine_ms}','0') WHERE task_key='PRIVATE-task-1'")
	if summary()["operations"].([]any)[0].(map[string]any)["machine_total_ms"] != float64(150) {
		t.Fatal("machine sum")
	}
	exec("UPDATE synthetic_effort SET public_operation=jsonb_set(public_operation,'{task_ref}','\"task-50\"') WHERE task_key='PRIVATE-task-51'")
	call(query, 503)
	if h := summary(); h["state"] != "UNAVAILABLE" || len(h["operations"].([]any)) != 0 {
		t.Fatal(h)
	}
}

func TestBrandBusinessOutcomesBatchPG(t *testing.T) {
	app, tx := localOutcomePostgres(t)
	const path = "/admin/brand-business-outcomes?from=2025-01-01&to=2025-01-01"
	const batch = path + "&brand_id=other&brand_id=bad&brand_id=b&brand_id=partial"
	check := func(source bool) {
		t.Helper()
		got := mgRequest(t, app, "GET", batch, "admin", "", nil, 200)
		rows := got["items"].([]any)
		if len(rows) != 4 || got["from"] != "2025-01-01" || got["to"] != "2025-01-01" {
			t.Fatal(got)
		}
		for i, b := range []string{"other", "bad", "b", "partial"} {
			row := rows[i].(map[string]any)
			state := "NOT_CONNECTED"
			if source && b == "b" {
				state = "AVAILABLE"
			}
			if source && b == "bad" {
				state = "UNAVAILABLE"
			}
			if row["brand_id"] != b || row["state"] != state || len(row) != 7 {
				t.Fatal(row)
			}
			for _, key := range []string{"total", "completed", "failed", "unknown", "confirmed_terminal_count"} {
				v, ok := row[key]
				if !ok || state == "AVAILABLE" && v != float64(0) || state != "AVAILABLE" && v != nil {
					t.Fatal(row)
				}
			}
		}
	}
	check(false)
	app.Config.BusinessOutcomesView = true
	mgRequest(t, app, "GET", batch, "user", "", nil, 403)
	mgRequest(t, app, "GET", batch, "", "", nil, 401)
	for _, suffix := range []string{"", "&brand_id=", "&brand_id=b&brand_id=b", "&brand_id=b&to=2025-01-01", "&brand_id=b&extra=b"} {
		mgRequest(t, app, "GET", path+suffix, "admin", "", nil, 422)
	}
	many := path
	for i := 0; i < 101; i++ {
		many += fmt.Sprintf("&brand_id=b%d", i)
	}
	mgRequest(t, app, "GET", many, "admin", "", nil, 422)
	exec := func(s string) {
		t.Helper()
		if err := tx.Exec(s).Error; err != nil {
			t.Fatal(err)
		}
	}
	mgRequest(t, app, "GET", batch, "admin", "", nil, 503)
	exec("CREATE TABLE synthetic_batch(from_date DATE,to_date DATE,brand_scope TEXT,module_scope TEXT,total BIGINT,completed BIGINT,pending BIGINT,failed BIGINT,unknown BIGINT,confirmed_terminal_count BIGINT)")
	exec("CREATE VIEW public.ops_business_outcome_snapshots AS SELECT * FROM synthetic_batch")
	exec(`INSERT INTO synthetic_batch VALUES ('2025-01-01','2025-01-01','','ALL',80,20,0,2,1,30),('2025-01-01','2025-01-02','other','ALL',1,1,0,0,0,1),('2025-01-01','2025-01-01','partial','P1',4,2,0,0,0,2),('2025-01-01','2025-01-01','bad','ALL',4,2,0,0,0,2),('2025-01-01','2025-01-01','bad','P4',NULL,0,0,0,0,0),('2025-01-01','2025-01-01','b','ALL',0,0,0,0,0,0)`)
	check(true)
	exec("UPDATE synthetic_batch SET total=9 WHERE brand_scope='bad' AND module_scope='P4'")
	check(true)
	exec("UPDATE synthetic_batch SET total=0,module_scope='ALL' WHERE brand_scope='bad' AND module_scope='P4'")
	check(true)
}

func TestOutcomeApplicationScopePG(t *testing.T) {
	app, tx := localOutcomePostgres(t)
	app.Config.BusinessOutcomesView = true
	exec := func(query string) {
		t.Helper()
		if err := tx.Exec(query).Error; err != nil {
			t.Fatal(err)
		}
	}
	exec("CREATE TABLE synthetic_apps(from_date DATE,to_date DATE,brand_scope TEXT,module_scope TEXT,total BIGINT,completed BIGINT,pending BIGINT,failed BIGINT,unknown BIGINT,confirmed_terminal_count BIGINT)")
	exec("INSERT INTO synthetic_apps VALUES ('2025-01-01','2025-01-01','b','ALL',5,0,0,0,0,0)")
	exec("CREATE VIEW public.ops_business_outcome_snapshots AS SELECT * FROM synthetic_apps")
	check := func(suffix, scope string, total, domain any) {
		t.Helper()
		const q = "?from=2025-01-01&to=2025-01-01&brand_id=b"
		for _, path := range []string{"/admin/business-outcomes", "/admin/brand-business-outcomes"} {
			got := mgRequest(t, app, "GET", path+q+suffix, "admin", "", nil, 200)
			if got["application_id"] != scope {
				t.Fatal(path, got)
			}
			var row map[string]any
			if path == "/admin/business-outcomes" {
				row = got["totals"].(map[string]any)
				if got["domains"].([]any)[0].(map[string]any)["total"] != domain {
					t.Fatal(got)
				}
			} else {
				row = got["items"].([]any)[0].(map[string]any)
			}
			if row["total"] != total || (row["state"] == "AVAILABLE") != (total != nil) {
				t.Fatal(path, got)
			}
		}
	}
	check("", "", float64(5), nil)
	check("&application_id=a", "a", nil, nil)
	exec("ALTER TABLE synthetic_apps ADD COLUMN application_scope TEXT")
	exec("CREATE OR REPLACE VIEW public.ops_business_outcome_snapshots AS SELECT * FROM synthetic_apps")
	check("", "", nil, nil)
	exec("UPDATE synthetic_apps SET application_scope=''")
	exec("INSERT INTO synthetic_apps VALUES ('2025-01-01','2025-01-01','b','ALL',2,0,0,0,0,0,'a'),('2025-01-01','2025-01-01','b','P1',1,0,0,0,0,0,'a'),('2025-01-01','2025-01-01','b','P1',0,0,0,0,0,0,'partial'),('2025-01-01','2025-01-01','b','ALL',99,0,0,0,0,0,NULL)")
	check("&application_id=", "", float64(5), nil)
	check("&application_id=a", "a", float64(2), float64(1))
	check("&application_id=partial", "partial", nil, float64(0))
}
