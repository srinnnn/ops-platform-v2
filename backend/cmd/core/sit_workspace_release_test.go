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
	}
	for _, input := range requests {
		cfg := beeReleaseStartup{workspaceMode: input.mode, renewal: input.renewal, workspaceActivation: input.activation}
		if core.BasePlatformDelivery() && (input.mode != "" || input.activation != "") {
			if err := cfg.validateWorkspaceRequest(input.first); err != startupFailure("BUSINESS_FUNCTION_NOT_RELEASED") {
				t.Errorf("unexpected base workspace result: %+v: %v", input, err)
			}
			continue
		}
		if (cfg.validateWorkspaceRequest(input.first) == nil) != input.valid {
			t.Errorf("unexpected workspace mode result: %+v", input)
		}
	}
}

func TestWorkspaceEnrollmentRequiresTrustedTransitions(t *testing.T) {
	for _, key := range []string{"OPS_CORE_REVIEW_PROFILES", "OPS_CORE_REVIEW_TRANSITIONS"} {
		t.Run(key, func(t *testing.T) {
			c := approvedReviewCommandConfig(t)
			peer, err := core.ApprovedReviewEnrollmentPeer(c)
			if err != nil {
				t.Fatal(err)
			}
			t.Setenv(key, "")
			for _, target := range []core.Config{c, peer} {
				if _, err := core.ApprovedReviewEnrollmentPeer(target); err == nil {
					t.Fatal("request granted enrollment without a deployment registry")
				}
				r := beeReleaseStartup{renewal: "window|previous"}
				if core.BasePlatformDelivery() && r.validateBaseAutomaticRelease("", "", target) != startupFailure("BASE_PLATFORM_AUTOMATIC_RELEASE_FORBIDDEN") {
					t.Fatal("unregistered base renewal accepted")
				}
			}
		})
	}
}

func TestRetiredWorkspaceModesRejectedBeforeDatabaseAccess(t *testing.T) {
	want := startupFailure("WORKSPACE_ROLLOUT_REQUEST_INVALID")
	if core.BasePlatformDelivery() {
		want = startupFailure("BUSINESS_FUNCTION_NOT_RELEASED")
	}
	for _, mode := range []string{
		"five-scope-bridge", "five-scope-active", "five-scope-restore",
		"five-release-bridge", "five-release-active", "five-release-restore",
		"five-release-restore-compatible", "five-release-restore-previous",
		"retired-closure-active", "retired-review-bridge",
	} {
		for _, marker := range []string{"", "window", "window|" + mode, "window|other", "window|" + mode + "|other"} {
			r := beeReleaseStartup{workspaceMode: mode, workspaceActivation: marker}
			if err := r.validateWorkspaceRequest(false); err != want {
				t.Fatalf("mode %q marker %q: %v", mode, marker, err)
			}
			if err := serveReleaseContext(core.Config{Mode: "test"}, "127.0.0.1:0", false, context.Background(), &r); err != want {
				t.Fatalf("startup with mode %q marker %q: %v", mode, marker, err)
			}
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
	for _, mode := range []string{"five-release-active", "five-release-restore", "five-release-restore-compatible", "five-release-restore-previous", "retired-review-active"} {
		r := beeReleaseStartup{workspaceMode: mode, workspaceActivation: window + "|" + mode}
		if err := r.rejectRetiredToolkitActivation(cfg); err != startupFailure("WORKSPACE_ROLLOUT_REQUEST_INVALID") {
			t.Fatalf("%s allowed unverified registration: %v", mode, err)
		}
		r.workspaceActivation = window + "|five-scope-active"
		if err := r.rejectRetiredToolkitActivation(cfg); err != startupFailure("WORKSPACE_ROLLOUT_REQUEST_INVALID") {
			t.Fatalf("%s accepted an unrelated activation marker: %v", mode, err)
		}
	}
}
