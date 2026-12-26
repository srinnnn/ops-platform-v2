package main

import (
	"context"
	"encoding/hex"
	"fmt"
	"os"
	"os/exec"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/srinnnn/ops-core/internal/core"
	"gorm.io/gorm"
)

type beeReleaseStartup struct {
	renewal             string
	baseSourceRenew     string
	retentionMigrate    string
	workspaceMode       string
	workspaceActivation string
	workstationSchema   string
}

func beeReleaseFromEnvironment() *beeReleaseStartup {
	return &beeReleaseStartup{
		renewal:             os.Getenv("OPS_CORE_SIT_SOURCE_RENEW"),
		baseSourceRenew:     os.Getenv("OPS_CORE_BASE_SOURCE_RENEW"),
		retentionMigrate:    os.Getenv("OPS_CORE_STORAGE_RETENTION_MIGRATE"),
		workspaceMode:       os.Getenv("OPS_CORE_SIT_WORKSPACE_MODE"),
		workspaceActivation: os.Getenv("OPS_CORE_SIT_WORKSPACE_ACTIVATE"),
		workstationSchema:   os.Getenv("OPS_CORE_SIT_WORKSTATION_SCHEMA"),
	}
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
	if sitSourceJobMarked(r.renewal) {
		op, err := sitSourceJobOperation(c, r.renewal)
		if err != nil {
			return err
		}
		state, err := sitSourceJobSteps(op, func(command string) (string, error) {
			return runSITSourceChild(ctx, command)
		})
		if err != nil {
			return err
		}
		if state == "SIT_SOURCE_RESTORED" {
			return sitSourceRestoreComplete
		}
		fmt.Fprintln(os.Stdout, state)
		return nil
	}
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

func sitSourceJobMarked(marker string) bool {
	_, body, ok := strings.Cut(marker, "|")
	return ok && strings.HasPrefix(body, "source-v2,")
}

// Validate the command envelope before spawning a child or opening its DB.
// Core checks the full grant against the target deployment and live contract.
func sitSourceJobOperation(c core.Config, marker string) (string, error) {
	window, payload, ok := strings.Cut(marker, "|")
	fields := strings.Split(payload, ",")
	if !ok || strings.Contains(payload, "|") || len(fields) != 7 || fields[0] != "source-v2" ||
		(fields[1] != "apply" && fields[1] != "restore") || fields[2] == "" || fields[3] == "" || fields[4] == "" || fields[5] == "" ||
		!core.BasePlatformDelivery() || c.Mode != "production" || c.SharedWorkload == nil || len(c.SharedWorkload.WorkspaceScopes) != 5 {
		return "", startupFailure("SIT_SOURCE_SCOPE")
	}
	until, err := firstReleaseWindow(c, window, time.Now())
	if err != nil || until.IsZero() {
		return "", startupFailure("SIT_SOURCE_SCOPE")
	}
	if _, err := core.ApprovedReviewEnrollmentPeer(c); err != nil {
		return "", startupFailure("SIT_SOURCE_SCOPE")
	}
	return fields[1], nil
}

func sitSourceJobFailure(code string) startupFailure {
	switch code {
	case "SIT_HISTORY_READ", "SIT_HISTORY_UPLOAD", "SIT_HISTORY_ACCOUNT", "SIT_HISTORY_OPERATION",
		"SIT_HISTORY_NOTIFICATION", "SIT_HISTORY_EXECUTION", "SIT_HISTORY_UNKNOWN", "SIT_HISTORY_BINDING",
		"SIT_HISTORY_GRANT", "SIT_HISTORY_RESOURCE", "SIT_HISTORY_FREEZE",
		"SIT_SOURCE_SCOPE", "SIT_SOURCE_CONTRACT", "SIT_SOURCE_BUSY", "SIT_SOURCE_PREFLIGHT", "SIT_SOURCE_NOT_CONFIRMED":
		return startupFailure(code)
	}
	return startupFailure("SIT_SOURCE_NOT_CONFIRMED")
}

func sitSourceJobResult(command, code string) (string, error) {
	switch command {
	case "sit127-check":
		if code == "SIT_SOURCE_PREVIOUS" || code == "SIT_SOURCE_CURRENT" || code == "SIT_SOURCE_RESTORED" {
			return code, nil
		}
	case "sit127-apply":
		if code == "SIT_SOURCE_CHANGED_VERIFY_SEPARATELY" || code == "SIT_SOURCE_CURRENT" {
			return code, nil
		}
	case "sit127-restore":
		if code == "SIT_SOURCE_CHANGED_VERIFY_SEPARATELY" || code == "SIT_SOURCE_RESTORED" {
			return code, nil
		}
	}
	return "", startupFailure("SIT_SOURCE_NOT_CONFIRMED")
}

func sitSourceChild(ctx context.Context, command string) *exec.Cmd {
	switch command {
	case "sit127-check", "sit127-apply", "sit127-restore":
		return exec.CommandContext(ctx, "/usr/local/bin/ops-core", "-command", command,
			"-config", "/etc/ops-core/config.json", "-sit127-source", sourceCommit)
	}
	return nil
}

func runSITSourceChild(ctx context.Context, command string) (string, error) {
	child := sitSourceChild(ctx, command)
	if child == nil {
		return "", startupFailure("SIT_SOURCE_SCOPE")
	}
	output, err := child.Output()
	if err != nil {
		if failed, ok := err.(*exec.ExitError); ok {
			return "", sitSourceJobFailure(strings.TrimSpace(string(failed.Stderr)))
		}
		return "", startupFailure("SIT_SOURCE_NOT_CONFIRMED")
	}
	return sitSourceJobResult(command, strings.TrimSpace(string(output)))
}

func sitSourceJobSteps(op string, runChild func(string) (string, error)) (string, error) {
	from, want := "SIT_SOURCE_PREVIOUS", "SIT_SOURCE_CURRENT"
	if op == "restore" {
		from, want = "SIT_SOURCE_CURRENT", "SIT_SOURCE_RESTORED"
	} else if op != "apply" {
		return "", startupFailure("SIT_SOURCE_SCOPE")
	}
	state, err := runChild("sit127-check")
	if err != nil {
		return "", err
	}
	if state == want {
		return want, nil
	}
	if state != from {
		return "", startupFailure("SIT_SOURCE_CONTRACT")
	}
	// A second replica may win the transaction. Even a lost acknowledgement
	// permits only an independent read, never another submission.
	_, err = runChild("sit127-" + op)
	if err != nil && err != startupFailure("SIT_SOURCE_NOT_CONFIRMED") {
		return "", err
	}
	state, err = runChild("sit127-check")
	if err != nil {
		return "", err
	}
	if state != want {
		return "", startupFailure("SIT_SOURCE_NOT_CONFIRMED")
	}
	return want, nil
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
