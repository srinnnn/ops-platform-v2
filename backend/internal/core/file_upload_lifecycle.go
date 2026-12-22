package core

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"strings"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

const (
	uploadJournal     = ".ops-core-uploads"
	maxPendingUploads = 12
	// recoveryJournalScanLimit bounds one recovery run; repeated runs continue
	// where the previous one stopped.
	recoveryJournalScanLimit = 256
	uploadBodyTimeout        = 20 * time.Second
	uploadIntentTTL          = 2 * time.Minute
	uploadDBTimeout          = 5 * time.Second
	uploadStaging            = "STAGING"
	uploadPublishing         = "PUBLISHING"
	uploadCleaning           = "CLEANING"
)

type stagedUpload struct {
	root *os.Root
	key  string
}

func (s stagedUpload) directory() string { return path.Join(uploadJournal, s.key) }
func (s stagedUpload) part() string      { return path.Join(s.directory(), "body.part") }
func (s stagedUpload) proof() string     { return path.Join(s.directory(), "body.sealed") }

func uploadJournalExists(root *os.Root) (bool, error) {
	info, err := root.Lstat(uploadJournal)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil || !info.IsDir() {
		return false, fail("DEPENDENCY_UNAVAILABLE", 503)
	}
	return true, nil
}

func reserveUpload(ctx context.Context, db *gorm.DB, key string, checks ...func(*gorm.DB) error) error {
	ctx, cancel := context.WithTimeout(ctx, uploadDBTimeout)
	defer cancel()
	return coreTransaction(db.WithContext(ctx), func(tx *gorm.DB) error {
		return reserveUploadInTransaction(tx, key, checks...)
	})
}

func reserveUploadInTransaction(tx *gorm.DB, key string, checks ...func(*gorm.DB) error) error {
	for _, check := range checks {
		if err := check(tx); err != nil {
			return err
		}
	}
	for slot := 1; slot <= maxPendingUploads; slot++ {
		intent := FileUploadIntent{Slot: slot, StorageKey: key, ExpiresAt: now().Add(uploadIntentTTL), Phase: uploadStaging}
		result := tx.Clauses(clause.OnConflict{DoNothing: true}).Create(&intent)
		if result.Error != nil {
			return result.Error
		}
		if result.RowsAffected == 0 {
			continue
		}
		// MySQL may count a duplicate no-op as an affected row.
		var actual FileUploadIntent
		err := tx.First(&actual, "slot = ?", slot).Error
		if err != nil {
			return err
		}
		if actual.StorageKey == key {
			return nil
		}
	}
	return fail("UPLOAD_CAPACITY_UNAVAILABLE", 503)
}

func (s stagedUpload) publish() error {
	// Rename seals the completed temporary body. A no-replace hard link then
	// publishes the same file atomically and preserves an ownership proof.
	if err := s.root.Rename(s.part(), s.proof()); err != nil {
		return fail("DEPENDENCY_UNAVAILABLE", 503)
	}
	if err := s.root.Link(s.proof(), s.key); err != nil {
		return fail("DEPENDENCY_UNAVAILABLE", 503)
	}
	return nil
}

func removeUploadPath(root *os.Root, name string) error {
	err := root.Remove(name)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}

func (s stagedUpload) cleanFiles(committed bool, record *FileRecord) error {
	proof, err := s.root.Lstat(s.proof())
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if proof != nil && !proof.Mode().IsRegular() {
		return fail("DEPENDENCY_UNAVAILABLE", 503)
	}
	final, err := s.root.Lstat(s.key)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if committed {
		// The committed record is the only authority for the published bytes.
		// Never drop the intent when the file was altered or the record is gone.
		if record == nil {
			return fail("FILE_INTEGRITY_ERROR", 503)
		}
		if err := verifyPublishedUpload(s.root, s.key, *record); err != nil {
			return err
		}
		if proof != nil && (final == nil || !os.SameFile(proof, final)) {
			return fail("FILE_INTEGRITY_ERROR", 503)
		}
	} else if final != nil {
		// Without a FileRecord the proof is the only ownership evidence. A
		// published key that cannot be attributed to this intent must keep both
		// the file and the intent for operator review.
		if proof == nil || !final.Mode().IsRegular() || !os.SameFile(proof, final) {
			return fail("FILE_INTEGRITY_ERROR", 503)
		}
		if err := removeUploadPath(s.root, s.key); err != nil {
			return err
		}
	}
	if err := removeUploadPath(s.root, s.part()); err != nil {
		return err
	}
	return removeUploadPath(s.root, s.proof())
}

