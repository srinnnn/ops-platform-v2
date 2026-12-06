package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/srinnnn/ops-core/internal/core"
)

func TestTaskNotificationExplicitMigrationCLI(t *testing.T) {
	logs := commandLogConfig(t)
	c := core.Config{Mode: "test", DatabaseDriver: "sqlite", DatabaseDSN: filepath.Join(t.TempDir(), "notification.db"), Logging: &logs,
		TaskNotifications: &core.TaskNotificationConfig{AppID: "synthetic-app", SecretRef: "synthetic-notification-secret"}}
	config := filepath.Join(t.TempDir(), "config.json")
	body, err := json.Marshal(c)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(config, body, 0600); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		if err := run([]string{"-command", "migrate", "-config", config}); err != nil {
			t.Fatal("explicit CLI migration failed", err)
		}
	}
	vault := &core.MemoryVault{}
	if err := vault.Put(c.TaskNotifications.SecretRef, "synthetic-test-only-secret"); err != nil {
		t.Fatal(err)
	}
	db, err := core.OpenDB(c, vault)
	if err != nil {
		t.Fatal(err)
	}
	pool, _ := db.DB()
	t.Cleanup(func() { pool.Close() })
	for _, version := range []string{"0022_platform_task_notifications", "0023_task_notification_requests", "0024_execution_display_names"} {
		var count int64
		if err := db.Model(&core.SchemaMigration{}).Where("version = ?", version).Count(&count).Error; err != nil || count != 1 {
			t.Fatalf("missing or repeated migration %s: %d %v", version, count, err)
		}
	}
	a, err := core.NewApp(c, db, vault, &core.SyntheticIdentity{})
	if err != nil {
		t.Fatal("startup schema validation rejected CLI migration", err)
	}
	if err := a.ValidateTaskNotificationRuntime(); err != nil {
		t.Fatal("startup notification validation rejected CLI migration", err)
	}
}
