package core

import (
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"gorm.io/driver/mysql"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

func TestRevisionCASPreventsLostUpdateAndResurrection(t *testing.T) {
	a := testApp(t)
	if err := saveRevision(a.DB, &Employee{Revision: 2}); err == nil {
		t.Fatal("missing primary key accepted")
	}
	if err := saveRevision(a.DB, &AccountLock{AccountRef: "synthetic-account"}); err == nil {
		t.Fatal("non-versioned model accepted")
	}
	var original Employee
	if err := a.DB.First(&original, "id = ?", "user").Error; err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	results := make(chan error, 8)
	for range 8 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			copy := original
			copy.Name, copy.Revision = "synthetic-updated", 2
			results <- a.DB.Transaction(func(tx *gorm.DB) error { return saveRevision(tx, &copy) })
		}()
	}
	wg.Wait()
	close(results)
	winners, conflicts := 0, 0
	for err := range results {
		if err == nil {
			winners++
			continue
		}
		var api *APIError
		if !errors.As(err, &api) || api.Code != "REVISION_CONFLICT" || api.Status != 409 {
			t.Fatal("unexpected CAS error", err)
		}
		conflicts++
	}
	if winners != 1 || conflicts != 7 {
		t.Fatal("stale write accepted", winners, conflicts)
	}
	if err := a.DB.Delete(&original).Error; err != nil {
		t.Fatal(err)
	}
	original.Revision = 3
	if err := saveRevision(a.DB, &original); err == nil {
		t.Fatal("deleted row resurrected")
	}
	var count int64
	if err := a.DB.Model(&Employee{}).Where("id = ?", original.ID).Count(&count).Error; err != nil || count != 0 {
		t.Fatal("deleted row inserted", count, err)
	}
}

func TestRevisionCASPreservesZeroNullJSONAndRollback(t *testing.T) {
	a := testApp(t)
	row := Resource{ID: "synthetic-revision", Kind: "SERVER_WORKER", State: "READY", Capabilities: []string{"cap-a"}, Revision: 1}
	stamp := time.Date(2026, 11, 10, 1, 2, 3, 123456000, time.UTC)
	row.LastHeartbeat = &stamp
	if err := a.DB.Create(&row).Error; err != nil {
		t.Fatal(err)
	}
	row.LastHeartbeat, row.Capabilities, row.State, row.Revision = nil, []string{}, "", 2
	if err := saveRevision(a.DB, &row); err != nil {
		t.Fatal(err)
	}
	var stored Resource
	if err := a.DB.First(&stored, "id = ?", row.ID).Error; err != nil || stored.LastHeartbeat != nil || stored.State != "" || len(stored.Capabilities) != 0 || stored.Revision != 2 {
		t.Fatal("zero/null/JSON not retained", stored, err)
	}
	rollback := errors.New("synthetic-rollback")
	if err := a.DB.Transaction(func(tx *gorm.DB) error {
		row.State, row.LastHeartbeat, row.Revision = "READY", &stamp, 3
		if err := saveRevision(tx, &row); err != nil {
			return err
		}
		return rollback
	}); !errors.Is(err, rollback) {
		t.Fatal(err)
	}
	stored = Resource{}
	if err := a.DB.First(&stored, "id = ?", row.ID).Error; err != nil || stored.LastHeartbeat != nil || stored.Revision != 2 {
		t.Fatal("transaction rollback lost", stored, err)
	}
	if err := saveRevision(a.DB, &row); err != nil {
		t.Fatal(err)
	}
	stored = Resource{}
	if err := a.DB.First(&stored, "id = ?", row.ID).Error; err != nil || stored.LastHeartbeat == nil || !stored.LastHeartbeat.Equal(stamp) {
		t.Fatal("synthetic timestamp roundtrip", stored, err)
	}
	member := BrandMembership{EmployeeID: "user", BrandID: "synthetic-brand", Active: true, Revision: 1, Epoch: 1}
	if err := a.DB.Create(&member).Error; err != nil {
		t.Fatal(err)
	}
	member.Active, member.Revision = false, 2
	if err := saveRevision(a.DB, &member); err != nil {
		t.Fatal(err)
	}
	var got BrandMembership
	if err := a.DB.First(&got, "employee_id = ? AND brand_id = ?", member.EmployeeID, member.BrandID).Error; err != nil || got.Active || got.Revision != 2 {
		t.Fatal("composite key or false value lost", got, err)
	}
}

