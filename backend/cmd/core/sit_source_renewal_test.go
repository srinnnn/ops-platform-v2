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
