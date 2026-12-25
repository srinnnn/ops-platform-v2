package core

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	mysqldriver "github.com/go-sql-driver/mysql"
	"gorm.io/gorm"
	"net"
	"net/url"
	"os"
	"strings"
	"sync"
	"testing"
)

func TestProductionRejectsSyntheticAndSQLite(t *testing.T) {
	c := Config{Mode: "production", DatabaseDriver: "sqlite", DatabaseDSN: "file:test"}
	if c.Validate() == nil {
		t.Fatal("production SQLite accepted")
	}
	c = Config{Mode: "production", DatabaseDriver: "postgres", DatabaseDSN: "postgres://local/db"}
	if _, e := NewApp(c, nil, &MemoryVault{}, nil); e == nil {
		t.Fatal("production memory secrets accepted")
	}
	c = Config{Mode: "test", DatabaseDriver: "unknown", DatabaseDSN: "x"}
	if c.Validate() == nil {
		t.Fatal("unknown database accepted")
	}
	c = Config{Mode: "local", DatabaseDriver: "mysql", DatabaseDSN: "user:secret@tcp(localhost:3306)/db"}
	if _, e := OpenDB(c, &MemoryVault{}); e == nil {
		t.Fatal("inline secret accepted")
	}
	for _, parameter := range []string{"password=plaintext", "Password=plaintext", "passfile=private-file"} {
		c = Config{Mode: "local", DatabaseDriver: "postgres", DatabaseDSN: "postgres://local@127.0.0.1/db?" + parameter}
		if _, e := OpenDB(c, &MemoryVault{}); e == nil || e.Error() != "DATABASE_QUERY_PARAMETER_NOT_APPROVED" {
			t.Fatal("credential query not rejected before connecting", e)
		}
	}
}
func TestMigrationAndCaseSensitiveIdentity(t *testing.T) {
	a := testApp(t)
	if e := Migrate(a.DB); e != nil {
		t.Fatal(e)
	}
	if e := a.DB.Create(&[]Employee{{ID: "CaseID", Name: "甲", Status: "ACTIVE", Revision: 1}, {ID: "caseid", Name: "乙", Status: "ACTIVE", Revision: 1}}).Error; e != nil {
		t.Fatal(e)
	}
	var rows []Employee
	if e := a.DB.Where("id IN ?", []string{"CaseID", "caseid"}).Find(&rows).Error; e != nil || len(rows) != 2 {
		t.Fatal("case semantics lost", e)
	}
}
func TestIdempotencyFailureRollbackAndConcurrentReplay(t *testing.T) {
	a := testApp(t)
	p := Principal{Subject: "admin", Kind: "employee", EmployeeID: "admin"}
	calls := 0
	e := a.DB.Transaction(func(tx *gorm.DB) error {
		_, e := idem(tx, p, "key", "test", map[string]any{"n": 1}, func() (any, error) { return nil, errors.New("synthetic") })
		return e
	})
	if e == nil {
		t.Fatal("failure suppressed")
	}
	var count int64
	a.DB.Model(&IdempotencyRecord{}).Count(&count)
	if count != 0 {
		t.Fatal("failed reservation committed")
	}
	var wg sync.WaitGroup
	errs := make(chan error, 5)
	for range 5 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			errs <- a.DB.Transaction(func(tx *gorm.DB) error {
				out, e := idem(tx, p, "key", "test", map[string]any{"n": 1}, func() (any, error) { calls++; return map[string]any{"ok": true}, nil })
				if e != nil {
					return e
				}
				b, _ := json.Marshal(out)
				if string(b) != `{"ok":true}` {
					return errors.New("wrong cached result")
				}
				return nil
			})
		}()
	}
	wg.Wait()
	close(errs)
	for e := range errs {
		if e != nil {
			t.Fatal(e)
		}
	}
	if calls != 1 {
		t.Fatal("operation repeated", calls)
	}
}
func TestEnvelopeFrozenBytesAndStrictEndAssertions(t *testing.T) {
	h := sha256.Sum256(envelopeBytes)
	if hex.EncodeToString(h[:]) != "f8cf70d6ecf93c8ee5e4183afbe9775c5251e2a1c80e58f2ec3b4d0e353c7374" {
		t.Fatal("frozen Envelope modified")
	}
	published, err := os.ReadFile("../../docs/execution-envelope.schema.json")
	if err != nil || sha256.Sum256(published) != h {
		t.Fatal("embedded and published execution envelopes differ", err)
	}
	b := armBody("brand", "test")
	b["brand_id"] = "brand\n"
	if _, e := parseEnvelope(b, "EXECUTION_REQUEST"); e == nil {
		t.Fatal("trailing newline accepted")
	}
	b = armBody("brand", "test")
	b["issued_at"] = "2026-11-09T00:00:00.123456789Z"
	if _, e := parseEnvelope(b, "EXECUTION_REQUEST"); e == nil {
		t.Fatal("nanoseconds accepted against frozen protocol")
	}
}
func TestLateExecutionEvidenceRemainsDurable(t *testing.T) {
	a, bid, rid, assignment := armAssigned(t)
	eid := assignment["execution_id"].(string)
	old := now().Add(-60e9)
	if e := a.DB.Model(&Execution{}).Where("id = ?", eid).Update("lease_expires_at", old).Error; e != nil {
		t.Fatal(e)
	}
	report := copyMap(assignment)
	report["message_type"] = "EXECUTION_REPORT"
	report["event_id"] = "late"
	report["event_revision"] = 1
	report["status"] = "EXECUTION_COMPLETED"
	report["progress"] = 100
	report["result_ref"] = "late-evidence"
	report["error_code"] = nil
	mgRequest(t, a, "POST", "/automation/executions/"+eid+"/events", rid, "", report, 200)
	var ex Execution
	a.DB.First(&ex, "id = ?", eid)
	if ex.State != "OUTCOME_UNKNOWN" {
		t.Fatal("late result promoted execution")
	}
	var event ResourceEvent
	if e := a.DB.First(&event, "event_id = ?", "late").Error; e != nil {
		t.Fatal(e)
	}
	if mapString(event.Report, "result_ref") != "late-evidence" {
		t.Fatal("late reference discarded")
	}
	var account AccountLock
	a.DB.First(&account, "account_ref = ?", "account")
	if account.ExecutionID != eid {
		t.Fatal("unknown lock released")
	}
	_ = bid
}

