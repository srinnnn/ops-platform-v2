package core

import (
	"net/http"
	"time"

	"gorm.io/gorm"
)

func (a *App) authorizeFileDownload(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	var b fileDownload
	if err := decode(r, &b); err != nil {
		return nil, err
	}
	if !validID(b.BrandID) || b.Operation != "DOWNLOAD" || !mgReason(b.Reason) {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	row, err := visibleFile(tx, p, r.PathValue("file_id"), b.BrandID, "file.download")
	if err != nil {
		return nil, err
	}
	// The response is an immutable receipt. Only the content endpoint checks
	// the grant's current expiry, so replay never renews a grant.
	out, err := idem(tx, p, r.Header.Get("Idempotency-Key"), "file.download:"+row.ID, b, func() (any, error) {
		auth := FileAuthorization{ID: newID(), FileID: row.ID, EmployeeID: p.EmployeeID, ExpiresAt: now().Add(60 * time.Second)}
		if err := tx.Create(&auth).Error; err != nil {
			return nil, err
		}
		return map[string]any{"authorization_id": auth.ID, "file_id": auth.FileID, "expires_at": auth.ExpiresAt}, nil
	})
	if err != nil {
		return nil, err
	}
	return Result{Status: http.StatusCreated, Body: out}, nil
}
