//go:build baseplatform

package core

import (
	"bytes"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"strconv"
	"sync"
	"testing"
	"time"

	"gorm.io/driver/postgres"
	"gorm.io/gorm"
)

// Only copy synthetic SQLite fixtures to a new schema in the dedicated loopback database.
func dispatchPGFixture(t *testing.T, a *App, name string) {
	t.Helper()
	raw := os.Getenv("OPS_DISPATCH_PG_PORT")
	if raw == "" {
		t.Skip("requires isolated local PostgreSQL via OPS_DISPATCH_PG_PORT")
	}
	port, err := strconv.Atoi(raw)
	if err != nil || port < 1024 || port > 65535 || (name != "queue" && name != "recovery") || a.DB.Dialector.Name() != "sqlite" {
		t.Fatal("invalid local dispatch fixture")
	}
	schema := "dispatch_" + newID()
	dsn := fmt.Sprintf("postgres://dispatch_fixture@127.0.0.1:%d/ops_core_test_dispatch_%s?sslmode=disable&search_path=%s&application_name=%s&statement_timeout=15000", port, name, schema, schema)
	db, err := gorm.Open(postgres.Open(dsn))
	recoveryOK(t, err)
	pool, err := db.DB()
	recoveryOK(t, err)
	t.Cleanup(func() { pool.Close() })
	recoveryOK(t, db.Exec("CREATE SCHEMA "+schema).Error)
	t.Cleanup(func() {
		if err := db.Exec("DROP SCHEMA " + schema + " CASCADE").Error; err != nil {
			t.Error(err)
		}
	})
	for _, migrate := range []func(*gorm.DB) error{Migrate, MigrateTaskBindings, MigrateTaskWorkspaces, MigrateReviewSessions, MigrateEmployeeDeviceBindings, MigrateTaskNotifications} {
		recoveryOK(t, migrate(db))
	}
	for _, model := range append(modelList(), &serviceTaskBinding{}, &serviceTaskWorkspace{}, &reviewSessionGrant{}, &employeeDeviceBinding{}, &TaskNotification{}) {
		if !a.DB.Migrator().HasTable(model) {
			continue
		}
		rows := reflect.New(reflect.SliceOf(reflect.TypeOf(model).Elem()))
		recoveryOK(t, a.DB.Find(rows.Interface()).Error)
		if rows.Elem().Len() != 0 {
			recoveryOK(t, db.Create(rows.Interface()).Error)
		}
	}
	a.DB = db
	a.Config.DatabaseDriver = "postgres"
}

func TestDispatchRecoveryPostgres(t *testing.T) {
	if os.Getenv("OPS_DISPATCH_PG_PORT") == "" {
		t.Skip("requires isolated local PostgreSQL")
	}
	f := newRecoveryFixture(t, "11111111111111111111111111111111")
	dispatchPGFixture(t, f.a, "recovery")
	db := f.a.DB
	second := portableTestProof(t)
	recoveryOK(t, db.Create(&Employee{ID: "second", Name: "Synthetic second admin", Status: "ACTIVE", Superadmin: true, Revision: 1}).Error)
	recoveryOK(t, db.Create(&LoginSession{SessionHash: textHash(second), CSRFHash: textHash("fixture-csrf"), EmployeeID: "second", Active: true, ExpiresAt: now().Add(time.Hour)}).Error)
	sessions := [2]string{f.admin, second}
	bodies := [2]map[string]any{f.body, copyMap(f.body)}
	bodies[1]["idempotency_key"] = newID()
	f.check(t, false)
	if f.send(t, "GET", f.path, f.admin, "", nil, 200)["eligible"] != true {
		t.Fatal("fixture not eligible")
	}
	// Hold the assignment until both independent administrator transactions are waiting in PostgreSQL.
	blocker := db.Begin()
	recoveryOK(t, blocker.Error)
	defer blocker.Rollback()
	var held AccountLock
	recoveryOK(t, lock(blocker).Take(&held, "account_ref = ?", f.ex.AccountRef).Error)
	var codes [2]int
	var wg sync.WaitGroup
	for i := range sessions {
		req := httptest.NewRequest("POST", "/api/core/v1"+f.path, bytes.NewReader(mustJSON(bodies[i]))).WithContext(t.Context())
		req.AddCookie(&http.Cookie{Name: sessionCookie, Value: sessions[i]})
		req.AddCookie(&http.Cookie{Name: csrfCookie, Value: "fixture-csrf"})
		req.Header.Set("Origin", f.a.Config.PublicOrigin)
		req.Header.Set("X-CSRF-Token", "fixture-csrf")
		wg.Go(func() {
			w := httptest.NewRecorder()
			f.a.ServeHTTP(w, req)
			codes[i] = w.Code
		})
	}
	deadline := time.Now().Add(5 * time.Second)
	var waiting int
	var waitErr error
	for time.Now().Before(deadline) {
		waitErr = db.Raw("SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND application_name=current_setting('application_name') AND wait_event_type='Lock'").Scan(&waiting).Error
		if waitErr != nil || waiting == 2 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	released := blocker.Rollback().Error
	wg.Wait()
	recoveryOK(t, released)
	recoveryOK(t, waitErr)
	if waiting != 2 || !((codes[0] == 200 && codes[1] == 409) || (codes[0] == 409 && codes[1] == 200)) {
		t.Fatal("waiting, responses", waiting, codes)
	}
	winner := 0
	if codes[1] == 200 {
		winner = 1
	}
	replay := f.send(t, "POST", f.path, sessions[winner], "", bodies[winner], 200)
	if replay["released"] != true || replay["revision"] != float64(f.ex.Revision+1) {
		t.Fatal("idempotent replay lost receipt")
	}
	f.check(t, true)
	var audits int64
	recoveryOK(t, db.Model(&AuditEvent{}).Where("action = ?", "automation.review_recovery.release").Count(&audits).Error)
	if audits != 1 || f.proof.calls != 1 {
		t.Fatal("duplicate release", audits, f.proof.calls)
	}
	var auditRow AuditEvent
	recoveryOK(t, db.Take(&auditRow, "action = ?", "automation.review_recovery.release").Error)
	if auditRow.ActorID != [2]string{"admin", "second"}[winner] {
		t.Fatal("wrong administrator recorded")
	}
	t.Log("PG lock waiters", waiting, "HTTP", codes, "replay 200, one proof and audit")
}
