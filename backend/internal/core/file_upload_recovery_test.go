package core

import (
	"context"
	"database/sql"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"gorm.io/gorm"
)

type uploadCommitPool struct {
	*sql.DB
	mode   string
	begins int
}

func (p *uploadCommitPool) BeginTx(ctx context.Context, opts *sql.TxOptions) (gorm.ConnPool, error) {
	tx, err := p.DB.BeginTx(ctx, opts)
	if err != nil {
		return nil, err
	}
	p.begins++
	if p.begins != 2 {
		return tx, nil
	}
	return &uploadCommitTx{tx, p.mode}, nil
}

type uploadCommitTx struct {
	*sql.Tx
	mode string
}

func (tx uploadCommitTx) Commit() error {
	switch tx.mode {
	case "crash-before-commit":
		os.Exit(0)
	case "rolled-back":
		if err := tx.Rollback(); err != nil {
			return err
		}
	default:
		if err := tx.Tx.Commit(); err != nil {
			return err
		}
		if tx.mode == "crash-after-commit" {
			os.Exit(0)
		}
	}
	return errors.New("synthetic upload commit receipt lost")
}

func installUploadCommitFault(t *testing.T, app *App, mode string) *uploadCommitPool {
	t.Helper()
	pool, err := app.DB.DB()
	if err != nil {
		t.Fatal(err)
	}
	fault := &uploadCommitPool{DB: pool, mode: mode}
	db := app.DB.Session(&gorm.Session{NewDB: true, Initialized: true})
	db.Statement.ConnPool = fault
	app.DB = db
	return fault
}

func assertUploadRecovery(t *testing.T, app *App, committed bool) {
	t.Helper()
	var intent FileUploadIntent
	if err := app.DB.First(&intent).Error; err != nil {
		t.Fatalf("missing durable intent after interruption: %v", err)
	}
	final := filepath.Join(app.Config.StorageRoot, intent.StorageKey)
	proof := filepath.Join(app.Config.StorageRoot, uploadJournal, intent.StorageKey, "body.sealed")
	before, err := os.ReadFile(final)
	if err != nil || string(before) != "interrupted upload" {
		t.Fatalf("published file was removed before readback: %q %v", before, err)
	}
	if data, err := os.ReadFile(proof); err != nil || string(data) != string(before) {
		t.Fatal("no durable ownership proof", err)
	}
	if n, err := RecoverLocalUploads(context.Background(), app.Config, app.DB); err != nil || n != 0 {
		t.Fatalf("fresh intent was reclaimed: %d %v", n, err)
	}
	past := now().Add(-2 * uploadIntentTTL)
	if err := app.DB.Model(&FileUploadIntent{}).Where("storage_key = ?", intent.StorageKey).Update("expires_at", past).Error; err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(filepath.Dir(proof), past, past); err != nil {
		t.Fatal(err)
	}
	unrelated := filepath.Join(app.Config.StorageRoot, "operator-evidence")
	if err := os.WriteFile(unrelated, []byte("preserve"), 0600); err != nil {
		t.Fatal(err)
	}
	const callback = "test:recovery_outcome_unavailable"
	if err := app.DB.Callback().Query().Before("gorm:query").Register(callback, func(tx *gorm.DB) {
		if tx.Statement.Table == "file_records" {
			tx.AddError(errors.New("synthetic outcome lookup failure"))
		}
	}); err != nil {
		t.Fatal(err)
	}
	if n, err := RecoverLocalUploads(context.Background(), app.Config, app.DB); err == nil || n != 0 {
		t.Fatalf("recovery proceeded without a database outcome: %d %v", n, err)
	}
	if err := app.DB.Callback().Query().Remove(callback); err != nil {
		t.Fatal(err)
	}
	if data, err := os.ReadFile(final); err != nil || string(data) != string(before) {
		t.Fatal("failed database readback removed the final file", err)
	}
	if n, err := RecoverLocalUploads(context.Background(), app.Config, app.DB); err != nil || n != 1 {
		t.Fatalf("recovery did not resolve the intent: %d %v", n, err)
	}
	if n, err := RecoverLocalUploads(context.Background(), app.Config, app.DB); err != nil || n != 0 {
		t.Fatalf("recovery was not idempotent: %d %v", n, err)
	}
	var count int64
	if err := app.DB.Model(&FileUploadIntent{}).Count(&count).Error; err != nil || count != 0 {
		t.Fatalf("slot was not released: %d %v", count, err)
	}
	if data, err := os.ReadFile(unrelated); err != nil || string(data) != "preserve" {
		t.Fatal("unowned file was modified", err)
	}
	if _, err := os.Stat(proof); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("temporary proof not removed", err)
	}
	if err := app.DB.Model(&FileRecord{}).Where("storage_key = ?", intent.StorageKey).Count(&count).Error; err != nil {
		t.Fatal(err)
	}
	after, err := os.ReadFile(final)
	if committed {
		if count != 1 || err != nil || string(after) != string(before) {
			t.Fatalf("committed file was not retained: rows=%d err=%v", count, err)
		}
	} else if count != 0 || !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("confirmed orphan was not cleaned: rows=%d err=%v", count, err)
	}
}

