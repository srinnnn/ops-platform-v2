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
		{workspacePortableBridge, "source|prior", "", false, false},
		{workspacePortableBridge, "", "work", false, true},
		{workspacePortableBridge, "source|prior", "work", false, false},
		{workspacePortableBridge, "", "work", true, false},
		{workspacePortableBridge, "", "", true, false},
		{workspacePortableActive, "", "work", false, true},
		{workspacePortableActive, "", "", false, true},
		{workspacePortableActive, "source|prior", "work", false, false},
		{workspacePortableActive, "", "work", true, false},
		{"wrong", "", "", false, false},
	}
	for _, input := range requests {
		cfg := beeReleaseStartup{workspaceMode: input.mode, renewal: input.renewal, workspaceActivation: input.activation}
		if (cfg.validateWorkspaceRequest(input.first) == nil) != input.valid {
			t.Errorf("unexpected workspace mode result: %+v", input)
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
		for _, mode := range []string{workspaceActive, workspacePilotActive, workspacePortableActive} {
			r := beeReleaseStartup{workspaceMode: mode, workspaceActivation: tc.marker}
			err := r.activateWorkspace(context.Background(), core.Config{}, core.Config{}, nil, nil)
			if tc.code == "" && err != nil || tc.code != "" && stderrCode(err) != tc.code {
				t.Errorf("unexpected activation result for %s: %v", mode, err)
			}
		}
		r := beeReleaseStartup{workspaceMode: workspacePortableBridge, workspaceActivation: tc.marker}
		err := r.stagePortableToolkits(context.Background(), core.Config{}, core.Config{}, nil, nil, nil)
		if tc.code == "" && err != nil || tc.code != "" && stderrCode(err) != tc.code {
			t.Errorf("unexpected toolkit staging marker result: %v", err)
		}
	}
}
