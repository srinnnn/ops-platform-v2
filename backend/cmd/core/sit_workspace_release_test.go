package main

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/srinnnn/ops-core/internal/core"
)

func TestWorkspaceRollingStartupRequestCombinations(t *testing.T) {
	requests := []struct {
		mode, renewal, activation string
		first, valid              bool
	}{
		{"", "source", "", true, true}, // Existing checks handle first-release conflicts.
		{"", "", "work", false, false},
		{workspaceBridge, "source|prior", "", false, true},
		{workspaceBridge, "source|prior|brand-admin", "", false, false},
		{workspaceBridge, "", "work", false, false},
		{workspaceBridge, "", "", true, false},
		{workspaceActive, "", "work", false, true},
		{workspaceActive, "", "", false, true},
		{workspaceActive, "source", "work", false, false},
		{workspaceActive, "", "work", true, false},
		{workspacePilotBridge, "", "", false, true},
		{workspacePilotBridge, "source|prior", "", false, false},
		{workspacePilotBridge, "", "work", false, false},
		{workspacePilotBridge, "", "", true, false},
		{workspacePilotActive, "", "work", false, true},
		{workspacePilotActive, "", "", false, true},
		{workspacePilotActive, "source|prior", "work", false, false},
		{workspacePilotActive, "", "work", true, false},
		{workspacePortableBridge, "", "", false, true},
		{workspacePortableBridge, "source|prior", "", false, true},
		{workspacePortableBridge, "source|prior|brand-admin", "", false, false},
		{workspacePortableBridge, "", "work", false, true},
		{workspacePortableBridge, "source|prior", "work", false, false},
		{workspacePortableBridge, "", "work", true, false},
		{workspacePortableBridge, "", "", true, false},
		{workspacePortableActive, "", "work", false, true},
		{workspacePortableActive, "", "", false, true},
		{workspacePortableActive, "source|prior", "", false, true},
		{workspacePortableActive, "source|prior|brand-admin", "", false, false},
		{workspacePortableActive, "source|prior", "work", false, false},
		{workspacePortableActive, "", "work", true, false},
		{"wrong", "", "", false, false},
		{core.FiveScopeBridge, "", "", false, true},
		{core.FiveScopeBridge, "", "work", false, false},
		{core.FiveScopeActive, "", "work", false, true},
		{core.FiveScopeActive, "source|prior", "work", false, false},
		{core.FiveScopeRestore, "", "work", false, true},
		{core.FiveScopeRestore, "", "work", true, false},
		{core.FiveReleaseBridge, "", "", false, true},
		{core.FiveReleaseBridge, "", "work", false, false},
		{core.FiveReleaseActive, "", "work", false, true},
		{core.FiveReleaseActive, "source|prior", "work", false, false},
		{core.FiveReleaseRestore, "", "work", false, true},
		{core.FiveReleaseCompatibleRestore, "", "work", false, true},
		{core.FiveReleaseCompatibleRestore, "", "work", true, false},
		{core.HCOClosureBridge, "", "", false, true},
		{core.HCOClosureBridge, "", "work", false, false},
		{core.HCOClosureActive, "", "", false, true},
		{core.HCOClosureActive, "source|prior", "work", false, false},
		{core.HCOClosureRestore, "", "work", false, true},
		{core.HCOClosureCompatibleRestore, "", "work", false, true},
		{core.HCOClosureCompatibleRestore, "", "work", true, false},
	}
	for _, input := range requests {
		cfg := beeReleaseStartup{workspaceMode: input.mode, renewal: input.renewal, workspaceActivation: input.activation}
		if (cfg.validateWorkspaceRequest(input.first) == nil) != input.valid {
			t.Errorf("unexpected workspace mode result: %+v", input)
		}
	}
}

