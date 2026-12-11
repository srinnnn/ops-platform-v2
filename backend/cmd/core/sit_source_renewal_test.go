package main

import (
	"context"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/srinnnn/ops-core/internal/core"
)

func TestNASMountFailureStopsStartupBeforeRenewal(t *testing.T) {
	cfg := core.Config{
		Mode:          "test",
		SharedNASRoot: filepath.Join(t.TempDir(), "missing"),
	}
	bee := &beeReleaseStartup{renewal: "invalid-if-reached"}
	err := serveReleaseContext(cfg, "127.0.0.1:0", false, context.Background(), bee)
	if got := stderrCode(err); got != "FILE_STORAGE_UNSUPPORTED" {
		t.Fatalf("startup error = %v, want FILE_STORAGE_UNSUPPORTED", err)
	}
}

func TestRenewalMarkerChecksBeforeDatabaseAccess(t *testing.T) {
	previous := strings.Repeat("a", 40)
	candidate := strings.Repeat("b", 40)
	fingerprint := strings.Repeat("c", 64)
	oldBuild := sourceCommit
	sourceCommit = candidate
	t.Cleanup(func() { sourceCommit = oldBuild })
	now := time.Now()
	window := func(source string, expiry time.Duration) string {
		return source + "@" + fingerprint + "@" + now.Add(expiry).UTC().Format(time.RFC3339)
	}
	for _, tc := range []struct {
		name, marker, code string
	}{
		{"no predecessor", window(candidate, time.Minute), "SOURCE_RENEW_REQUEST_INVALID"},
		{"empty predecessor", window(candidate, time.Minute) + "|", "SOURCE_RENEW_REQUEST_INVALID"},
		{"expired", window(candidate, -time.Minute) + "|" + previous, ""},
		{"different build", window(previous, time.Minute) + "|" + candidate, ""},
		{"wrong deployment", window(candidate, time.Minute) + "|" + previous, "FIRST_INIT_TARGET_MISMATCH"},
		{"unbounded window", window(candidate, 2*time.Hour) + "|" + previous, "FIRST_INIT_REQUEST_INVALID"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			err := (beeReleaseStartup{renewal: tc.marker}).renewSource(context.Background(), core.Config{}, nil, nil)
			if err == nil && tc.code != "" || err != nil && stderrCode(err) != tc.code {
				t.Fatalf("unexpected renewal result %v", err)
			}
		})
	}
}

func approvedReviewCommandConfig() core.Config {
	pilots := []core.ReviewPilotScope{
		{BrandID: "e4df136a99874a164cf5910e8f8921c9", ApplicationID: "p4-anf-hco-review"},
		{BrandID: "ac21743329a6a4f80f7be4438c19c5ef", ApplicationID: "p4-anf-hco-review"},
	}
	return core.Config{DatabaseDriver: "postgres", PortableReviewSessions: true,
		HA:             &core.HAConfig{DeploymentEnvironment: "sit", ClusterID: "rsc-1zu-ops-core-sit"},
		SecretProvider: &core.SecretProviderConfig{Type: "bee-env", Bindings: map[string]string{}},
		SharedWorkload: &core.SharedWorkloadConfig{ReviewPilots: pilots, WorkspaceScopes: []core.TaskWorkspaceScope{
			{ModuleID: "P4", BrandID: pilots[0].BrandID, ApplicationID: pilots[0].ApplicationID, VerifierRef: "bee-pilot-anf"},
			{ModuleID: "P4", BrandID: pilots[1].BrandID, ApplicationID: pilots[1].ApplicationID, VerifierRef: "bee-pilot-hco"},
		}}, PortableReviewClosureScopes: pilots}
}

func TestApprovedReviewRenewalEntryKeepsOtherAutomaticWritesClosed(t *testing.T) {
	if !core.BasePlatformDelivery() {
		t.Skip("base delivery entry guard")
	}
	c := approvedReviewCommandConfig()
	for _, cfg := range []core.Config{c, func() core.Config {
		p, err := core.ApprovedReviewEnrollmentPeer(c)
		if err != nil {
			t.Fatal(err)
		}
		return p
	}()} {
		r := beeReleaseStartup{renewal: "window|previous"}
		if err := r.validateBaseAutomaticRelease("", "", cfg); err != nil {
			t.Fatal(err)
		}
		for _, change := range []func(*beeReleaseStartup){
			func(r *beeReleaseStartup) { r.renewal += "|brand-admin" },
			func(r *beeReleaseStartup) { r.workspaceMode = workspaceBridge },
			func(r *beeReleaseStartup) { r.workspaceActivation = "window" },
			func(r *beeReleaseStartup) { r.workstationSchema = "window" },
		} {
			bad := r
			change(&bad)
			if bad.validateBaseAutomaticRelease("", "", cfg) == nil {
				t.Fatal("unrelated automatic mutation accepted")
			}
		}
		if r.validateBaseAutomaticRelease("first-init", "", cfg) == nil || r.validateBaseAutomaticRelease("", "admin", cfg) == nil {
			t.Fatal("first-init accepted")
		}
	}
	c.SharedWorkload.WorkspaceScopes[0].BrandID = "changed-af"
	if (beeReleaseStartup{renewal: "window|previous"}).validateBaseAutomaticRelease("", "", c) == nil {
		t.Fatal("changed AF accepted")
	}
}

func TestApprovedReviewRenewalMarkerStillExpiresAndChecksTarget(t *testing.T) {
	before := sourceCommit
	sourceCommit = strings.Repeat("a", 40)
	t.Cleanup(func() { sourceCommit = before })
	c := approvedReviewCommandConfig()
	c.HA.SourceVersion = sourceCommit
	c.HA.ExpectedDatabaseFingerprint = strings.Repeat("b", 64)
	for _, test := range []struct {
		source, database string
		delta            time.Duration
		want             string
	}{
		{sourceCommit, c.HA.ExpectedDatabaseFingerprint, -time.Minute, ""},
		{strings.Repeat("c", 40), c.HA.ExpectedDatabaseFingerprint, time.Minute, ""},
		{sourceCommit, strings.Repeat("d", 64), time.Minute, "FIRST_INIT_TARGET_MISMATCH"},
	} {
		marker := test.source + "@" + test.database + "@" + time.Now().Add(test.delta).UTC().Format(time.RFC3339) + "|" + strings.Repeat("e", 40)
		err := (beeReleaseStartup{renewal: marker}).renewSource(context.Background(), c, nil, nil)
		if (err == nil) != (test.want == "") || err != nil && stderrCode(err) != test.want {
			t.Fatal("marker guard changed", err)
		}
	}
}