func TestUploadUnknownCommitRecoveryPreservesOnlyCommittedFiles(t *testing.T) {
	for _, mode := range []string{"committed", "rolled-back"} {
		t.Run(mode, func(t *testing.T) {
			app, brand := fileTestApp(t)
			db := app.DB
			fault := installUploadCommitFault(t, app, mode)
			key := newID()
			status, result := sfUpload(app, brand, key, "interrupted upload")
			app.DB = db
			if status != 503 || fault.begins != 2 {
				t.Fatalf("commit fault did not stop at publication: HTTP=%d tx=%d", status, fault.begins)
			}
			if failure := result["error"].(map[string]any); failure["outcome"] != "UNKNOWN" {
				t.Fatalf("commit failure was not unknown: %v", failure)
			}
			assertUploadRecovery(t, app, mode == "committed")
			status, _ = sfUpload(app, brand, key, "interrupted upload")
			if status != 201 {
				t.Fatalf("original key did not recover: %d", status)
			}
			var count int64
			if err := app.DB.Model(&FileRecord{}).Count(&count).Error; err != nil || count != 1 {
				t.Fatalf("same key persisted %d records: %v", count, err)
			}
		})
	}
}

func lifecycleDiskApp(t *testing.T, dir string) (*App, *sql.DB) {
	t.Helper()
	config := Config{Mode: "test", DatabaseDriver: "sqlite", DatabaseDSN: filepath.Join(dir, "core.sqlite"), StorageRoot: filepath.Join(dir, "storage"), EnableLocal: true}
	vault := &MemoryVault{}
	db, err := OpenDB(config, vault)
	if err != nil {
		t.Fatal(err)
	}
	pool, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	id := &SyntheticIdentity{Principals: map[string]Principal{"admin": {Kind: "employee", Subject: "admin", EmployeeID: "admin"}}}
	app, err := NewApp(config, db, vault, id)
	if err != nil {
		_ = pool.Close()
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = pool.Close() })
	return app, pool
}

func TestUploadLifecycleProcessHelper(t *testing.T) {
	mode := os.Getenv("OPS_CORE_SYNTHETIC_UPLOAD_CRASH")
	if mode == "" {
		t.Skip("subprocess entry point")
	}
	if mode != "crash-before-commit" && mode != "crash-after-commit" {
		t.Fatal("unexpected crash phase")
	}
	app, _ := lifecycleDiskApp(t, os.Getenv("OPS_CORE_SYNTHETIC_UPLOAD_DIR"))
	installUploadCommitFault(t, app, mode)
	status, _ := sfUpload(app, os.Getenv("OPS_CORE_SYNTHETIC_UPLOAD_BRAND"), "crash-test", "interrupted upload")
	t.Fatalf("upload unexpectedly returned: HTTP %d", status)
}

func TestUploadProcessInterruptionRecoverableBeforeAndAfterCommit(t *testing.T) {
	for _, mode := range []string{"crash-before-commit", "crash-after-commit"} {
		t.Run(mode, func(t *testing.T) {
			dir := t.TempDir()
			app, pool := lifecycleDiskApp(t, dir)
			if err := Migrate(app.DB); err != nil {
				t.Fatal(err)
			}
			if err := app.DB.Create(&[]Employee{{ID: "admin", Name: "Admin", Status: "ACTIVE", Superadmin: true, Revision: 1}, {ID: "user", Name: "User", Status: "ACTIVE", Revision: 1}}).Error; err != nil {
				t.Fatal(err)
			}
			brand := mgSeed(t, app)
			var catalog Application
			if err := app.DB.First(&catalog, "id = ?", "daily").Error; err != nil {
				t.Fatal(err)
			}
			catalog.Actions = append(catalog.Actions, "file.upload")
			if err := app.DB.Save(&catalog).Error; err != nil {
				t.Fatal(err)
			}
			if err := pool.Close(); err != nil {
				t.Fatal(err)
			}
			ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
			defer cancel()
			cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestUploadLifecycleProcessHelper$")
			cmd.Env = append(os.Environ(), "OPS_CORE_SYNTHETIC_UPLOAD_CRASH="+mode, "OPS_CORE_SYNTHETIC_UPLOAD_DIR="+dir, "OPS_CORE_SYNTHETIC_UPLOAD_BRAND="+brand)
			if output, err := cmd.CombinedOutput(); err != nil {
				t.Fatalf("upload process did not reach the interruption point: %v %s", err, output)
			}
			restarted, _ := lifecycleDiskApp(t, dir)
			assertUploadRecovery(t, restarted, mode == "crash-after-commit")
		})
	}
}