func TestFiveScopeSwitchRequiresDirectionBeforeDatabaseAccess(t *testing.T) {
	for _, mode := range []string{core.FiveReleaseActive, core.FiveReleaseRestore, core.FiveReleaseCompatibleRestore, core.FiveReleasePreviousRestore, core.HCOClosureActive, core.HCOClosureRestore, core.HCOClosureCompatibleRestore} {
		for _, other := range []string{core.FiveScopeActive, core.HCOClosureActive, core.HCOClosureRestore, core.HCOClosureCompatibleRestore} {
			if other == mode {
				continue
			}
			release := beeReleaseStartup{workspaceMode: mode, workspaceActivation: "window|" + other}
			if err := release.switchFiveScopes(context.Background(), core.Config{}, core.Config{}, nil, nil); err != startupFailure("WORKSPACE_ROLLOUT_REQUEST_INVALID") {
				t.Fatal("wrong release direction", mode, other, err)
			}
		}
	}
	for _, marker := range []string{"old-unscoped-marker", "marker|five-scope-restore", "marker|five-scope-active|five-scope-restore"} {
		r := beeReleaseStartup{workspaceMode: core.FiveScopeActive, workspaceActivation: marker}
		if err := r.switchFiveScopes(context.Background(), core.Config{}, core.Config{}, nil, nil); err != startupFailure("WORKSPACE_ROLLOUT_REQUEST_INVALID") {
			t.Fatalf("unexpected result %v", err)
		}
	}
}

func TestWorkspaceActivationMarkerBeforeDatabaseAccess(t *testing.T) {
	old := sourceCommit
	sourceCommit = strings.Repeat("a", 40)
	t.Cleanup(func() { sourceCommit = old })
	prefix := sourceCommit + "@" + strings.Repeat("b", 64) + "@"
	for _, tc := range []struct{ marker, code string }{
		{"", ""},
		{prefix + time.Now().Add(-time.Minute).UTC().Format(time.RFC3339), ""},
		{strings.Repeat("c", 40) + prefix[40:] + time.Now().Add(time.Minute).UTC().Format(time.RFC3339), ""},
		{"bad", "WORKSPACE_ROLLOUT_REQUEST_INVALID"},
		{prefix + time.Now().Add(2*time.Hour).UTC().Format(time.RFC3339), "WORKSPACE_ROLLOUT_REQUEST_INVALID"},
		{prefix + time.Now().Add(time.Minute).UTC().Format(time.RFC3339), "WORKSPACE_ROLLOUT_REQUEST_INVALID"},
	} {
		for _, mode := range []string{workspaceActive, workspacePilotActive, workspacePortableBridge, workspacePortableActive} {
			r := beeReleaseStartup{workspaceMode: mode, workspaceActivation: tc.marker}
			err := r.rejectRetiredToolkitActivation(core.Config{})
			if tc.code == "" && err != nil || tc.code != "" && stderrCode(err) != tc.code {
				t.Errorf("unexpected activation result for %s: %v", mode, err)
			}
		}
	}
}

func TestRetiredToolkitActivationRefusesLiveMarkerBeforeRegistration(t *testing.T) {
	old := sourceCommit
	sourceCommit = strings.Repeat("a", 40)
	t.Cleanup(func() { sourceCommit = old })
	cfg := core.Config{Mode: "test", DatabaseDriver: "postgres", HA: &core.HAConfig{
		ClusterID: "rsc-1zu-ops-core-sit", DeploymentEnvironment: "sit",
		SourceVersion: sourceCommit, ExpectedDatabaseFingerprint: strings.Repeat("b", 64),
	}, SecretProvider: &core.SecretProviderConfig{Type: "bee-env"}}
	window := sourceCommit + "@" + cfg.HA.ExpectedDatabaseFingerprint + "@" + time.Now().Add(time.Minute).UTC().Format(time.RFC3339)
	for _, mode := range []string{workspaceActive, workspacePilotActive, workspacePortableBridge, workspacePortableActive} {
		r := beeReleaseStartup{workspaceMode: mode, workspaceActivation: window}
		if err := r.rejectRetiredToolkitActivation(cfg); err != startupFailure("BUSINESS_FUNCTION_NOT_RELEASED") {
			t.Fatalf("%s allowed toolkit activation: %v", mode, err)
		}
	}
	for _, mode := range []string{core.FiveReleaseActive, core.FiveReleaseRestore, core.FiveReleaseCompatibleRestore, core.FiveReleasePreviousRestore, core.ANFReviewActive} {
		r := beeReleaseStartup{workspaceMode: mode, workspaceActivation: window + "|" + mode}
		if err := r.rejectRetiredToolkitActivation(cfg); err != startupFailure("BUSINESS_FUNCTION_NOT_RELEASED") {
			t.Fatalf("%s allowed unverified registration: %v", mode, err)
		}
		r.workspaceActivation = window + "|" + core.FiveScopeActive
		if err := r.rejectRetiredToolkitActivation(cfg); err != startupFailure("WORKSPACE_ROLLOUT_REQUEST_INVALID") {
			t.Fatalf("%s accepted an unrelated activation marker: %v", mode, err)
		}
	}
}
