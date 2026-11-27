package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/srinnnn/ops-core/internal/core"
)

func TestFileInventoryRejectsRemoteTargetBeforeOpeningDatabase(t *testing.T) {
	for _, config := range []core.Config{
		{DatabaseDriver: "mysql", DatabaseDSN: "fixture@tcp(example.invalid:3306)/ops_core_test_inventory"},
		{DatabaseDriver: "postgres", DatabaseDSN: "postgres://fixture@example.invalid:5432/ops_core_test_inventory?sslmode=require"},
	} {
		t.Run(config.DatabaseDriver, func(t *testing.T) {
			config.Mode = "test"
			config.EnableLocal = true
			config.StorageRoot = t.TempDir()
			// Keep the credential reference unset so a regression cannot reach
			// the vault or network. The exact code distinguishes the preflight
			// refusal from OpenDB's general DATABASE_UNAVAILABLE result.
			body, err := json.Marshal(config)
			if err != nil {
				t.Fatal(err)
			}
			path := filepath.Join(t.TempDir(), "inventory.json")
			if err := os.WriteFile(path, body, 0600); err != nil {
				t.Fatal(err)
			}
			err = run([]string{"-command", "inspect-local-files", "-config", path})
			if err == nil || err.Error() != "FILE_INVENTORY_ISOLATED_TARGET_REQUIRED" {
				t.Fatalf("unexpected inventory preflight result: %v", err)
			}
		})
	}
}
