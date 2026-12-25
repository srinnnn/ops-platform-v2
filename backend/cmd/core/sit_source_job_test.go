package main

import (
	"context"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/srinnnn/ops-core/internal/core"
	"github.com/srinnnn/ops-core/internal/logging"
)

func TestSITSourceJobSteps(t *testing.T) {
	const (
		before   = "SIT_SOURCE_PREVIOUS"
		current  = "SIT_SOURCE_CURRENT"
		restored = "SIT_SOURCE_RESTORED"
		changed  = "SIT_SOURCE_CHANGED_VERIFY_SEPARATELY"
		unknown  = "SIT_SOURCE_NOT_CONFIRMED"
	)
	for _, tc := range []struct {
		name, op, commands string
		responses          []string
		want, failure      string
	}{
		{"apply", "apply", "check apply check", []string{before, changed, current}, current, ""},
		{"restore", "restore", "check restore check", []string{current, changed, restored}, restored, ""},
		{"already applied", "apply", "check", []string{current}, current, ""},
		{"already restored", "restore", "check", []string{restored}, restored, ""},
		{"another replica applied", "apply", "check apply check", []string{before, current, current}, current, ""},
		{"another replica restored", "restore", "check restore check", []string{current, restored, restored}, restored, ""},
		{"lost ack and confirmed", "apply", "check apply check", []string{before, unknown, current}, current, ""},
		{"lost ack no replay", "apply", "check apply check", []string{before, unknown, before}, "", unknown},
		{"restore readback mismatch", "restore", "check restore check", []string{current, changed, current}, "", unknown},
		{"failed check", "apply", "check", []string{"SIT_HISTORY_UNKNOWN"}, "", "SIT_HISTORY_UNKNOWN"},
		{"changed conditions", "apply", "check apply", []string{before, "SIT_SOURCE_BUSY"}, "", "SIT_SOURCE_BUSY"},
		{"readback failed", "apply", "check apply check", []string{before, changed, unknown}, "", unknown},
		{"prevent reapplied rollback", "apply", "check", []string{restored}, "", "SIT_SOURCE_CONTRACT"},
		{"no restore before apply", "restore", "check", []string{before}, "", "SIT_SOURCE_CONTRACT"},
		{"wrong operation", "other", "", nil, "", "SIT_SOURCE_SCOPE"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var calls []string
			got, err := sitSourceJobSteps(tc.op, func(cmd string) (string, error) {
				if !strings.HasPrefix(cmd, "sit127-") || len(calls) >= len(tc.responses) {
					t.Fatalf("unexpected command %q", cmd)
				}
				code := tc.responses[len(calls)]
				calls = append(calls, strings.TrimPrefix(cmd, "sit127-"))
				switch code {
				case before, current, restored, changed:
					return sitSourceJobResult(cmd, code)
				default:
					return "", sitSourceJobFailure(code)
				}
			})
			if got != tc.want || strings.Join(calls, " ") != tc.commands ||
				(err == nil) != (tc.failure == "") || (err != nil && stderrCode(err) != tc.failure) {
				t.Fatalf("steps=%v, result=%q, err=%v", calls, got, err)
			}
		})
	}
}

