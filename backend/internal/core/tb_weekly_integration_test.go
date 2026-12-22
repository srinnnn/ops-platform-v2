package core

import (
	"context"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"testing"
	"time"
)

// Opt in with OPS_TB_WEEKLY_TEST_PYTHON pointing to a Functions test interpreter.
// The Core server, sessions, database, storage and employee grants are test-only.
func TestChannelWeeklyP1Integration(t *testing.T) {
	python := os.Getenv("OPS_TB_WEEKLY_TEST_PYTHON")
	if python == "" {
		t.Skip("set OPS_TB_WEEKLY_TEST_PYTHON to run the local P1 integration")
	}
	if !filepath.IsAbs(python) {
		t.Fatal("OPS_TB_WEEKLY_TEST_PYTHON must be an absolute path")
	}
	app := weeklyTestApp(t)
	app.Identity = &SessionIdentity{}
	for _, employee := range []string{"user", "peer", "admin"} {
		session := LoginSession{EmployeeID: employee, Active: true, ExpiresAt: now().Add(5 * time.Minute),
			SessionHash: textHash("weekly-login-" + employee), CSRFHash: textHash("weekly-csrf-" + employee)}
		if err := app.DB.Create(&session).Error; err != nil {
			t.Fatal(err)
		}
	}
	viewer := slices.DeleteFunc(slices.Clone(weeklyTestActions), func(action string) bool { return action == "edit" })
	if err := app.DB.Model(&Grant{}).Where("id = ?", "weekly-peer").Updates(Grant{Actions: viewer}).Error; err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(app)
	defer server.Close()
	ctx, cancel := context.WithTimeout(t.Context(), 4*time.Minute)
	defer cancel()
	script := filepath.Join("..", "..", "..", "functions", "tests", "tb_weekly_live.py")
	cmd := exec.CommandContext(ctx, python, "-B", "-s", "-X", "utf8", script, server.URL, app.Config.PublicOrigin, weeklyTestBrand, t.TempDir())
	output, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("P1 integration: %v\n%s", err, output)
	}
	t.Logf("%s", output)

	// One recovery, two reports and one preview each read an original.
	// Count employee downloads separately.
	for _, check := range []struct {
		source, action string
		want           int64
	}{
		{"ops-p1-data", "file.upload", 4},
		{"ops-p1-data", "file.download", 4},
		{"ops-core", "file.download", 2},
		{"ops-core", "channel_weekly.rules.publish", 1},
		{"ops-core", "workspace.create", 1},
	} {
		var count int64
		if err := app.DB.Model(&AuditEvent{}).Where("brand_id = ? AND application_id = ? AND actor_id = ? AND action = ? AND source = ?",
			weeklyTestBrand, tbChannelWeeklyApp, "user", check.action, check.source).Count(&count).Error; err != nil || count != check.want {
			t.Fatalf("Core %s %s: got %d, want %d, err=%v", check.source, check.action, count, check.want, err)
		}
	}
	var files int64
	if err := app.DB.Model(&FileRecord{}).Count(&files).Error; err != nil || files != 4 {
		t.Fatalf("expected exactly two input archives and two results, got %d (%v)", files, err)
	}
}
