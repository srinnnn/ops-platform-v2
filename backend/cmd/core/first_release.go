package main

import (
	"context"
	"encoding/hex"
	"fmt"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/srinnnn/ops-core/internal/core"
	"gorm.io/gorm"
)

type beeReleaseStartup struct {
	renewal             string
	workspaceMode       string
	workspaceActivation string
	workstationSchema   string
}

func (r beeReleaseStartup) applyWorkstationSchema(ctx context.Context, c core.Config, db *gorm.DB) error {
	if r.workstationSchema == "" {
		return nil
	}
	until, err := firstReleaseWindow(c, r.workstationSchema, time.Now())
	if err != nil {
		return err
	}
	if until.IsZero() {
		if err := core.CheckSITWorkstationSchema(db.WithContext(ctx)); err != nil {
			return startupFailure("WORKSTATION_SCHEMA_NOT_READY")
		}
		return nil
	}
	ctx, cancel := context.WithDeadline(ctx, until)
	defer cancel()
	code, err := core.ApplySITWorkstationSchema(c, db.WithContext(ctx))
	if err != nil {
		return startupFailure(code)
	}
	fmt.Fprintln(os.Stdout, code)
	return nil
}

// The service logger, its directory lock and the database pool must be open
// before a rolling SIT release can advance the shared source contract.
func (r beeReleaseStartup) renewSource(ctx context.Context, c core.Config, db *gorm.DB, vault core.SecretStore) error {
	window, release, ok := strings.Cut(r.renewal, "|")
	previous, brandAdmin, initializeBrands := strings.Cut(release, "|")
	if !ok || previous == "" || (initializeBrands && (brandAdmin == "" || strings.Contains(brandAdmin, "|"))) {
		return startupFailure("SOURCE_RENEW_REQUEST_INVALID")
	}
	if core.BasePlatformDelivery() && initializeBrands {
		return startupFailure("SOURCE_RENEW_REQUEST_INVALID")
	}
	end, err := firstReleaseWindow(c, window, time.Now())
	if err != nil || end.IsZero() {
		return err
	}
	ctx, cancel := context.WithDeadline(ctx, end)
	defer cancel()
	var code string
	if core.BasePlatformDelivery() {
		code, err = core.RenewSITReviewEnrollment(c, db.WithContext(ctx), vault, previous)
	} else {
		code, err = core.RenewSITSource(c, db.WithContext(ctx), vault, previous, brandAdmin)
	}
	if err != nil {
		return startupFailure(code)
	}
	fmt.Fprintln(os.Stdout, code)
	return nil
}

// A stale request from a previous release gives no permission to write.
func firstReleaseWindow(c core.Config, request string, now time.Time) (time.Time, error) {
	fields := strings.Split(request, "@")
	if len(fields) != 3 || len(fields[0]) != 40 || len(fields[1]) != 64 {
		return time.Time{}, startupFailure("FIRST_INIT_REQUEST_INVALID")
	}
	for _, value := range fields[:2] {
		if _, err := hex.DecodeString(value); err != nil {
			return time.Time{}, startupFailure("FIRST_INIT_REQUEST_INVALID")
		}
	}
	end, err := time.Parse(time.RFC3339, fields[2])
	if err != nil || end.After(now.Add(time.Hour)) {
		return time.Time{}, startupFailure("FIRST_INIT_REQUEST_INVALID")
	}
	if !end.After(now) || fields[0] != sourceCommit {
		return time.Time{}, nil
	}
	if c.HA == nil || c.HA.SourceVersion != sourceCommit || c.HA.ExpectedDatabaseFingerprint != fields[1] ||
		c.HA.ClusterID != "rsc-1zu-ops-core-sit" || c.HA.DeploymentEnvironment != "sit" ||
		c.DatabaseDriver != "postgres" || c.SecretProvider == nil || c.SecretProvider.Type != "bee-env" {
		return time.Time{}, startupFailure("FIRST_INIT_TARGET_MISMATCH")
	}
	if c.Mode == "production" && c.Logging == nil {
		return time.Time{}, startupFailure("LOGGING_CONFIGURATION_REQUIRED")
	}
	return end, nil
}

func prepareFirstRelease(c core.Config, request, admin string) error {
	var enrollment core.FirstAdminEnrollment
	if admin != "" {
		// The first component reuses the existing version/target/deadline envelope.
		fields := strings.Split(admin, "|")
		if len(fields) != 5 {
			return startupFailure("FIRST_ADMIN_REQUEST_INVALID")
		}
		request = fields[0]
		enrollment = core.FirstAdminEnrollment{PriorSource: fields[1], EmployeeID: fields[2], Account: fields[3], Name: fields[4]}
	}
	end, err := firstReleaseWindow(c, request, time.Now())
	if err != nil || end.IsZero() {
		return err
	}
	parent, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	ctx, cancel := context.WithDeadline(parent, end)
	defer cancel()
	vault, err := core.NewSecretStore(c)
	if err != nil {
		return startupFailure("SECRET_PROVIDER_UNAVAILABLE")
	}
	db, err := core.OpenDB(c, vault)
	if err != nil {
		return startupFailure(core.DatabaseStartupCode(err))
	}
	pool, err := db.DB()
	if err != nil {
		return startupFailure("DATABASE_UNAVAILABLE")
	}
	defer pool.Close()
	var result string
	if admin != "" {
		result, err = core.EnrollFirstSITAdmin(c, db.WithContext(ctx), vault, enrollment)
	} else {
		result, err = core.InitializeFirstSITRelease(c, db.WithContext(ctx), vault)
	}
	if err != nil {
		return startupFailure(result)
	}
	fmt.Fprintln(os.Stdout, result)
	return nil
}
