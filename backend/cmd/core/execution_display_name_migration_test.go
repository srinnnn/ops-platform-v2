package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/srinnnn/ops-core/internal/core"
)

func TestExecutionDisplayNameMigrationWithoutFunctionsCLI(t *testing.T) {
	logs := commandLogConfig(t)
	c := core.Config{Mode: "test", DatabaseDriver: "sqlite", DatabaseDSN: filepath.Join(t.TempDir(), "names.db"), Logging: &logs}
	path := filepath.Join(t.TempDir(), "config.json")
	raw, err := json.Marshal(c)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, raw, 0600); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		if err := run([]string{"-command", "migrate", "-config", path}); err != nil {
			t.Fatal(err)
		}
	}
	db, err := core.OpenDB(c, &core.MemoryVault{})
	if err != nil {
		t.Fatal(err)
	}
	pool, _ := db.DB()
	t.Cleanup(func() { pool.Close() })
	var count int64
	if err := db.Model(&core.SchemaMigration{}).Where("version = ?", "0024_execution_display_names").Count(&count).Error; err != nil || count != 1 {
		t.Fatal("independent 0024 migration missing", count, err)
	}
	if db.Migrator().HasTable(&core.TaskNotification{}) {
		t.Fatal("display migration enabled optional notification tables")
	}
}
