package core

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"gorm.io/gorm"
)

func retentionTestApp(t *testing.T) *App {
	t.Helper()
	a := testApp(t)
	if err := MigrateStorageRetention(a.DB); err == nil {
		t.Fatal("missing workspace migration accepted")
	}
	for _, migrate := range []func(*gorm.DB) error{MigrateTaskBindings, MigrateTaskWorkspaces, MigrateStorageRetention, MigrateStorageRetention, Migrate} {
		if err := migrate(a.DB); err != nil {
			t.Fatal(err)
		}
	}
	return a
}

func TestStorageRetentionMigrationAndPolicy(t *testing.T) {
	cfg := Config{StorageRetention: &StorageRetentionConfig{AutoPruneEnabled: true}}
	p, err := EffectiveStorageRetention(cfg)
	if err != nil || p.BatchLimit != 200 || p.AutoPruneIntervalSeconds != 86400 || p.DraftTTLDays != 3 || p.DetailAndFileTTLDays != 180 {
		t.Fatal(p, err)
	}
	cfg.StorageRetention.AutoPruneIntervalSeconds = 59
	if _, err := EffectiveStorageRetention(cfg); err == nil {
		t.Fatal("invalid interval")
	}
	a := retentionTestApp(t)
	cfg = a.Config
	cfg.StorageRetention = &StorageRetentionConfig{BatchLimit: 5001}
	if err := cfg.Validate(); err == nil || err.Error() != "STORAGE_RETENTION_CONFIG_INVALID" {
		t.Fatalf("non-HA configuration validation: %v", err)
	}
	if err := a.DB.Migrator().DropIndex(&FileRetentionRecord{}, "ix_file_retention_state"); err != nil {
		t.Fatal(err)
	}
	if err := MigrateStorageRetention(a.DB); !errors.Is(err, errRetentionPartial) {
		t.Fatal(err)
	}
}

