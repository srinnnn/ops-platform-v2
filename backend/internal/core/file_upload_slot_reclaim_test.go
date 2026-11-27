package core

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"gorm.io/gorm"
)

func TestRecoverExpiredIntentWithoutJournalReleasesSlot(t *testing.T) {
	a := testApp(t)
	past := now().Add(-2 * uploadIntentTTL)
	for slot := 1; slot <= maxPendingUploads; slot++ {
		intent := FileUploadIntent{Slot: slot, StorageKey: newID(), ExpiresAt: past, Phase: uploadStaging}
		if err := a.DB.Create(&intent).Error; err != nil {
			t.Fatal(err)
		}
	}
	recovered, err := RecoverLocalUploads(context.Background(), a.Config, a.DB)
	if err != nil || recovered != maxPendingUploads {
		t.Fatalf("recovered %d intents: %v", recovered, err)
	}
	var count int64
	if err := a.DB.Model(&FileUploadIntent{}).Count(&count).Error; err != nil || count != 0 {
		t.Fatalf("intents retained: %d %v", count, err)
	}
	if err := reserveUpload(context.Background(), a.DB, newID()); err != nil {
		t.Fatalf("slot was not released: %v", err)
	}
}

func TestRecoverLeavesLiveIntentReserved(t *testing.T) {
	a := testApp(t)
	intent := FileUploadIntent{Slot: 1, StorageKey: newID(), ExpiresAt: now().Add(uploadIntentTTL), Phase: uploadStaging}
	if err := a.DB.Create(&intent).Error; err != nil {
		t.Fatal(err)
	}
	recovered, err := RecoverLocalUploads(context.Background(), a.Config, a.DB)
	if err != nil || recovered != 0 {
		t.Fatalf("live intent reclaimed: %d %v", recovered, err)
	}
	var count int64
	if err := a.DB.Model(&FileUploadIntent{}).Count(&count).Error; err != nil || count != 1 {
		t.Fatalf("live intent removed: %d %v", count, err)
	}
}

func TestRecoverExpiredIntentRemovesJournal(t *testing.T) {
	a := testApp(t)
	key := newID()
	journal := filepath.Join(a.Config.StorageRoot, uploadJournal, key)
	if err := os.MkdirAll(journal, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(journal, "body.part"), []byte("partial upload"), 0600); err != nil {
		t.Fatal(err)
	}
	past := now().Add(-2 * uploadIntentTTL)
	if err := os.Chtimes(journal, past, past); err != nil {
		t.Fatal(err)
	}
	if err := a.DB.Create(&FileUploadIntent{Slot: 1, StorageKey: key, ExpiresAt: past, Phase: uploadStaging}).Error; err != nil {
		t.Fatal(err)
	}
	recovered, err := RecoverLocalUploads(context.Background(), a.Config, a.DB)
	if err != nil || recovered != 1 {
		t.Fatalf("recovered %d intents: %v", recovered, err)
	}
	if _, err := os.Stat(journal); !os.IsNotExist(err) {
		t.Fatalf("journal retained: %v", err)
	}
	var count int64
	if err := a.DB.Model(&FileUploadIntent{}).Count(&count).Error; err != nil || count != 0 {
		t.Fatalf("intent retained: %d %v", count, err)
	}
}

// A published record whose file vanished is an integrity failure, not a slot
// that may be silently reused.
func TestRecoverKeepsIntentWhenPublishedFileIsMissing(t *testing.T) {
	a := testApp(t)
	key := newID()
	if err := a.DB.Create(&FileUploadIntent{Slot: 1, StorageKey: key, ExpiresAt: now().Add(-2 * uploadIntentTTL), Phase: uploadStaging}).Error; err != nil {
		t.Fatal(err)
	}
	record := FileRecord{ID: newID(), StorageKey: key, SHA256: strings.Repeat("0", 64), LineageID: newID(), Version: 1, CreatedAt: now()}
	if err := a.DB.Create(&record).Error; err != nil {
		t.Fatal(err)
	}
	recovered, err := RecoverLocalUploads(context.Background(), a.Config, a.DB)
	if err == nil {
		t.Fatal("missing published file was not reported")
	}
	if recovered != 0 {
		t.Fatalf("reclaimed %d intents despite the integrity failure", recovered)
	}
	var count int64
	if err := a.DB.Model(&FileUploadIntent{}).Count(&count).Error; err != nil || count != 1 {
		t.Fatalf("intent was dropped: %d %v", count, err)
	}
}