func TestSITSourceJobCommandAndRedaction(t *testing.T) {
	old := sourceCommit
	sourceCommit = strings.Repeat("d", 40)
	t.Cleanup(func() { sourceCommit = old })
	for _, op := range []string{"sit127-check", "sit127-apply", "sit127-restore"} {
		cmd := sitSourceChild(context.Background(), op)
		want := []string{"/usr/local/bin/ops-core", "-command", op, "-config", "/etc/ops-core/config.json", "-sit127-source", sourceCommit}
		if cmd == nil || cmd.Path != want[0] || !slices.Equal(cmd.Args, want) {
			t.Fatal("unexpected executable or child arguments")
		}
	}
	if sitSourceChild(context.Background(), "serve") != nil {
		t.Fatal("unexpected command allowed")
	}
	for _, code := range []string{"SIT_SOURCE_CONTRACT", "SIT_HISTORY_BINDING", "SIT_HISTORY_FREEZE", "SIT_SOURCE_PREFLIGHT"} {
		if stderrCode(sitSourceJobFailure(code)) != code {
			t.Fatal("safe reason lost")
		}
	}
	for _, output := range []string{"SIT_SOURCE_CURRENT\nextra", "SIT_HISTORY_BINDING extra", "SIT_SOURCE_OTHER", "driver diagnostics", ""} {
		if stderrCode(sitSourceJobFailure(output)) != "SIT_SOURCE_NOT_CONFIRMED" {
			t.Fatal("unexpected stderr forwarded")
		}
		if code, err := sitSourceJobResult("sit127-check", output); code != "" || stderrCode(err) != "SIT_SOURCE_NOT_CONFIRMED" {
			t.Fatal("unexpected stdout forwarded")
		}
	}
	if _, err := sitSourceJobResult("sit127-check", "SIT_SOURCE_CHANGED_VERIFY_SEPARATELY"); err == nil {
		t.Fatal("preflight accepted write acknowledgement")
	}
	if _, err := sitSourceJobResult("sit127-restore", "SIT_SOURCE_CURRENT"); err == nil {
		t.Fatal("restore accepted apply acknowledgement")
	}
}

func TestSITSourceJobMarkerScope(t *testing.T) {
	old := sourceCommit
	sourceCommit = strings.Repeat("a", 40)
	t.Cleanup(func() { sourceCommit = old })
	base := approvedReviewCommandConfig(t)
	base.Mode, base.Logging = "production", &logging.Config{Env: "sit"}
	base.HA.SourceVersion, base.HA.ExpectedDatabaseFingerprint = sourceCommit, strings.Repeat("b", 64)
	five, err := core.ApprovedReviewEnrollmentPeer(base)
	if err != nil {
		t.Fatal(err)
	}
	prefix := sourceCommit + "@" + base.HA.ExpectedDatabaseFingerprint + "@"
	window := prefix + time.Now().Add(5*time.Minute).UTC().Format(time.RFC3339)
	payload := "|source-v2,apply,release-2," + strings.Repeat("c", 40) + ",sha256:" + strings.Repeat("d", 64) + ",sha256:" + strings.Repeat("e", 64) + ","
	marker := window + payload
	legacy := window + "|" + strings.Repeat("f", 40)
	if sitSourceJobMarked("") || sitSourceJobMarked(legacy) || sitSourceJobMarked(legacy+"|source-v2-admin") || !sitSourceJobMarked(marker) {
		t.Fatal("legacy or absent marker crossed the job boundary")
	}
	for _, op := range []string{"apply", "restore"} {
		for _, previous := range []string{"", strings.Repeat("f", 64)} {
			got, err := sitSourceJobOperation(five, strings.Replace(marker, ",apply,", ","+op+",", 1)+previous)
			if (err == nil) != core.BasePlatformDelivery() || err == nil && got != op {
				t.Fatalf("operation=%q, err=%v", got, err)
			}
		}
	}
	if _, err := sitSourceJobOperation(base, marker); err == nil {
		t.Fatal("two scopes accepted")
	}
	expired := prefix + time.Now().Add(-time.Minute).UTC().Format(time.RFC3339) + payload
	other := strings.Repeat("1", 40) + marker[40:]
	for _, stale := range []string{expired, other} {
		if err := (beeReleaseStartup{renewal: stale}).renewSource(context.Background(), five, nil, nil); err != nil {
			t.Fatal("stale marker must skip mutation", err)
		}
	}
	for _, bad := range []string{expired, other, marker + "|extra", marker + ",extra", strings.TrimSuffix(marker, ","),
		strings.Replace(marker, ",apply,", ",unknown,", 1), strings.Replace(marker, ",release-2,", ",,", 1)} {
		if _, err := sitSourceJobOperation(five, bad); err == nil {
			t.Fatal("invalid job marker accepted")
		}
	}
	five.SharedWorkload.WorkspaceScopes[0].BrandID = "changed"
	if _, err := sitSourceJobOperation(five, marker); err == nil {
		t.Fatal("changed five-scope deployment accepted")
	}
}
