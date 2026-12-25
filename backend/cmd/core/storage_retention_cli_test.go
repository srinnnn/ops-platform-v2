package main

import (
	"encoding/json"
	"os"
	"testing"

	"github.com/srinnnn/ops-core/internal/core"
	"gorm.io/gorm"
)

func TestStorageRetentionCLIInvalidConfig(t *testing.T) {
	c, path, _ := reviewMigrationFixture(t)
	c.StorageRetention = &core.StorageRetentionConfig{DraftTTLDays: -1}
	data, err := json.Marshal(c)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	for _, args := range [][]string{{"serve"}, {"prune-storage-retention", "--dry-run"}} {
		err := run(append([]string{"--config", path, "--command"}, args...))
		if stderrCode(err) != "STORAGE_RETENTION_CONFIG_INVALID" {
			t.Fatalf("%v: %v", args, err)
		}
	}
}

func TestStorageRetentionCLI(t *testing.T) {
	c, path, fp := reviewMigrationFixture(t)
	for _, tc := range []struct {
		args []string
		code string
	}{
		{nil, "STORAGE_RETENTION_MODE_REQUIRED"},
		{[]string{"--execute"}, "STORAGE_RETENTION_MODE_REQUIRED"},
		{[]string{"--dry-run", "--execute", "--expected-database-fingerprint", fp}, "STORAGE_RETENTION_MODE_REQUIRED"},
		{[]string{"--execute", "--expected-database-fingerprint", "other"}, "STORAGE_RETENTION_DATABASE_MISMATCH"},
		{[]string{"--command", "migrate-storage-retention", "--dry-run"}, "COMMAND_INVALID"},
	} {
		args := append([]string{"--config", path, "--command", "prune-storage-retention"}, tc.args...)
		if err := run(args); err == nil || err.Error() != tc.code {
			t.Fatalf("%v got %v", args, err)
		}
	}
	if _, err := os.Stat(c.DatabaseDSN); !os.IsNotExist(err) {
		t.Fatal("opened unconfirmed database")
	}
	db, err := core.OpenDB(c, &core.MemoryVault{})
	if err != nil {
		t.Fatal(err)
	}
	pool, _ := db.DB()
	defer pool.Close()
	for _, migrate := range []func(*gorm.DB) error{core.Migrate, core.MigrateTaskBindings, core.MigrateTaskWorkspaces} {
		if err := migrate(db); err != nil {
			t.Fatal(err)
		}
	}
	if err := run([]string{"--config", path, "--command", "migrate-storage-retention"}); err != nil {
		t.Fatal(err)
	}
	for _, mode := range [][]string{{"--dry-run"}, {"--execute", "--expected-database-fingerprint", fp}} {
		out, err := os.CreateTemp(t.TempDir(), "report")
		if err != nil {
			t.Fatal(err)
		}
		defer out.Close()
		original := os.Stdout
		os.Stdout = out
		err = run(append([]string{"--config", path, "--command", "prune-storage-retention"}, mode...))
		os.Stdout = original
		if err != nil {
			t.Fatal(err)
		}
		if _, err := out.Seek(0, 0); err != nil {
			t.Fatal(err)
		}
		var report core.StorageRetentionReport
		if err := json.NewDecoder(out).Decode(&report); err != nil || report.DryRun != (mode[0] == "--dry-run") || report.DetailAndFileTTLDays != 180 {
			t.Fatal(report, err)
		}
	}
}