// clean claims the intent in the same database used to publish. The UPDATE
// serializes with in-flight publication and waits for an uncertain commit.
func (s stagedUpload) clean(ctx context.Context, db *gorm.DB, abandonedOnly bool) (bool, error) {
	ctx, cancel := context.WithTimeout(ctx, uploadDBTimeout)
	defer cancel()
	info, err := s.root.Lstat(s.directory())
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return false, nil
		}
		return false, err
	}
	if !info.IsDir() {
		return false, fail("DEPENDENCY_UNAVAILABLE", 503)
	}
	if abandonedOnly && info.ModTime().Add(uploadIntentTTL).After(now()) {
		return false, nil
	}
	removeDirectory := false
	err = coreTransaction(db.WithContext(ctx), func(tx *gorm.DB) error {
		query := tx.Model(&FileUploadIntent{}).Where("storage_key = ? AND phase IN ?", s.key, []string{uploadStaging, uploadPublishing})
		if abandonedOnly {
			query = query.Where("expires_at <= ?", now())
		}
		result := query.Update("phase", uploadCleaning)
		if result.Error != nil {
			return result.Error
		}
		if result.RowsAffected == 0 {
			var n int64
			if err := tx.Model(&FileUploadIntent{}).Where("storage_key = ?", s.key).Count(&n).Error; err != nil {
				return err
			}
			// Only an empty journal directory can be removed without an intent.
			removeDirectory = n == 0
			return nil
		}
		var record FileRecord
		lookup := tx.First(&record, "storage_key = ?", s.key)
		if lookup.Error != nil && !errors.Is(lookup.Error, gorm.ErrRecordNotFound) {
			return lookup.Error
		}
		if err := s.cleanFiles(lookup.Error == nil, &record); err != nil {
			return err
		}
		if err := tx.Delete(&FileUploadIntent{}, "storage_key = ?", s.key).Error; err != nil {
			return err
		}
		removeDirectory = true
		return nil
	})
	if err != nil || !removeDirectory {
		return false, err
	}
	if err := removeUploadPath(s.root, s.directory()); err != nil {
		return false, err
	}
	return true, nil
}

func validUploadKey(key string) bool {
	return len(key) == 32 && strings.Trim(key, "0123456789abcdef") == "" // gitleaks:allow -- Hexadecimal validation alphabet, not a credential.
}

// reclaimExpiredIntents releases slots whose journal is already gone and hands
// journals that still exist to clean, which re-verifies ownership before removal.
func reclaimExpiredIntents(ctx context.Context, root *os.Root, db *gorm.DB) (int, error) {
	var rows []FileUploadIntent
	if err := db.WithContext(ctx).Where("expires_at <= ?", now()).Order("expires_at").Limit(64).Find(&rows).Error; err != nil {
		return 0, err
	}
	reclaimed := 0
	var failures error
	for _, row := range rows {
		if err := ctx.Err(); err != nil {
			return reclaimed, errors.Join(failures, err)
		}
		if !validUploadKey(row.StorageKey) {
			continue
		}
		stage := stagedUpload{root, row.StorageKey}
		info, err := root.Lstat(stage.directory())
		if errors.Is(err, os.ErrNotExist) {
			// A published record means the data left staging on purpose. Release
			// the slot only after the published file still matches its record.
			var record FileRecord
			lookup := db.WithContext(ctx).First(&record, "storage_key = ?", row.StorageKey)
			if lookup.Error != nil && !errors.Is(lookup.Error, gorm.ErrRecordNotFound) {
				failures = errors.Join(failures, lookup.Error)
				continue
			}
			if lookup.Error == nil {
				if err := verifyPublishedUpload(root, row.StorageKey, record); err != nil {
					failures = errors.Join(failures, fmt.Errorf("upload intent %s: %w", row.StorageKey, err))
					continue
				}
			} else {
				// Without a FileRecord nothing attributes the published key to
				// this upload. Keep the intent instead of silently freeing a slot
				// that may still own an unreferenced file.
				if _, err := root.Lstat(row.StorageKey); err == nil {
					failures = errors.Join(failures, fmt.Errorf("upload intent %s: %w", row.StorageKey, fail("FILE_INTEGRITY_ERROR", 503)))
					continue
				} else if !errors.Is(err, os.ErrNotExist) {
					failures = errors.Join(failures, fmt.Errorf("upload intent %s: %w", row.StorageKey, err))
					continue
				}
			}
			// Nothing is left on disk, so the slot can be released. The expiry
			// predicate prevents racing a lease that was renewed meanwhile.
			result := db.WithContext(ctx).Where("storage_key = ? AND expires_at <= ?", row.StorageKey, now()).Delete(&FileUploadIntent{})
			if result.Error != nil {
				failures = errors.Join(failures, result.Error)
				continue
			}
			if result.RowsAffected == 1 {
				reclaimed++
			}
			continue
		}
		if err != nil {
			failures = errors.Join(failures, err)
			continue
		}
		if !info.IsDir() {
			failures = errors.Join(failures, fail("DEPENDENCY_UNAVAILABLE", 503))
			continue
		}
		done, err := stage.clean(ctx, db, true)
		if err != nil {
			failures = errors.Join(failures, err)
		}
		if done {
			reclaimed++
		}
	}
	return reclaimed, failures
}

