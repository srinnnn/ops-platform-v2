package core

import (
	"strings"
	"testing"
	"time"
)

func TestSITSourceJobRequestLimits(t *testing.T) {
	at := time.Date(2026, 12, 17, 1, 0, 0, 0, time.UTC)
	src := strings.Repeat("a", 40)
	prior := strings.Repeat("b", 40)
	marker := src + "@" + sitWorkspaceDBFingerprint + "@" + at.Add(50*time.Minute).Format(time.RFC3339) + "|source-v2,apply,release-1," + prior + ",sha256:" + textHash("a") + ",sha256:" + textHash("b") + ","
	q, err := parseSITRelease(marker, "sit127-check", src, at)
	if err != nil || q.prior != prior || q.direction != "apply" || q.grant.Operation != "check" {
		t.Fatal("check rejected")
	}
	for _, r := range []struct {
		s, c, v string
		t       time.Time
	}{
		{marker, "sit127-restore", src, at}, {marker, "sit127-apply", src, at.Add(time.Hour)},
		{marker, "sit127-apply", src, at.Add(-time.Hour)}, {marker, "sit127-apply", prior, at},
		{strings.Replace(marker, sitWorkspaceDBFingerprint, textHash("other"), 1), "sit127-check", src, at},
		{strings.Replace(marker, prior, src, 1), "sit127-apply", src, at},
		{strings.Replace(marker, prior, sitNASPredecessorSource, 1), "sit127-check", src, at},
		{marker + "|additional", "sit127-check", src, at},
	} {
		if _, err := parseSITRelease(r.s, r.c, r.v, r.t); err == nil {
			t.Fatal("invalid marker accepted", r.c, r.t)
		}
	}
}