// Invalid committed metadata must retain the intent and the published file,
// whether or not the journal still holds a sealed copy.
func TestRecoverKeepsIntentWhenPublishedIntegrityCheckFails(t *testing.T) {
	content := []byte("published attachment")
	size := int64(len(content))
	sum := sha256.Sum256(content)
	hash := hex.EncodeToString(sum[:])
	for _, tc := range []struct {
		name string
		hash string
		size int64
	}{
		{"hash-mismatch", strings.Repeat("a", 64), size},
		{"empty-hash", "", size},
		{"size-mismatch", hash, size + 1},
	} {
		for _, journalState := range []string{"with-journal", "without-journal"} {
			t.Run(tc.name+"/"+journalState, func(t *testing.T) {
				a := testApp(t)
				key := newID()
				published := filepath.Join(a.Config.StorageRoot, key)
				if err := os.WriteFile(published, content, 0600); err != nil {
					t.Fatal(err)
				}
				past := now().Add(-2 * uploadIntentTTL)
				journal := filepath.Join(a.Config.StorageRoot, uploadJournal, key)
				sealed := filepath.Join(journal, "body.sealed")
				if journalState == "with-journal" {
					if err := os.MkdirAll(journal, 0700); err != nil {
						t.Fatal(err)
					}
					if err := os.Link(published, sealed); err != nil {
						t.Fatal(err)
					}
					if err := os.Chtimes(journal, past, past); err != nil {
						t.Fatal(err)
					}
				}
				intent := FileUploadIntent{Slot: 1, StorageKey: key, ExpiresAt: past, Phase: uploadStaging}
				if err := a.DB.Create(&intent).Error; err != nil {
					t.Fatal(err)
				}
				record := FileRecord{ID: newID(), StorageKey: key, Size: tc.size, SHA256: tc.hash, LineageID: newID(), Version: 1, CreatedAt: now()}
				if err := a.DB.Create(&record).Error; err != nil {
					t.Fatal(err)
				}

				recovered, err := RecoverLocalUploads(context.Background(), a.Config, a.DB)
				var api *APIError
				if recovered != 0 || !errors.As(err, &api) || api.Code != "FILE_INTEGRITY_ERROR" || api.Status != 503 {
					t.Fatalf("recovered %d intents, error %v; want 0 and FILE_INTEGRITY_ERROR (503)", recovered, err)
				}
				var retained FileUploadIntent
				if err := a.DB.First(&retained, "storage_key = ?", key).Error; err != nil || retained.Phase != uploadStaging {
					t.Fatalf("intent missing or modified: phase %q, error %v", retained.Phase, err)
				}
				if got, err := os.ReadFile(published); err != nil || string(got) != string(content) {
					t.Fatalf("published file missing or modified: %v", err)
				}
				if journalState == "with-journal" {
					if got, err := os.ReadFile(sealed); err != nil || string(got) != string(content) {
						t.Fatalf("sealed evidence missing or modified: %v", err)
					}
				}
			})
		}
	}
}

// A published key without a FileRecord or proof cannot be attributed. Keep the
// intent instead of freeing a slot that may still own an unreferenced file.
func TestRecoverKeepsIntentWhenUnrecordedFileExists(t *testing.T) {
	a := testApp(t)
	key := newID()
	if err := os.WriteFile(filepath.Join(a.Config.StorageRoot, key), []byte("orphan"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := a.DB.Create(&FileUploadIntent{Slot: 1, StorageKey: key, ExpiresAt: now().Add(-2 * uploadIntentTTL), Phase: uploadStaging}).Error; err != nil {
		t.Fatal(err)
	}
	recovered, err := RecoverLocalUploads(context.Background(), a.Config, a.DB)
	if err == nil {
		t.Fatal("unrecorded published file was not reported")
	}
	if recovered != 0 {
		t.Fatalf("reclaimed %d intents despite the unattributed file", recovered)
	}
	var count int64
	if err := a.DB.Model(&FileUploadIntent{}).Count(&count).Error; err != nil || count != 1 {
		t.Fatalf("intent was dropped: %d %v", count, err)
	}
}

// A stale intent whose published file still matches its record can release the
// slot.
func TestRecoverReleasesIntentWhenPublishedFileIsIntact(t *testing.T) {
	a := testApp(t)
	key := newID()
	content := []byte("published attachment")
	if err := os.WriteFile(filepath.Join(a.Config.StorageRoot, key), content, 0600); err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(content)
	if err := a.DB.Create(&FileUploadIntent{Slot: 1, StorageKey: key, ExpiresAt: now().Add(-2 * uploadIntentTTL), Phase: uploadStaging}).Error; err != nil {
		t.Fatal(err)
	}
	record := FileRecord{ID: newID(), StorageKey: key, Size: int64(len(content)), SHA256: hex.EncodeToString(sum[:]), LineageID: newID(), Version: 1, CreatedAt: now()}
	if err := a.DB.Create(&record).Error; err != nil {
		t.Fatal(err)
	}
	recovered, err := RecoverLocalUploads(context.Background(), a.Config, a.DB)
	if err != nil || recovered != 1 {
		t.Fatalf("recovered %d intents: %v", recovered, err)
	}
	var count int64
	if err := a.DB.Model(&FileUploadIntent{}).Count(&count).Error; err != nil || count != 0 {
		t.Fatalf("intent retained: %d %v", count, err)
	}
	var stored FileRecord
	if err := a.DB.First(&stored, "storage_key = ?", key).Error; err != nil || stored.ID != record.ID {
		t.Fatalf("published record was modified: %v", err)
	}
}

func TestProbeLocalUploadStorageSucceeds(t *testing.T) {
	a := testApp(t)
	if err := ProbeLocalUploadStorage(a.Config); err != nil {
		t.Fatalf("probe failed on a hard link capable root: %v", err)
	}
	entries, err := os.ReadDir(filepath.Join(a.Config.StorageRoot, uploadJournal))
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 0 {
		t.Fatalf("probe left %d journal entries", len(entries))
	}
}

func TestUploadReadTimeoutIsClassified(t *testing.T) {
	ctx, cancel := context.WithDeadline(context.Background(), time.Now().Add(-time.Second))
	defer cancel()
	var api *APIError
	if !errors.As(uploadReadError(ctx, gorm.ErrInvalidDB), &api) || api.Code != "UPLOAD_TIMEOUT" || api.Status != 408 {
		t.Fatalf("timeout was not classified: %+v", api)
	}
}
