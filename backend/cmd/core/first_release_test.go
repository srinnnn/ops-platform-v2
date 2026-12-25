package main

import (
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/srinnnn/ops-core/internal/core"
)

func TestBrandMasterInitializationCommandFailure(t *testing.T) {
	const missing = "BRAND_INITIALIZATION_CANDIDATES_UNAVAILABLE"
	if brandInitializationResult(nil) != nil {
		t.Fatal("success incorrectly reported as failure")
	}
	if got := stderrCode(brandInitializationResult(&core.APIError{Code: missing, Status: 503, Outcome: "NOT_APPLIED"})); got != missing {
		t.Fatal("missing roster not explained")
	}
	for _, err := range []error{
		errors.New(missing),
		errors.New("private diagnostic"),
		&core.APIError{Code: missing, Status: 503, Outcome: "UNKNOWN"},
		&core.APIError{Code: "private diagnostic", Status: 503, Outcome: "NOT_APPLIED"},
	} {
		if got := stderrCode(brandInitializationResult(err)); got != "OPERATION_FAILED" {
			t.Fatal("untrusted or ambiguous result exposed")
		}
	}
}

func TestFirstReleaseWindow(t *testing.T) {
	before := sourceCommit
	sourceCommit = strings.Repeat("a", 40)
	t.Cleanup(func() { sourceCommit = before })
	fp := strings.Repeat("b", 64)
	now := time.Now().UTC().Truncate(time.Second)
	cfg := core.Config{Mode: "test", DatabaseDriver: "postgres", HA: &core.HAConfig{
		ClusterID: "rsc-1zu-ops-core-sit", DeploymentEnvironment: "sit",
		SourceVersion: sourceCommit, ExpectedDatabaseFingerprint: fp,
	}, SecretProvider: &core.SecretProviderConfig{Type: "bee-env"}}
	for _, tc := range []struct {
		name, sha, target, code string
		minutes                 int
		active                  bool
	}{
		{"approved", sourceCommit, fp, "", 15, true},
		{"expired", sourceCommit, fp, "", -1, false},
		{"old-image", strings.Repeat("f", 40), fp, "", 15, false},
		{"unbounded", sourceCommit, fp, "FIRST_INIT_REQUEST_INVALID", 61, false},
		{"malformed", strings.Repeat("x", 40), fp, "FIRST_INIT_REQUEST_INVALID", 15, false},
		{"wrong-db", sourceCommit, strings.Repeat("c", 64), "FIRST_INIT_TARGET_MISMATCH", 15, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req := strings.Join([]string{tc.sha, tc.target, now.Add(time.Duration(tc.minutes) * time.Minute).Format(time.RFC3339)}, "@")
			end, err := firstReleaseWindow(cfg, req, now)
			if (!end.IsZero()) != tc.active || (err != nil) != (tc.code != "") || (err != nil && err.Error() != tc.code) {
				t.Fatalf("unexpected first release decision: deadline=%v err=%v", end, err)
			}
		})
	}
}