func TestStorageRetentionWorkspaceLifecycle(t *testing.T) {
	a := retentionTestApp(t)
	s := workspaceScope{service: "test", module: "P4", brand: "scope", app: "review"}
	for _, tc := range []struct{ name, initial, update string }{
		{"top", `{"retention_lifecycle":"COMMITTED","task":"legacy"}`, `{"retention_lifecycle":"TERMINAL"}`},
		{"nested", `{"task":{"retention_lifecycle":"COMMITTED"}}`, `{"task":{"retention_lifecycle":"TERMINAL"}}`},
		{"both", `{"retention_lifecycle":"DRAFT","task":{"retention_lifecycle":"COMMITTED"}}`, `{"retention_lifecycle":"TERMINAL","task":{"retention_lifecycle":"COMMITTED"}}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			row := retentionTestRow(t, a, tc.name, now(), "")
			track := func(payload string, create bool) WorkspaceRetentionRecord {
				t.Helper()
				row.Payload = workspaceJSON(payload)
				if err := trackWorkspace(a.DB, a.Config, s, row, create); err != nil {
					t.Fatal(err)
				}
				var rec WorkspaceRetentionRecord
				if err := a.DB.First(&rec, "task_key = ?", row.TaskKey).Error; err != nil {
					t.Fatal(err)
				}
				return rec
			}
			first := track(tc.initial, true)
			if first.LifecycleState != RetentionLifecycleCommitted || first.CommittedAt == nil || first.TerminalAt != nil {
				t.Fatal(first)
			}
			last := track(tc.update, false)
			if last.LifecycleState != RetentionLifecycleTerminal || last.TerminalAt == nil || last.CommittedAt == nil || !last.CommittedAt.Equal(*first.CommittedAt) {
				t.Fatal(last)
			}
		})
	}
}

func TestStorageRetentionServiceArchiveOriginal(t *testing.T) {
	seed := seedLegacyApp(t, "execute", "file.upload", "file.download")
	for _, migrate := range []func(*gorm.DB) error{MigrateTaskBindings, MigrateTaskWorkspaces, MigrateStorageRetention} {
		if err := migrate(seed.DB); err != nil {
			t.Fatal(err)
		}
	}
	cfg := seed.Config
	cfg.EnableLocal = false
	cfg.SharedNASRoot = t.TempDir()
	cfg.SharedWorkload = &SharedWorkloadConfig{ServiceID: "test-workload", SigningKeyRef: "test-signing"}
	vault := &MemoryVault{Values: map[string]string{"test-signing": base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{1}, 32))}}
	a, err := NewApp(cfg, seed.DB, vault, seed.Identity)
	if err != nil {
		t.Fatal(err)
	}
	trust := &archiveTestTrust{actor: "admin", revision: "revision-1", credential: newID()}
	a.SharedTaskTrust = trust
	scope := SharedTaskScope{ModuleID: "P4", BrandID: legacyWorkspaceScope.brand, ApplicationID: legacyWorkspaceScope.application, TaskID: "task-a"}
	issue := func(scope SharedTaskScope) string {
		t.Helper()
		body, err := json.Marshal(scope)
		if err != nil {
			t.Fatal(err)
		}
		return archiveTestRequest(t, a, "POST", "/service-credentials", trust.credential, bytes.NewReader(body), nil, 200)["access_token"].(string)
	}
	token := issue(scope)
	const path = "/service-file-uploads/retention-original"
	saved := archiveTestRequest(t, a, "PUT", path, token, strings.NewReader("abc"), map[string]string{
		"Content-Type": "application/octet-stream", "Content-Disposition": "attachment; filename=fixture.xlsx",
		"X-File-Role": "original", "X-File-SHA256": textHash("abc"), "X-File-Size": "3",
	}, 201)
	var file FileRecord
	if err := a.DB.First(&file, "id = ?", saved["file_id"]).Error; err != nil {
		t.Fatal(err)
	}
	rec := FileRetentionRecord{
		FileID: file.ID, StorageKey: file.StorageKey, BrandID: file.BrandID, ModuleID: file.ModuleID, ApplicationID: file.ApplicationID,
		TaskID: file.TaskID, OriginalSize: file.Size, OriginalSHA256: file.SHA256, PurgeReason: PurgeReasonRetentionExpired,
		RetentionState: FileRetentionPurgePendingFile,
	}
	if err := a.DB.Create(&rec).Error; err != nil {
		t.Fatal(err)
	}
	check := func(token string, status int, code string) {
		t.Helper()
		got := archiveTestRequest(t, a, "GET", path+"/content", token, nil, nil, status)
		if got["error"].(map[string]any)["code"] != code {
			t.Fatal(got)
		}
	}
	check(token, 410, "FILE_RETENTION_EXPIRED")
	if err := os.Remove(filepath.Join(cfg.SharedNASRoot, file.StorageKey)); err != nil {
		t.Fatal(err)
	}
	if err := a.DB.Model(&rec).Updates(map[string]any{"retention_state": FileRetentionPurged, "purged_at": now()}).Error; err != nil {
		t.Fatal(err)
	}
	check(token, 410, "FILE_RETENTION_EXPIRED")
	scope.TaskID = "task-b"
	check(issue(scope), 404, "ARCHIVE_RECEIPT_NOT_FOUND")
	trust.revision = "revision-2"
	check(token, 403, "PERMISSION_DENIED")
}

func retentionTestRow(t *testing.T, a *App, task string, at time.Time, state string) serviceTaskWorkspace {
	t.Helper()
	s := workspaceScope{service: "test", module: "P4", brand: "scope", app: "review"}
	row := serviceTaskWorkspace{TaskKey: s.key("task", task), TaskID: task, EmployeeID: "user", EmployeeScope: s.key("employee", "user"), OwnerKey: s.key("request", "user", task), Revision: 1, Payload: `{"large":true}`, Summary: `{ "preserved": true }`, IdempotencyKey: task, RequestSHA256: textHash(task)}
	if err := a.DB.Create(&row).Error; err != nil {
		t.Fatal(err)
	}
	if state != "" {
		policy, _ := EffectiveStorageRetention(a.Config)
		rec := newRetentionRecord(row, s, policy, at)
		rec.advance(state, at)
		if err := a.DB.Create(&rec).Error; err != nil {
			t.Fatal(err)
		}
	}
	return row
}

func retentionTestFile(t *testing.T, a *App, task, key string, at time.Time) FileRecord {
	t.Helper()
	f := FileRecord{ID: newID(), BrandID: "scope", ApplicationID: "review", ModuleID: "P4", TaskID: task, CreatedBy: "user", CreatedAt: at, LineageID: newID(), Size: 3, SHA256: textHash("abc"), StorageKey: key}
	if err := a.DB.Create(&f).Error; err != nil {
		t.Fatal(err)
	}
	return f
}

func TestStorageRetentionRetryAndVisibility(t *testing.T) {
	a := retentionTestApp(t)
	at := now().AddDate(0, 0, -180)
	row := retentionTestRow(t, a, "finished", at, RetentionLifecycleTerminal)
	f := retentionTestFile(t, a, row.TaskID, newID(), at)
	path := filepath.Join(a.Config.StorageRoot, f.StorageKey)
	if err := os.WriteFile(path, []byte("abc"), 0600); err != nil {
		t.Fatal(err)
	}
	cfg := a.Config
	cfg.EnableLocal = false
	report, err := PruneStorageRetention(context.Background(), cfg, a.DB, StorageRetentionPruneOptions{})
	if err != nil || report.PendingFileFailures != 1 || report.PrunedDetails != 1 {
		t.Fatal(report, err)
	}
	var api *APIError
	if err := checkFileRetention(a.DB, f.ID); !errors.As(err, &api) || api.Status != 410 {
		t.Fatal(err)
	}
	var after serviceTaskWorkspace
	if err := a.DB.First(&after, row.SequenceID).Error; err != nil || after.Summary != row.Summary || after.Revision != 2 {
		t.Fatal(after, err)
	}
	var count int64
	if err := a.DB.Model(&AuditEvent{}).Where("action = ?", "storage.retention.detail_and_file_pruned").Count(&count).Error; err != nil || count != 1 {
		t.Fatal(count, err)
	}
	report, err = PruneStorageRetention(context.Background(), a.Config, a.DB, StorageRetentionPruneOptions{DryRun: true})
	if err != nil || report.RetriedPendingFiles != 0 {
		t.Fatal(report, err)
	}
	if _, err := os.Stat(path); err != nil {
		t.Fatal(err)
	}
	report, err = PruneStorageRetention(context.Background(), a.Config, a.DB, StorageRetentionPruneOptions{})
	if err != nil || report.RetriedPendingFiles != 1 || report.PurgedFiles != 1 || report.ReclaimedBytes != 3 || report.PrunedDetails != 0 {
		t.Fatal(report, err)
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatal(err)
	}
}

func TestStorageRetentionSharedKeyAndInflight(t *testing.T) {
	a := retentionTestApp(t)
	// A historical database may lack today's unique storage key constraint.
	if err := a.DB.Migrator().DropIndex(&FileRecord{}, "idx_file_records_storage_key"); err != nil {
		t.Fatal(err)
	}
	old := now().AddDate(0, 0, -181)
	retentionTestRow(t, a, "draft", old, RetentionLifecycleDraft)
	retentionTestRow(t, a, "scheduled", old, RetentionLifecycleDraft)
	retentionTestRow(t, a, "leased", old, RetentionLifecycleTerminal)
	key := newID()
	path := filepath.Join(a.Config.StorageRoot, key)
	if err := os.WriteFile(path, []byte("abc"), 0600); err != nil {
		t.Fatal(err)
	}
	retentionTestFile(t, a, "draft", key, old)
	other := retentionTestFile(t, a, "scheduled", key, old)
	if err := a.DB.Create(&reviewSchedule{ID: newID(), BrandID: "scope", ApplicationID: "review", TaskID: "scheduled", Status: "SCHEDULED", DueAt: old}).Error; err != nil {
		t.Fatal(err)
	}
	until := now().Add(time.Hour)
	if err := a.DB.Create(&Execution{ID: newID(), BrandID: "scope", EmployeeID: "user", Envelope: map[string]any{"task_id": "leased"}, State: "EXECUTION_COMPLETED", LeaseExpiresAt: &until, CreatedAt: old}).Error; err != nil {
		t.Fatal(err)
	}
	for _, dry := range []bool{true, false} {
		report, err := PruneStorageRetention(context.Background(), a.Config, a.DB, StorageRetentionPruneOptions{DryRun: dry})
		if err != nil || report.SkippedSharedStorageKeyCount != 1 || report.ProtectedInflightCount != 2 || report.PrunedDetails != 0 || report.EligibleDrafts != 1 {
			t.Fatal(report, err)
		}
		if err := checkFileRetention(a.DB, other.ID); err != nil {
			t.Fatal(err)
		}
		if _, err := os.Stat(path); err != nil {
			t.Fatal(err)
		}
	}
}