// verifyPublishedUpload confirms a recorded file is still the published bytes
// before a stale intent is deleted. A missing or altered file keeps the intent
// and is reported as an integrity failure instead of being silently reclaimed.
func verifyPublishedUpload(root *os.Root, key string, record FileRecord) error {
	info, err := root.Lstat(key)
	if errors.Is(err, os.ErrNotExist) {
		return fail("FILE_INTEGRITY_ERROR", 503)
	}
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() || record.SHA256 == "" || info.Size() != record.Size {
		return fail("FILE_INTEGRITY_ERROR", 503)
	}
	file, err := root.Open(key)
	if err != nil {
		return err
	}
	defer file.Close()
	hash := sha256.New()
	size, err := io.Copy(hash, file)
	if err != nil {
		return err
	}
	if size != record.Size || hex.EncodeToString(hash.Sum(nil)) != record.SHA256 {
		return fail("FILE_INTEGRITY_ERROR", 503)
	}
	return nil
}

// ProbeLocalUploadStorage checks that the storage root can publish and read
// a file using the same-volume rename and hard link required by uploads.
func ProbeLocalUploadStorage(config Config) error {
	root, err := openUploadMaintenanceRoot(config)
	if err != nil {
		return err
	}
	defer root.Close()
	if err := root.Mkdir(uploadJournal, 0700); err != nil && !errors.Is(err, os.ErrExist) {
		return fail("FILE_STORAGE_UNSUPPORTED", 503)
	}
	dir := path.Join(uploadJournal, newID())
	if err := root.Mkdir(dir, 0700); err != nil {
		return fail("FILE_STORAGE_UNSUPPORTED", 503)
	}
	part, sealed, linked := path.Join(dir, "probe.part"), path.Join(dir, "probe.sealed"), path.Join(dir, "probe.link")
	defer func() {
		_ = removeUploadPath(root, linked)
		_ = removeUploadPath(root, sealed)
		_ = removeUploadPath(root, part)
		_ = removeUploadPath(root, dir)
	}()
	file, err := root.OpenFile(part, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return fail("FILE_STORAGE_UNSUPPORTED", 503)
	}
	const payload = "probe"
	_, writeErr := file.WriteString(payload)
	closeErr := file.Close()
	if writeErr != nil || closeErr != nil {
		return fail("FILE_STORAGE_UNSUPPORTED", 503)
	}
	if err := root.Rename(part, sealed); err != nil {
		return fail("FILE_STORAGE_UNSUPPORTED", 503)
	}
	if err := root.Link(sealed, linked); err != nil {
		return fail("FILE_STORAGE_UNSUPPORTED", 503)
	}
	content, err := root.ReadFile(linked)
	if err != nil || string(content) != payload {
		return fail("FILE_STORAGE_UNSUPPORTED", 503)
	}
	return nil
}

// RecoverLocalUploads reconciles expired intents from this storage root only.
func RecoverLocalUploads(ctx context.Context, config Config, db *gorm.DB) (int, error) {
	root, err := openUploadMaintenanceRoot(config)
	if err != nil {
		return 0, err
	}
	defer root.Close()
	recovered, failures := reclaimExpiredIntents(ctx, root, db)
	exists, err := uploadJournalExists(root)
	if err != nil {
		return recovered, errors.Join(failures, err)
	}
	if !exists {
		return recovered, failures
	}
	dir, err := root.Open(uploadJournal)
	if err != nil {
		return recovered, errors.Join(failures, err)
	}
	defer dir.Close()
	scanned := 0
	for scanned < recoveryJournalScanLimit {
		if err := ctx.Err(); err != nil {
			return recovered, errors.Join(failures, err)
		}
		entries, err := dir.ReadDir(32)
		for _, entry := range entries {
			if scanned >= recoveryJournalScanLimit {
				break
			}
			if !entry.IsDir() || !validUploadKey(entry.Name()) {
				continue
			}
			scanned++
			done, cleanErr := (stagedUpload{root, entry.Name()}).clean(ctx, db, true)
			if cleanErr != nil {
				failures = errors.Join(failures, fmt.Errorf("upload journal %s: %w", entry.Name(), cleanErr))
			}
			if done {
				recovered++
			}
		}
		if err == io.EOF {
			return recovered, failures
		}
		if err != nil {
			return recovered, errors.Join(failures, err)
		}
	}
	return recovered, failures
}
