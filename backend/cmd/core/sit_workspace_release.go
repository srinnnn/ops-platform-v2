package main

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"syscall"
	"time"

	"github.com/srinnnn/ops-core/internal/core"
	"gorm.io/gorm"
)

const (
	workspaceBridge         = "bridge"
	workspaceActive         = "active"
	workspacePilotBridge    = "pilot-bridge"
	workspacePilotActive    = "pilot-active"
	workspacePortableBridge = "portable-bridge"
	workspacePortableActive = "portable-active"
)

func (r beeReleaseStartup) validateWorkspaceRequest(hasFirstRelease bool) error {
	switch r.workspaceMode {
	case "":
		if r.workspaceActivation == "" {
			return nil
		}
	case workspaceBridge:
		if r.workspaceActivation == "" && !hasFirstRelease &&
			(r.renewal == "" || strings.Count(r.renewal, "|") == 1) {
			return nil
		}
	case workspacePilotBridge:
		if r.renewal == "" && r.workspaceActivation == "" && !hasFirstRelease {
			return nil
		}
	case workspaceActive, workspacePilotActive, workspacePortableBridge, workspacePortableActive:
		if r.renewal == "" && !hasFirstRelease {
			return nil
		}
	}
	return startupFailure("WORKSPACE_ROLLOUT_REQUEST_INVALID")
}

func (r beeReleaseStartup) stagePortableToolkits(ctx context.Context, old, next core.Config, db *gorm.DB, activeVault, nextVault core.SecretStore) error {
	if r.workspaceActivation == "" {
		return nil
	}
	until, err := firstReleaseWindow(next, r.workspaceActivation, time.Now())
	if err != nil {
		return startupFailure("WORKSPACE_ROLLOUT_REQUEST_INVALID")
	}
	if until.IsZero() {
		return nil
	}
	ctx, cancel := context.WithDeadline(ctx, until)
	defer cancel()
	code, err := core.StageSITPortableReviewToolkits(old, next, db.WithContext(ctx), activeVault, nextVault, func() error {
		return portableReviewToolkits(ctx, next.SharedNASRoot, "publish")
	})
	if err != nil {
		return startupFailure(code)
	}
	fmt.Fprintln(os.Stdout, code)
	return nil
}

func runWorkspaceToolkitPublisher(ctx context.Context, args ...string) error {
	cmd := exec.CommandContext(ctx, "/bin/sh", args...)
	cmd.Cancel = func() error { return cmd.Process.Signal(syscall.SIGTERM) }
	cmd.WaitDelay = 5 * time.Second
	output, err := cmd.CombinedOutput()
	for _, code := range strings.Fields(string(output)) {
		if len(code) <= 64 && strings.Trim(code, "ABCDEFGHIJKLMNOPQRSTUVWXYZ_") == "" &&
			(strings.HasPrefix(code, "TOOLKIT_") || strings.HasPrefix(code, "TOOLKITS_")) {
			fmt.Fprintln(os.Stdout, code)
		}
	}
	return err
}

func portableReviewToolkits(ctx context.Context, nas, mode string) error {
	return runWorkspaceToolkitPublisher(ctx, "/opt/ops-core-release/publish-portable-toolkits.sh", "/opt/ops-core-release", nas, mode)
}

func (r beeReleaseStartup) activateWorkspace(ctx context.Context, old, next core.Config, db *gorm.DB, vault core.SecretStore) error {
	if r.workspaceActivation == "" {
		return nil
	}
	until, err := firstReleaseWindow(next, r.workspaceActivation, time.Now())
	if err != nil {
		return startupFailure("WORKSPACE_ROLLOUT_REQUEST_INVALID")
	}
	if until.IsZero() {
		// An expired or stale request cannot write. An enrolled active profile
		// can still pass NewApp's ordinary startup check after it expires.
		return nil
	}
	ctx, cancel := context.WithDeadline(ctx, until)
	defer cancel()
	pilot := r.workspaceMode == workspacePilotActive
	portable := r.workspaceMode == workspacePortableActive
	publish := func() error {
		const publisher = "/opt/ops-core-release/publish-toolkits.sh"
		const source = "/opt/ops-core-release/pilot-toolkits/"
		if portable {
			return portableReviewToolkits(ctx, next.SharedNASRoot, "verify")
		}
		if !pilot {
			return runWorkspaceToolkitPublisher(ctx, publisher, "/opt/ops-core-release/toolkit", next.SharedNASRoot, "absent")
		}
		for _, scope := range []struct{ directory, brand, application string }{
			{"anf", "e4df136a99874a164cf5910e8f8921c9", "p4-anf-hco-review"},
			{"hco", "ac21743329a6a4f80f7be4438c19c5ef", "p4-anf-hco-review"},
			{"bape", "b3fcfcc319ba669fae2a92780cc62601", "p4-bape-price-verification"},
		} {
			if err := runWorkspaceToolkitPublisher(ctx, publisher, source+scope.directory, next.SharedNASRoot, "absent", scope.brand, scope.application); err != nil {
				return err
			}
		}
		return nil
	}
	activate := core.ActivateSITWorkspace
	if pilot {
		activate = core.ActivateSITPilotWorkspace
	}
	if portable {
		activate = core.ActivateSITPortableReview
	}
	code, err := activate(old, next, db.WithContext(ctx), vault, publish)
	if err != nil {
		return startupFailure(code)
	}
	fmt.Fprintln(os.Stdout, code)
	return nil
}
