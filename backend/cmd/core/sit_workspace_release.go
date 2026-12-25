package main

import (
	"context"
	"fmt"
	"os"
	"strings"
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

func (r beeReleaseStartup) validateBaseAutomaticRelease(request, admin string, configs ...core.Config) error {
	if core.BasePlatformDelivery() && (request != "" || admin != "" || r.renewal != "" || r.workstationSchema != "") {
		if request == "" && admin == "" && r.workstationSchema == "" && r.workspaceMode == "" &&
			r.workspaceActivation == "" && strings.Count(r.renewal, "|") == 1 && len(configs) == 1 {
			if _, err := core.ApprovedReviewEnrollmentPeer(configs[0]); err == nil {
				// The existing marker is checked before DB access. Only the exact
				// opposite enrolled contract (or its idempotent successor) may write.
				return nil
			}
		}
		return startupFailure("BASE_PLATFORM_AUTOMATIC_RELEASE_FORBIDDEN")
	}
	return nil
}

func (r beeReleaseStartup) validateWorkspaceRequest(hasFirstRelease bool) error {
	if core.BasePlatformDelivery() && (r.workspaceMode != "" || r.workspaceActivation != "") {
		return startupFailure("BUSINESS_FUNCTION_NOT_RELEASED")
	}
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
	case workspacePortableBridge, workspacePortableActive:
		if !hasFirstRelease && (r.renewal == "" || (r.workspaceActivation == "" && strings.Count(r.renewal, "|") == 1)) {
			return nil
		}
	case core.FiveScopeBridge, core.HCOClosureBridge, core.FiveReleaseBridge, core.ANFReviewBridge:
		if r.workspaceActivation == "" && r.renewal == "" && !hasFirstRelease {
			return nil
		}
	case workspaceActive, workspacePilotActive, core.FiveScopeActive, core.FiveScopeRestore, core.HCOClosureActive, core.HCOClosureRestore, core.HCOClosureCompatibleRestore, core.FiveReleaseActive, core.FiveReleaseRestore, core.FiveReleaseCompatibleRestore, core.FiveReleasePreviousRestore, core.ANFReviewActive:
		if r.renewal == "" && !hasFirstRelease {
			return nil
		}
	}
	return startupFailure("WORKSPACE_ROLLOUT_REQUEST_INVALID")
}

func (r beeReleaseStartup) switchFiveScopes(ctx context.Context, base, next core.Config, db *gorm.DB, vault core.SecretStore) error {
	if r.workspaceActivation == "" {
		return nil
	}
	window, direction, tagged := strings.Cut(r.workspaceActivation, "|")
	if !tagged || direction != r.workspaceMode {
		return startupFailure("WORKSPACE_ROLLOUT_REQUEST_INVALID")
	}
	switch direction {
	case core.FiveScopeActive, core.FiveScopeRestore, core.HCOClosureActive, core.HCOClosureRestore, core.HCOClosureCompatibleRestore:
	default:
		return startupFailure("WORKSPACE_ROLLOUT_REQUEST_INVALID")
	}
	until, err := firstReleaseWindow(next, window, time.Now())
	if err != nil {
		return startupFailure("WORKSPACE_ROLLOUT_REQUEST_INVALID")
	}
	if until.IsZero() {
		return nil
	}
	ctx, cancel := context.WithDeadline(ctx, until)
	defer cancel()
	var code string
	if direction == core.HCOClosureActive || direction == core.HCOClosureRestore || direction == core.HCOClosureCompatibleRestore {
		code, err = core.SwitchSITHCOClosure(base, db.WithContext(ctx), vault, direction)
	} else {
		code, err = core.SwitchSITFiveWorkspaceScopes(base, next, db.WithContext(ctx), vault, direction == core.FiveScopeRestore)
	}
	if err != nil {
		return startupFailure(code)
	}
	fmt.Fprintln(os.Stdout, code)
	return nil
}

// Existing registrations may restart with an empty, expired or stale marker.
// A live request cannot stage installers or change the registered contract.
func (r beeReleaseStartup) rejectRetiredToolkitActivation(next core.Config) error {
	if r.workspaceActivation == "" {
		return nil
	}
	window := r.workspaceActivation
	switch r.workspaceMode {
	case workspaceActive, workspacePilotActive, workspacePortableBridge, workspacePortableActive:
	case core.FiveReleaseActive, core.FiveReleaseRestore, core.FiveReleaseCompatibleRestore, core.FiveReleasePreviousRestore, core.ANFReviewActive:
		var direction string
		var tagged bool
		window, direction, tagged = strings.Cut(window, "|")
		if !tagged || direction != r.workspaceMode {
			return startupFailure("WORKSPACE_ROLLOUT_REQUEST_INVALID")
		}
	default:
		return nil
	}
	until, err := firstReleaseWindow(next, window, time.Now())
	if err != nil {
		return startupFailure("WORKSPACE_ROLLOUT_REQUEST_INVALID")
	}
	if !until.IsZero() {
		return startupFailure("BUSINESS_FUNCTION_NOT_RELEASED")
	}
	return nil
}
