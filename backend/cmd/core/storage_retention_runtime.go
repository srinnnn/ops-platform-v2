package main

import (
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"math"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/srinnnn/ops-core/internal/core"
	"gorm.io/gorm"
)

func (r beeReleaseStartup) applyStorageRetentionRelease(ctx context.Context, c core.Config, db *gorm.DB, vault core.SecretStore) error {
	// Validate both requests before advancing the shared source contract.
	var migrationEnd time.Time
	var err error
	if r.retentionMigrate != "" {
		migrationEnd, err = firstReleaseWindow(c, r.retentionMigrate, time.Now())
		if err != nil {
			return err
		}
	}
	if r.baseSourceRenew != "" {
		window, previous, ok := strings.Cut(r.baseSourceRenew, "|")
		if !core.BasePlatformDelivery() || !ok || len(previous) != 40 || previous != strings.ToLower(previous) {
			return startupFailure("SOURCE_RENEW_REQUEST_INVALID")
		}
		if _, err := hex.DecodeString(previous); err != nil {
			return startupFailure("SOURCE_RENEW_REQUEST_INVALID")
		}
		end, err := firstReleaseWindow(c, window, time.Now())
		if err != nil {
			return err
		}
		if !end.IsZero() {
			renewCtx, cancel := context.WithDeadline(ctx, end)
			code, err := core.RenewSITBaseSource(c, db.WithContext(renewCtx), vault, previous)
			cancel()
			if err != nil {
				return startupFailure(code)
			}
			fmt.Fprintln(os.Stdout, code)
		}
	}
	if !migrationEnd.After(time.Now()) {
		return nil
	}
	ctx, cancel := context.WithDeadline(ctx, migrationEnd)
	defer cancel()
	applied, err := core.MigrateStorageRetentionWithStatus(db.WithContext(ctx))
	if err != nil {
		return startupFailure("STORAGE_RETENTION_MIGRATION_FAILED")
	}
	if applied {
		fmt.Fprintln(os.Stdout, "STORAGE_RETENTION_MIGRATION_APPLIED")
	} else {
		fmt.Fprintln(os.Stdout, "STORAGE_RETENTION_MIGRATION_ALREADY_APPLIED")
	}
	return nil
}

func effectiveRuntimeStorageRetention(c core.Config, getenv func(string) string) (core.StorageRetentionConfig, error) {
	const invalid = startupFailure("STORAGE_RETENTION_CONFIG_INVALID")
	policy, err := core.EffectiveStorageRetention(c)
	if err != nil {
		return core.StorageRetentionConfig{}, invalid
	}
	switch getenv("OPS_CORE_STORAGE_RETENTION_AUTO_PRUNE") {
	case "":
	case "true":
		policy.AutoPruneEnabled = true
	case "false":
		policy.AutoPruneEnabled = false
	default:
		return core.StorageRetentionConfig{}, invalid
	}
	if raw := getenv("OPS_CORE_STORAGE_RETENTION_INTERVAL_SECONDS"); raw != "" {
		seconds, err := strconv.Atoi(raw)
		if err != nil || seconds < 60 {
			return core.StorageRetentionConfig{}, invalid
		}
		policy.AutoPruneIntervalSeconds = seconds
	}
	// Enabling a dormant policy can expose a short interval or overflow the ticker.
	const maxSeconds = int64(math.MaxInt64 / time.Second)
	if policy.AutoPruneEnabled && (policy.AutoPruneIntervalSeconds < 60 || int64(policy.AutoPruneIntervalSeconds) > maxSeconds) {
		return core.StorageRetentionConfig{}, invalid
	}
	return policy, nil
}

func startStorageRetentionWorkerWithTiming(ctx context.Context, a *core.App, policy core.StorageRetentionConfig, grace, interval time.Duration) <-chan struct{} {
	done := make(chan struct{})
	effectiveCfg := a.Config
	effectiveCfg.StorageRetention = &policy
	go func() {
		defer close(done)
		select {
		case <-ctx.Done():
			return
		case <-time.After(grace):
		}
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for ctx.Err() == nil {
			runStorageRetentionSweep(ctx, a, effectiveCfg)
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
			}
		}
	}()
	return done
}

func runStorageRetentionSweep(ctx context.Context, a *core.App, effectiveCfg core.Config) {
	sweepCtx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	installed, err := core.StorageRetentionInstalled(a.DB.WithContext(sweepCtx))
	var report core.StorageRetentionReport
	if err == nil && installed {
		report, err = core.PruneStorageRetention(sweepCtx, effectiveCfg, a.DB, core.StorageRetentionPruneOptions{
			DryRun: false, BatchLimit: effectiveCfg.StorageRetention.BatchLimit,
		})
	}
	failures := report.PendingFileFailures
	if err != nil {
		failures++
	} else if failures > 0 {
		err = errors.New("pending file purge failed")
	}
	if err != nil && ctx.Err() == nil && a.OnMaintenanceFailure != nil {
		a.OnMaintenanceFailure(core.MaintenanceFailure{Operation: "storage.retention.prune", Failures: failures, Cause: err})
	}
}
