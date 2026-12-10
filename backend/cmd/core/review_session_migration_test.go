package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"testing"

	"github.com/srinnnn/ops-core/internal/core"
)

func reviewMigrationFixture(t *testing.T) (core.Config, string, string) {
	t.Helper()
	logs := commandLogConfig(t)
	c := core.Config{Mode: "test", DatabaseDriver: "sqlite", DatabaseDSN: filepath.Join(t.TempDir(), "review.db"), Logging: &logs}
	path := filepath.Join(t.TempDir(), "config.json")
	raw, err := json.Marshal(c)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, raw, 0600); err != nil {
		t.Fatal(err)
	}
	fp, err := core.DatabaseFingerprint(c)
	if err != nil {
		t.Fatal(err)
	}
	return c, path, fp
}

func TestReviewSessionMigrationCLIRejectsUnconfirmedTargetBeforeDatabaseAccess(t *testing.T) {
	for _, tc := range []struct{ name, fingerprint, code string }{
		{"missing", "", "REVIEW_SESSION_DATABASE_CONFIRMATION_REQUIRED"},
		{"different", "different-target", "REVIEW_SESSION_DATABASE_MISMATCH"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c, path, _ := reviewMigrationFixture(t)
			args := []string{"-command", "migrate-review-sessions", "-config", path}
			if tc.fingerprint != "" {
				args = append(args, "-expected-database-fingerprint", tc.fingerprint)
			}
			if err := run(args); err == nil || err.Error() != tc.code {
				t.Fatal("unexpected target confirmation result", err)
			}
			if _, err := os.Stat(c.DatabaseDSN); !os.IsNotExist(err) {
				t.Fatal("unconfirmed target opened the database", err)
			}
		})
	}
}

func TestReviewSessionMigrationCLIOnlyInstalls0012AndPreservesExistingData(t *testing.T) {
	c, path, fp := reviewMigrationFixture(t)
	db, err := core.OpenDB(c, &core.MemoryVault{})
	if err != nil {
		t.Fatal(err)
	}
	pool, _ := db.DB()
	t.Cleanup(func() { pool.Close() })
	if err := core.Migrate(db); err != nil {
		t.Fatal(err)
	}
	args := []string{"-command", "migrate-review-sessions", "-config", path, "-expected-database-fingerprint", fp}
	if err := run(args); err == nil || err.Error() != "REVIEW_SESSION_MIGRATION_FAILED" {
		t.Fatal("missing 0010 was not rejected", err)
	}
	if db.Migrator().HasTable("p4_review_session_grants") {
		t.Fatal("missing prerequisite created review table")
	}
	if err := core.MigrateTaskBindings(db); err != nil {
		t.Fatal(err)
	}
	if err := core.MigrateTaskWorkspaces(db); err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&core.Employee{ID: "synthetic-retained", Name: "Synthetic", Status: "ACTIVE"}).Error; err != nil {
		t.Fatal(err)
	}
	before, err := db.Migrator().GetTables()
	if err != nil {
		t.Fatal(err)
	}
	var beforeLedger []core.SchemaMigration
	if err := db.Order("version").Find(&beforeLedger).Error; err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		if err := run(args); err != nil {
			t.Fatal("targeted migration failed", err)
		}
	}
	after, err := db.Migrator().GetTables()
	if err != nil {
		t.Fatal(err)
	}
	expectedTables := append(slices.Clone(before), "p4_review_session_grants")
	slices.Sort(expectedTables)
	slices.Sort(after)
	if !reflect.DeepEqual(after, expectedTables) {
		t.Fatal("targeted migration changed unrelated tables", after, expectedTables)
	}
	var afterLedger []core.SchemaMigration
	if err := db.Order("version").Find(&afterLedger).Error; err != nil {
		t.Fatal(err)
	}
	var retained []core.SchemaMigration
	newEntries := 0
	for _, entry := range afterLedger {
		if entry.Version == "0012_p4_review_sessions" {
			newEntries++
		} else {
			retained = append(retained, entry)
		}
	}
	if newEntries != 1 || !reflect.DeepEqual(retained, beforeLedger) {
		t.Fatal("targeted migration changed prior ledger or duplicated 0012")
	}
	var count int64
	if err := db.Table("employees").Where("id = ? AND name = ? AND status = ? AND superadmin = ?", "synthetic-retained", "Synthetic", "ACTIVE", false).Count(&count).Error; err != nil || count != 1 {
		t.Fatal("existing employee changed", count, err)
	}
	for _, name := range []string{"ux_review_session_credential", "ix_review_session_expiry"} {
		if !db.Migrator().HasIndex("p4_review_session_grants", name) {
			t.Fatal("review session index missing", name)
		}
	}
	if _, err := core.NewApp(c, db, &core.MemoryVault{}, &core.SyntheticIdentity{}); err != nil {
		t.Fatal("original base configuration cannot run after additive migration", err)
	}
}
