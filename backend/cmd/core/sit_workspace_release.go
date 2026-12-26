package main

import (
	"strings"
	"time"

	"github.com/srinnnn/ops-core/internal/core"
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
	if r.baseSourceRenew != "" {
		if request != "" || admin != "" || r.renewal != "" || r.workspaceMode != "" || r.workspaceActivation != "" {
			return startupFailure("SIT_RELEASE_REQUEST_CONFLICT")
		}
		if !core.BasePlatformDelivery() {
			return startupFailure("BASE_PLATFORM_AUTOMATIC_RELEASE_FORBIDDEN")
		}
	}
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
	case workspaceActive, workspacePilotActive:
		if r.renewal == "" && !hasFirstRelease {
			return nil
		}
	}
	return startupFailure("WORKSPACE_ROLLOUT_REQUEST_INVALID")
}

// Existing registrations may restart with an empty, expired or stale marker.
// A live request cannot stage installers or change the registered contract.
func (r beeReleaseStartup) rejectRetiredToolkitActivation(next core.Config) error {
	if r.workspaceActivation == "" {
		return nil
	}
	switch r.workspaceMode {
	case workspaceActive, workspacePilotActive, workspacePortableBridge, workspacePortableActive:
	default:
		return startupFailure("WORKSPACE_ROLLOUT_REQUEST_INVALID")
	}
	until, err := firstReleaseWindow(next, r.workspaceActivation, time.Now())
	if err != nil {
		return startupFailure("WORKSPACE_ROLLOUT_REQUEST_INVALID")
	}
	if !until.IsZero() {
		return startupFailure("BUSINESS_FUNCTION_NOT_RELEASED")
	}
	return nil
}
