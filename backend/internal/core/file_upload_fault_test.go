package core

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"gorm.io/gorm"
)

func TestUploadDatabaseFailuresLeaveNoPublishedBody(t *testing.T) {
	for _, table := range []string{"file_records", "audit_events"} {
		t.Run(table, func(t *testing.T) {
			app, brand := fileTestApp(t)
			const callback = "test:upload_db_failure"
			if err := app.DB.Callback().Create().Before("gorm:create").Register(callback, func(tx *gorm.DB) {
				if tx.Statement.Table == table {
					tx.AddError(errors.New("synthetic write failure"))
				}
			}); err != nil {
				t.Fatal(err)
			}
			key := newID()
			status, _ := sfUpload(app, brand, key, "synthetic evidence")
			if err := app.DB.Callback().Create().Remove(callback); err != nil {
				t.Fatal(err)
			}
			if status != 503 {
				t.Fatalf("got HTTP %d, want 503", status)
			}
			entries, err := os.ReadDir(app.Config.StorageRoot)
			if err != nil {
				t.Fatal(err)
			}
			for _, entry := range entries {
				if !entry.IsDir() {
					t.Fatalf("failed upload left a published body: %s", entry.Name())
				}
			}
			var count int64
			if err := app.DB.Model(&FileRecord{}).Count(&count).Error; err != nil || count != 0 {
				t.Fatalf("failed upload persisted metadata: %d %v", count, err)
			}
			status, _ = sfUpload(app, brand, key, "synthetic evidence")
			if status != 201 {
				t.Fatalf("retry after rollback returned %d", status)
			}
		})
	}
}

func TestUploadTemporaryFileAndRenameFailures(t *testing.T) {
	for _, mode := range []string{"temp-open", "rename", "destination-exists"} {
		t.Run(mode, func(t *testing.T) {
			app, brand := fileTestApp(t)
			const callback = "test:upload_disk_failure"
			var collided string
			if err := app.DB.Callback().Create().Before("gorm:create").Register(callback, func(tx *gorm.DB) {
				if tx.Statement.Table == "file_upload_intents" && mode == "temp-open" {
					intent := tx.Statement.Dest.(*FileUploadIntent)
					part := filepath.Join(app.Config.StorageRoot, uploadJournal, intent.StorageKey, "body.part")
					if err := os.WriteFile(part, []byte("blocked temporary file"), 0600); err != nil {
						t.Fatal(err)
					}
				}
				if tx.Statement.Table != "file_records" {
					return
				}
				row := tx.Statement.Dest.(*FileRecord)
				switch mode {
				case "rename":
					if err := os.Remove(filepath.Join(app.Config.StorageRoot, uploadJournal, row.StorageKey, "body.part")); err != nil {
						t.Fatal(err)
					}
				case "destination-exists":
					collided = filepath.Join(app.Config.StorageRoot, row.StorageKey)
					if err := os.WriteFile(collided, []byte("existing evidence"), 0600); err != nil {
						t.Fatal(err)
					}
				}
			}); err != nil {
				t.Fatal(err)
			}
			status, _ := sfUpload(app, brand, newID(), "synthetic evidence")
			if status != 503 {
				t.Fatalf("got HTTP %d, want 503", status)
			}
			requireUploadTestFileCount(t, app, 0)
			if mode != "destination-exists" {
				requireNoUploadDirectories(t, app)
				var count int64
				if err := app.DB.Model(&FileUploadIntent{}).Count(&count).Error; err != nil || count != 0 {
					t.Fatalf("failed upload retained %d intents: %v", count, err)
				}
				return
			}

			// Recovery preserves both files and the intent when the existing
			// destination is not owned by the failed upload.
			var intent FileUploadIntent
			if err := app.DB.First(&intent, "storage_key = ?", filepath.Base(collided)).Error; err != nil {
				t.Fatalf("collision intent was lost: %v", err)
			}
			data, err := os.ReadFile(collided)
			if err != nil || string(data) != "existing evidence" {
				t.Fatalf("existing file was overwritten or removed: %v", err)
			}
			sealed := filepath.Join(app.Config.StorageRoot, uploadJournal, intent.StorageKey, "body.sealed")
			data, err = os.ReadFile(sealed)
			if err != nil || string(data) != "synthetic evidence" {
				t.Fatalf("sealed upload evidence was changed or removed: %v", err)
			}
		})
	}
	// A read-only file reproduces an OS write failure without exhausting disk.
	p := filepath.Join(t.TempDir(), "read-only")
	if err := os.WriteFile(p, nil, 0600); err != nil {
		t.Fatal(err)
	}
	file, err := os.Open(p)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	var api *APIError
	if _, err := (uploadDiskWriter{file, context.Background()}).Write([]byte("synthetic")); !errors.As(err, &api) || api.Status != 503 {
		t.Fatalf("write failure did not return sanitized 503: %v", err)
	}
}
