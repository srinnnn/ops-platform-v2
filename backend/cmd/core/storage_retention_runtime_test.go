package main

import (
	"context"
	"io"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/srinnnn/ops-core/internal/core"
	"gorm.io/gorm"
)

func TestStorageRetentionRuntimeConfig(t *testing.T) {
	const enabled = "OPS_CORE_STORAGE_RETENTION_AUTO_PRUNE"
	const interval = "OPS_CORE_STORAGE_RETENTION_INTERVAL_SECONDS"
	c := core.Config{StorageRetention: &core.StorageRetentionConfig{BatchLimit: 7, AutoPruneEnabled: true}}
	for _, tc := range []struct {
		flag, seconds string
		on            bool
		wantSeconds   int
	}{
		{"", "", true, 86400}, {"false", "", false, 86400}, {"true", "60", true, 60},
		{"TRUE", "", false, 0}, {"1", "", false, 0}, {"false", "59", false, 0},
		{"", "-1", false, 0}, {"", "1m", false, 0}, {"true", "9223372037", false, 0},
	} {
		t.Setenv(enabled, tc.flag)
		t.Setenv(interval, tc.seconds)
		p, err := effectiveRuntimeStorageRetention(c, os.Getenv)
		if tc.wantSeconds == 0 {
			if err != startupFailure("STORAGE_RETENTION_CONFIG_INVALID") {
				t.Fatalf("accepted %q / %q: %v", tc.flag, tc.seconds, err)
			}
		} else if err != nil || p.AutoPruneEnabled != tc.on || p.AutoPruneIntervalSeconds != tc.wantSeconds || p.BatchLimit != 7 {
			t.Fatalf("%q / %q: %+v %v", tc.flag, tc.seconds, p, err)
		}
	}
	c.StorageRetention = &core.StorageRetentionConfig{AutoPruneIntervalSeconds: 30}
	t.Setenv(enabled, "true")
	t.Setenv(interval, "")
	if _, err := effectiveRuntimeStorageRetention(c, os.Getenv); err == nil {
		t.Fatal("enabled invalid dormant interval")
	}
}

func retentionRuntimeApp(t *testing.T) *core.App {
	t.Helper()
	c, _, _ := reviewMigrationFixture(t)
	vault := &core.MemoryVault{}
	db, err := core.OpenDB(c, vault)
	if err != nil {
		t.Fatal(err)
	}
	pool, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { pool.Close() })
	pool.SetMaxOpenConns(1)
	for _, migrate := range []func(*gorm.DB) error{core.Migrate, core.MigrateTaskBindings, core.MigrateTaskWorkspaces} {
		if err := migrate(db); err != nil {
			t.Fatal(err)
		}
	}
	a, err := core.NewApp(c, db, vault, nil)
	if err != nil {
		t.Fatal(err)
	}
	return a
}

func retentionReleaseWindow(t *testing.T) (core.Config, string) {
	t.Helper()
	before := sourceCommit
	sourceCommit = strings.Repeat("a", 40)
	t.Cleanup(func() { sourceCommit = before })
	fp := strings.Repeat("b", 64)
	c := core.Config{Mode: "test", DatabaseDriver: "postgres", HA: &core.HAConfig{
		ClusterID: "rsc-1zu-ops-core-sit", DeploymentEnvironment: "sit",
		SourceVersion: sourceCommit, ExpectedDatabaseFingerprint: fp,
	}, SecretProvider: &core.SecretProviderConfig{Type: "bee-env"}}
	return c, sourceCommit + "@" + fp + "@" + time.Now().Add(time.Minute).UTC().Format(time.RFC3339)
}