func TestRealDatabaseMatrix(t *testing.T) {
	for _, tc := range []struct{ driver, env string }{{"mysql", "OPS_CORE_TEST_MYSQL_CONFIG"}, {"postgres", "OPS_CORE_TEST_POSTGRESQL_CONFIG"}} {
		t.Run(tc.driver, func(t *testing.T) {
			path := os.Getenv(tc.env)
			if path == "" {
				t.Skip("real database NOT_TESTED: " + tc.env + " not configured")
			}
			c, e := LoadConfig(path)
			if e != nil {
				t.Fatal(e)
			}
			if c.DatabaseDriver != tc.driver {
				t.Fatal("driver mismatch")
			}
			var host, name string
			if tc.driver == "mysql" {
				d, e := mysqldriver.ParseDSN(c.DatabaseDSN)
				if e != nil {
					t.Fatal(e)
				}
				host, _, e = net.SplitHostPort(d.Addr)
				if e != nil {
					t.Fatal(e)
				}
				name = d.DBName
			} else {
				u, e := url.Parse(c.DatabaseDSN)
				if e != nil {
					t.Fatal(e)
				}
				host = u.Hostname()
				name = strings.TrimPrefix(u.Path, "/")
			}
			if !contains([]string{"127.0.0.1", "localhost", "::1"}, host) || !strings.HasPrefix(name, "ops_core_test_") {
				t.Fatal("dedicated isolated database required")
			}
			db, e := OpenDB(c, OSVault{})
			if e != nil {
				t.Fatal(e)
			}
			if e = Migrate(db); e != nil {
				t.Fatal(e)
			}
			defer func() { s, _ := db.DB(); _ = s.Close() }()
			if e = db.Transaction(func(tx *gorm.DB) error {
				return tx.Create(&Employee{ID: newID(), Name: "合成测试", Status: "ACTIVE", Revision: 1}).Error
			}); e != nil {
				t.Fatal(e)
			}
		})
	}
}
