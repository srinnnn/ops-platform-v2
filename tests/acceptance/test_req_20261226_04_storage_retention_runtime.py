"""Locked acceptance tests for REQ-20261226-04: storage retention runtime migration, auto-prune & base source renewal."""
from __future__ import annotations

from pathlib import Path
import shutil
import subprocess
import unittest

REPO_ROOT = Path(__file__).resolve().parents[2]
BACKEND_DIR = REPO_ROOT / "backend"
CMD_CORE_DIR = BACKEND_DIR / "cmd" / "core"

GO_ACCEPTANCE_TEST = r'''package main

import (
	"context"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/srinnnn/ops-core/internal/core"
	"gorm.io/gorm"
)

func TestREQ2026122604RuntimeRetentionConfigAndValidation(t *testing.T) {
	baseCfg := core.Config{}

	// Default: auto prune disabled, 3d/180d/86400s
	p, err := effectiveRuntimeStorageRetention(baseCfg, func(string) string { return "" })
	if err != nil {
		t.Fatalf("unexpected default error: %v", err)
	}
	if p.AutoPruneEnabled || p.DraftTTLDays != 3 || p.DetailAndFileTTLDays != 180 || p.AutoPruneIntervalSeconds != 86400 {
		t.Fatalf("unexpected default policy: %+v", p)
	}

	// Env enables auto prune & custom interval
	env := map[string]string{
		"OPS_CORE_STORAGE_RETENTION_AUTO_PRUNE":       "true",
		"OPS_CORE_STORAGE_RETENTION_INTERVAL_SECONDS": "300",
	}
	p, err = effectiveRuntimeStorageRetention(baseCfg, func(k string) string { return env[k] })
	if err != nil {
		t.Fatalf("unexpected env override error: %v", err)
	}
	if !p.AutoPruneEnabled || p.AutoPruneIntervalSeconds != 300 {
		t.Fatalf("expected auto prune enabled at 300s, got %+v", p)
	}

	// Env explicitly disables auto prune even if config enabled it
	cfgOn := core.Config{StorageRetention: &core.StorageRetentionConfig{AutoPruneEnabled: true, AutoPruneIntervalSeconds: 600}}
	p, err = effectiveRuntimeStorageRetention(cfgOn, func(k string) string {
		if k == "OPS_CORE_STORAGE_RETENTION_AUTO_PRUNE" {
			return "false"
		}
		return ""
	})
	if err != nil || p.AutoPruneEnabled {
		t.Fatalf("expected explicit false to disable auto prune, got p=%+v err=%v", p, err)
	}

	// Invalid auto-prune values or too-short intervals must fail closed
	for _, bad := range []map[string]string{
		{"OPS_CORE_STORAGE_RETENTION_AUTO_PRUNE": "yes"},
		{"OPS_CORE_STORAGE_RETENTION_AUTO_PRUNE": "1"},
		{"OPS_CORE_STORAGE_RETENTION_AUTO_PRUNE": "TRUE"},
		{"OPS_CORE_STORAGE_RETENTION_AUTO_PRUNE": "true", "OPS_CORE_STORAGE_RETENTION_INTERVAL_SECONDS": "59"},
		{"OPS_CORE_STORAGE_RETENTION_AUTO_PRUNE": "true", "OPS_CORE_STORAGE_RETENTION_INTERVAL_SECONDS": "abc"},
	} {
		if _, err := effectiveRuntimeStorageRetention(baseCfg, func(k string) string { return bad[k] }); err == nil {
			t.Fatalf("expected error for invalid env %v", bad)
		}
	}
}

func TestREQ2026122604MigrationStatusAndWorkerLifecycle(t *testing.T) {
	c, _, _ := reviewMigrationFixture(t)
	c.StorageRetention = &core.StorageRetentionConfig{
		DraftTTLDays:             3,
		DetailAndFileTTLDays:     180,
		BatchLimit:               50,
		AutoPruneEnabled:         true,
		AutoPruneIntervalSeconds: 60,
	}
	vault := &core.MemoryVault{}
	db, err := core.OpenDB(c, vault)
	if err != nil {
		t.Fatal(err)
	}
	if sqlDB, err := db.DB(); err == nil {
		defer sqlDB.Close()
	}
	for _, migrate := range []func(*gorm.DB) error{core.Migrate, core.MigrateTaskBindings, core.MigrateTaskWorkspaces} {
		if err := migrate(db); err != nil {
			t.Fatal(err)
		}
	}

	// Before migration: StorageRetentionInstalled must be false
	installed, err := core.StorageRetentionInstalled(db)
	if err != nil || installed {
		t.Fatalf("expected not installed before migration, got installed=%v err=%v", installed, err)
	}

	// Worker running before migration must skip safely without panic or failure
	a, err := core.NewApp(c, db, vault, nil)
	if err != nil {
		t.Fatal(err)
	}
	var failures atomic.Int32
	a.OnMaintenanceFailure = func(core.MaintenanceFailure) { failures.Add(1) }

	ctx1, cancel1 := context.WithCancel(context.Background())
	policy, err := effectiveRuntimeStorageRetention(c, func(string) string { return "" })
	if err != nil {
		t.Fatal(err)
	}
	done1 := startStorageRetentionWorkerWithTiming(ctx1, a, policy, 10*time.Millisecond, 25*time.Millisecond)
	time.Sleep(80 * time.Millisecond)
	cancel1()
	<-done1
	if failures.Load() != 0 {
		t.Fatalf("worker before migration must skip cleanly, got %d failures", failures.Load())
	}

	// Apply migration with status: first call returns applied=true, second call idempotent applied=false
	applied, err := core.MigrateStorageRetentionWithStatus(db)
	if err != nil || !applied {
		t.Fatalf("expected first migration applied=true, got applied=%v err=%v", applied, err)
	}
	applied2, err := core.MigrateStorageRetentionWithStatus(db)
	if err != nil || applied2 {
		t.Fatalf("expected second migration applied=false, got applied=%v err=%v", applied2, err)
	}
	installed, err = core.StorageRetentionInstalled(db)
	if err != nil || !installed {
		t.Fatalf("expected installed=true after migration, got installed=%v err=%v", installed, err)
	}

	// Worker running after migration must execute prune sweeps cleanly with 0 failures
	ctx2, cancel2 := context.WithCancel(context.Background())
	done2 := startStorageRetentionWorkerWithTiming(ctx2, a, policy, 10*time.Millisecond, 25*time.Millisecond)
	time.Sleep(80 * time.Millisecond)
	cancel2()
	<-done2
	if failures.Load() != 0 {
		t.Fatalf("worker after migration had %d unexpected failures", failures.Load())
	}

	// Verify baseSourceRenew conflict validation rejects combining with renewal
	r := beeReleaseStartup{
		baseSourceRenew: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa@" + strings.Repeat("b", 64) + "@" + time.Now().Add(10*time.Minute).UTC().Format(time.RFC3339) + "|" + strings.Repeat("c", 40),
		renewal:         "window|prev",
	}
	if err := r.validateBaseAutomaticRelease("", "", c); err == nil {
		t.Fatalf("expected conflict error when combining baseSourceRenew and renewal")
	}
}
'''


class TestREQ2026122604StorageRetentionRuntime(unittest.TestCase):
    def test_locked_go_storage_retention_runtime_default_and_baseplatform(self) -> None:
        go = shutil.which("go")
        if not go:
            self.skipTest("go toolchain not available")
        temp_test = CMD_CORE_DIR / "acceptance_req_20261226_04_test.go"
        temp_test.write_text(GO_ACCEPTANCE_TEST, encoding="utf-8")
        try:
            for extra_args in ([], ["-tags=baseplatform"]):
                cmd = [
                    go,
                    "test",
                    *extra_args,
                    "-count=1",
                    "-v",
                    "-run",
                    "TestREQ2026122604",
                    "./cmd/core",
                ]
                proc = subprocess.run(
                    cmd,
                    cwd=str(BACKEND_DIR),
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    timeout=180,
                )
                if proc.returncode != 0:
                    self.fail(
                        f"Locked REQ-20261226-04 Go acceptance test failed ({extra_args}, exit {proc.returncode}):\n"
                        f"STDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
                    )
        finally:
            temp_test.unlink(missing_ok=True)


if __name__ == "__main__":
    unittest.main()