func TestStorageRetentionReleaseWindow(t *testing.T) {
	c, window := retentionReleaseWindow(t)
	a := retentionRuntimeApp(t)
	expired := window[:strings.LastIndex(window, "@")] + "@" + time.Now().Add(-time.Minute).UTC().Format(time.RFC3339)
	stale := strings.Repeat("d", 40) + window[40:]
	wrong := strings.Replace(window, c.HA.ExpectedDatabaseFingerprint, strings.Repeat("e", 64), 1)
	for _, tc := range []struct {
		marker string
		want   error
	}{
		{expired, nil}, {stale, nil}, {"bad", startupFailure("FIRST_INIT_REQUEST_INVALID")},
		{wrong, startupFailure("FIRST_INIT_TARGET_MISMATCH")},
	} {
		r := beeReleaseStartup{retentionMigrate: tc.marker}
		if err := r.applyStorageRetentionRelease(t.Context(), c, nil, nil); err != tc.want {
			t.Fatalf("migration window %q: %v", tc.marker, err)
		}
		if core.BasePlatformDelivery() {
			r = beeReleaseStartup{baseSourceRenew: tc.marker + "|" + strings.Repeat("c", 40)}
			if err := r.applyStorageRetentionRelease(t.Context(), c, nil, nil); err != tc.want {
				t.Fatalf("source window %q: %v", tc.marker, err)
			}
		}
	}
	t.Setenv("OPS_CORE_STORAGE_RETENTION_MIGRATE", window)
	t.Setenv("OPS_CORE_BASE_SOURCE_RENEW", "")
	r := beeReleaseFromEnvironment()
	cancelled, cancel := context.WithCancel(t.Context())
	cancel()
	if err := r.applyStorageRetentionRelease(cancelled, c, a.DB, nil); err != startupFailure("STORAGE_RETENTION_MIGRATION_FAILED") {
		t.Fatalf("cancelled migration: %v", err)
	}
	read, write, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer read.Close()
	func() {
		original := os.Stdout
		os.Stdout = write
		defer func() { os.Stdout = original }()
		defer write.Close()
		for range 2 {
			if err := r.applyStorageRetentionRelease(t.Context(), c, a.DB, nil); err != nil {
				t.Fatal(err)
			}
		}
	}()
	output, err := io.ReadAll(read)
	if err != nil || string(output) != "STORAGE_RETENTION_MIGRATION_APPLIED\nSTORAGE_RETENTION_MIGRATION_ALREADY_APPLIED\n" {
		t.Fatalf("migration statuses: %q %v", output, err)
	}
	if installed, err := core.StorageRetentionInstalled(a.DB); err != nil || !installed {
		t.Fatal(installed, err)
	}
}

func TestStorageRetentionBaseSourceRequest(t *testing.T) {
	c, window := retentionReleaseWindow(t)
	marker := window + "|" + strings.Repeat("c", 40)
	t.Setenv("OPS_CORE_BASE_SOURCE_RENEW", marker)
	if beeReleaseFromEnvironment().baseSourceRenew != marker {
		t.Fatal("missing source request")
	}
	for _, tc := range []struct {
		init, admin string
		r           beeReleaseStartup
	}{
		{init: "init"}, {admin: "admin"}, {r: beeReleaseStartup{renewal: "other"}},
		{r: beeReleaseStartup{workspaceMode: workspaceActive}}, {r: beeReleaseStartup{workspaceActivation: window}},
	} {
		tc.r.baseSourceRenew = marker
		if err := tc.r.validateBaseAutomaticRelease(tc.init, tc.admin, c); err != startupFailure("SIT_RELEASE_REQUEST_CONFLICT") {
			t.Fatalf("expected conflict, got %v", err)
		}
	}
	r := beeReleaseStartup{baseSourceRenew: marker, retentionMigrate: window}
	if err := r.validateBaseAutomaticRelease("", "", c); (err == nil) != core.BasePlatformDelivery() {
		t.Fatalf("unexpected delivery guard: %v", err)
	}
	if core.BasePlatformDelivery() {
		a := retentionRuntimeApp(t)
		// An incompatible database must stop renewal before the migration can run.
		if err := r.applyStorageRetentionRelease(t.Context(), c, a.DB, &core.MemoryVault{}); err != startupFailure("SOURCE_RENEW_REQUEST_INVALID") {
			t.Fatalf("unexpected source result: %v", err)
		}
		if installed, err := core.StorageRetentionInstalled(a.DB); installed || err != nil {
			t.Fatal(installed, err)
		}
	}
	for _, bad := range []string{window, window + "|", window + "|short", window + "|" + strings.Repeat("z", 40), marker + "|extra"} {
		r.baseSourceRenew = bad
		if err := r.applyStorageRetentionRelease(t.Context(), c, nil, nil); err != startupFailure("SOURCE_RENEW_REQUEST_INVALID") {
			t.Fatalf("invalid predecessor: %v", err)
		}
	}
}