// These are SQL-generation checks only. The connection pool is SQLite and no
// MySQL/PostgreSQL operation is executed; real-engine behavior remains separate.
func TestDatabaseDialectsGenerateQuotedCASAndConflictSQL(t *testing.T) {
	a := testApp(t)
	pool, err := a.DB.DB()
	if err != nil {
		t.Fatal(err)
	}
	for _, engine := range []string{"mysql", "postgres"} {
		t.Run(engine, func(t *testing.T) {
			var dial gorm.Dialector
			quote, bind, conflict := "`", "?", "ON DUPLICATE KEY UPDATE"
			if engine == "mysql" {
				dial = mysql.New(mysql.Config{Conn: pool, SkipInitializeWithVersion: true})
			} else {
				dial = postgres.New(postgres.Config{Conn: pool, PreferSimpleProtocol: true, WithoutReturning: true})
				quote, bind, conflict = "\"", "$1", "ON CONFLICT"
			}
			db, err := gorm.Open(dial, &gorm.Config{DryRun: true, DisableAutomaticPing: true, SkipDefaultTransaction: true})
			if err != nil {
				t.Fatal(err)
			}
			var sql string
			if err := db.Callback().Update().After("gorm:update").Register("test:capture_cas", func(tx *gorm.DB) { sql = tx.Statement.SQL.String() }); err != nil {
				t.Fatal(err)
			}
			row := BrandMembership{EmployeeID: "user", BrandID: "synthetic-brand", Revision: 2, Active: false, Epoch: 1}
			_ = saveRevision(db, &row) // DryRun reports zero rows, as no UPDATE is executed.
			where := strings.SplitN(sql, " WHERE ", 2)
			if len(where) != 2 || !strings.HasPrefix(sql, "UPDATE ") || !strings.Contains(where[1], quote+"revision"+quote+" = ") || !strings.Contains(where[1], quote+"employee_id"+quote) || !strings.Contains(where[1], quote+"brand_id"+quote) || !strings.Contains(sql, bind) || strings.Contains(sql, "INSERT") {
				t.Fatal("CAS SQL not portable", sql)
			}
			created := db.Clauses(clause.OnConflict{Columns: []clause.Column{{Name: "key_hash"}}, DoNothing: true}).Create(&IdempotencyRecord{KeyHash: "synthetic-key", Owner: "synthetic-owner", Response: "null"})
			if created.Error != nil || !strings.Contains(created.Statement.SQL.String(), conflict) || !strings.Contains(created.Statement.SQL.String(), quote+"key_hash"+quote) {
				t.Fatal("conflict SQL not adapted", created.Error, created.Statement.SQL.String())
			}
		})
	}
}

func TestPortableMySQLTextCapacityAndPrecision(t *testing.T) {
	a := testApp(t)
	pool, _ := a.DB.DB()
	precision := 6
	dial := portableMySQL{mysql.New(mysql.Config{Conn: pool, SkipInitializeWithVersion: true, DefaultDatetimePrecision: &precision})}
	db, err := gorm.Open(dial, &gorm.Config{DisableAutomaticPing: true, DryRun: true, SkipDefaultTransaction: true})
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		model       any
		field, want string
	}{{&HASecret{}, "Ciphertext", "longtext"}, {&IdempotencyRecord{}, "Response", "longtext"}, {&Role{}, "Permissions", "longtext"}, {&Resource{}, "LastHeartbeat", "datetime(6)"}} {
		st := &gorm.Statement{DB: db}
		if err := st.Parse(tc.model); err != nil {
			t.Fatal(err)
		}
		got := db.Migrator().FullDataTypeOf(st.Schema.LookUpField(tc.field)).SQL
		if !strings.Contains(got, tc.want) {
			t.Fatal("portable storage type mismatch", tc.field, got)
		}
	}
}
