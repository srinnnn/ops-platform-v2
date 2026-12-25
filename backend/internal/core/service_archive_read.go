package core

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"net/http"
	"os"
	"strconv"
	"time"

	"gorm.io/gorm"
)

func (a *App) authorizeArchiveOriginal(db *gorm.DB, claim sharedCredential) error {
	if err := a.authorizeSharedTask(db, claim); err != nil {
		return err
	}
	return authorize(db, Principal{Kind: "employee", EmployeeID: claim.EmployeeID},
		claim.Scope.BrandID, claim.Scope.ModuleID, claim.Scope.ApplicationID, "execute")
}

func (a *App) loadArchiveOriginal(ctx context.Context, access serviceArchiveAccess, operation string) (FileRecord, error) {
	var row FileRecord
	ctx, cancel := context.WithTimeout(ctx, uploadDBTimeout)
	defer cancel()
	db := a.DB.WithContext(ctx)
	if err := access.authorize(db); err != nil {
		return row, err
	}
	receipt, err := lookupServiceArchive(db, access, operation)
	if err != nil {
		return row, err
	}
	if receipt == nil || receipt.Scope != access.scope || receipt.Role != "original" {
		return row, fail("ARCHIVE_RECEIPT_NOT_FOUND", 404)
	}
	scope := receipt.Scope
	if err := db.First(&row, "id = ? AND brand_id = ? AND module_id = ? AND application_id = ? AND task_id = ? AND created_by = ?",
		receipt.FileID, scope.BrandID, scope.ModuleID, scope.ApplicationID, scope.TaskID, access.principal.EmployeeID).Error; err != nil {
		return row, err
	}
	if row.Size != receipt.Size || row.SHA256 != receipt.SHA256 || row.OriginalName != receipt.Filename ||
		row.Size < 0 || row.Size > a.archiveFileLimit(access) || !validSHA256(row.SHA256) {
		return row, fail("FILE_INTEGRITY_ERROR", 503)
	}
	return row, checkFileRetention(db, row.ID)
}

// Verify before returning any bytes, then stream the same committed file
// descriptor. Archive objects are immutable after publication.
func verifyArchiveOriginal(file *os.File, row FileRecord) error {
	info, err := file.Stat()
	if err != nil {
		return fail("DEPENDENCY_UNAVAILABLE", 503)
	}
	if !info.Mode().IsRegular() || info.Size() != row.Size {
		return fail("FILE_INTEGRITY_ERROR", 503)
	}
	hash := sha256.New()
	if _, err := io.CopyN(hash, file, row.Size); err != nil || hex.EncodeToString(hash.Sum(nil)) != row.SHA256 {
		return fail("FILE_INTEGRITY_ERROR", 503)
	}
	if _, err := file.Seek(0, io.SeekStart); err != nil {
		return fail("DEPENDENCY_UNAVAILABLE", 503)
	}
	return nil
}

func (a *App) readServiceArchiveOriginal(w http.ResponseWriter, r *http.Request) {
	claim, operation, err := a.archiveCredential(r)
	if err != nil {
		a.error(w, err)
		return
	}
	coupon := a.Config.SharedWorkload.CouponCollection
	readCoupon := coupon != nil && coupon.BrandID == claim.Scope.BrandID && coupon.ApplicationID == claim.Scope.ApplicationID
	if !readCoupon && !a.reviewScopeEnabled(claim.Scope.BrandID, claim.Scope.ApplicationID) {
		a.error(w, fail("PERMISSION_DENIED", 403))
		return
	}
	access := a.serviceArchiveAccess(claim)
	access.authorize = func(db *gorm.DB) error { return a.authorizeArchiveOriginal(db, claim) }
	if readCoupon {
		base := access
		access.authorize = func(db *gorm.DB) error {
			if err := a.authorizeArchiveOriginal(db, claim); err != nil {
				return err
			}
			return authorizeCouponStandard(db, base, operation)
		}
	}
	a.readArchiveOriginal(w, r, access, operation)
}

func (a *App) readArchiveOriginal(w http.ResponseWriter, r *http.Request, access serviceArchiveAccess, operation string) {
	row, err := a.loadArchiveOriginal(r.Context(), access, operation)
	if err != nil {
		a.error(w, err)
		return
	}
	file, err := a.openStored(row)
	if err != nil {
		a.error(w, err)
		return
	}
	defer file.Close()
	if err := verifyArchiveOriginal(file, row); err != nil {
		a.error(w, err)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), uploadDBTimeout)
	err = coreTransaction(a.DB.WithContext(ctx), func(tx *gorm.DB) error {
		if err := access.authorize(lock(tx).Session(&gorm.Session{})); err != nil {
			return err
		}
		return audit(tx, access.principal, "file.download", row.BrandID, row.ApplicationID, "success",
			map[string]any{"file_id": row.ID, "task_id": row.TaskID, "file_role": "original", "service_id": access.principal.Subject})
	})
	cancel()
	if err != nil {
		a.error(w, err)
		return
	}

	control := http.NewResponseController(w)
	_ = control.SetWriteDeadline(time.Now().Add(uploadBodyTimeout))
	defer control.SetWriteDeadline(time.Time{})
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Length", strconv.FormatInt(row.Size, 10))
	w.Header().Set("X-File-SHA256", row.SHA256)
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusOK)
	_, _ = io.CopyN(w, file, row.Size)
}