func TestStorageRetentionWorkerSweeps(t *testing.T) {
	a := retentionRuntimeApp(t)
	var failures atomic.Int32
	a.OnMaintenanceFailure = func(core.MaintenanceFailure) { failures.Add(1) }
	policy, err := core.EffectiveStorageRetention(a.Config)
	if err != nil {
		t.Fatal(err)
	}
	policy.AutoPruneEnabled = true
	policy.BatchLimit = 1
	cfg := a.Config
	cfg.StorageRetention = &policy
	runStorageRetentionSweep(t.Context(), a, cfg)
	if failures.Load() != 0 {
		t.Fatal("missing migration reported as failure")
	}
	if err := core.MigrateStorageRetention(a.DB); err != nil {
		t.Fatal(err)
	}
	old := time.Now().UTC().AddDate(0, 0, -181)
	for _, task := range []string{"expired", "recent", "inflight", "terminal"} {
		if err := a.DB.Table("service_task_workspaces").Create(map[string]any{
			"task_key": task, "task_id": task, "owner_key": task, "employee_id": "user", "employee_scope": "scope",
			"creation_nonce": task, "idempotency_key": task, "request_sha256": task,
			"revision": 1, "payload": `{"detail":true}`, "summary": `{"keep":true}`,
		}).Error; err != nil {
			t.Fatal(err)
		}
		rec := core.WorkspaceRetentionRecord{
			TaskKey: task, TaskID: task, EmployeeID: "user", ModuleID: "P4", ApplicationID: "test", BrandID: t.Name(),
			LifecycleState: core.RetentionLifecycleDraft, RetentionState: core.WorkspaceRetentionActive,
			CreatedAt: old, UpdatedAt: old, DraftTTLDays: policy.DraftTTLDays, DetailTTLDays: policy.DetailAndFileTTLDays,
		}
		switch task {
		case "recent":
			rec.UpdatedAt = time.Now().UTC()
		case "inflight":
			if err := a.DB.Create(&core.OperationReplayKey{
				OperationIDHash: task, IdempotencyKeyHash: task, EmployeeID: rec.EmployeeID, ScopeHash: rec.TaskKey,
			}).Error; err != nil {
				t.Fatal(err)
			}
		case "terminal":
			rec.LifecycleState, rec.TerminalAt = core.RetentionLifecycleTerminal, &old
		}
		if err := a.DB.Create(&rec).Error; err != nil {
			t.Fatal(err)
		}
	}
	// With a batch size of one the terminal row requires a later tick.
	ctx, cancel := context.WithCancel(t.Context())
	done := startStorageRetentionWorkerWithTiming(ctx, a, policy, time.Millisecond, 20*time.Millisecond)
	defer func() { cancel(); <-done }()
	deadline := time.Now().Add(5 * time.Second)
	for {
		var terminal core.WorkspaceRetentionRecord
		if err := a.DB.First(&terminal, "task_key = ?", "terminal").Error; err != nil {
			t.Fatal(err)
		}
		if terminal.RetentionState == core.WorkspaceRetentionDetailPruned {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("worker did not finish, failures=%d", failures.Load())
		}
		time.Sleep(10 * time.Millisecond)
	}
	cancel()
	<-done
	var tasks []string
	if err := a.DB.Table("service_task_workspaces").Where("summary = ?", `{"keep":true}`).Order("task_id").Pluck("task_id", &tasks).Error; err != nil {
		t.Fatal(err)
	}
	if strings.Join(tasks, ",") != "inflight,recent,terminal" || failures.Load() != 0 {
		t.Fatalf("remaining tasks %v, failures=%d", tasks, failures.Load())
	}
	if err := a.DB.Create(&core.FileRetentionRecord{FileID: "orphan", RetentionState: core.FileRetentionPurgePendingFile}).Error; err != nil {
		t.Fatal(err)
	}
	runStorageRetentionSweep(t.Context(), a, cfg)
	if failures.Load() != 1 {
		t.Fatal("pending file failure was not reported")
	}
}
