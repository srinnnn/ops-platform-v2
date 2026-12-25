package core

import (
	"encoding/json"
	"fmt"
	"net/http"
	"path/filepath"
	"strconv"
	"strings"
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
	row, err := a.visibleFile(tx, p, r.PathValue("file_id"), b.BrandID, "file.download")
	if err != nil {
		return nil, err
	}
	if err := checkFileRetention(tx, row.ID); err != nil {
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

// Service archives store both the workbook and the result ZIP as octet-stream.
func primaryOriginalWorkbook(row FileRecord) bool {
	return row.ModuleID == "P4" && primaryActivityScope(row.BrandID, row.ApplicationID) &&
		row.TaskID != "" && row.MimeType == "application/octet-stream" && strings.EqualFold(filepath.Ext(row.OriginalName), ".xlsx")
}

func (a *App) archivedWorkbook(tx *gorm.DB, row FileRecord) (bool, error) {
	if !primaryOriginalWorkbook(row) || a.Config.SharedWorkload == nil {
		return false, nil
	}
	scope := workspaceScope{service: a.Config.SharedWorkload.ServiceID, module: row.ModuleID, brand: row.BrandID, app: row.ApplicationID}
	var task serviceTaskWorkspace
	found := tx.Select("summary").Where("task_key = ? AND task_id = ? AND employee_id = ?", scope.key("task", row.TaskID), row.TaskID, row.CreatedBy).Limit(1).Find(&task)
	if found.Error != nil || found.RowsAffected == 0 {
		return false, found.Error
	}
	var doc struct {
		Archive struct {
			Inputs struct {
				State string
				Files []struct {
					ID string `json:"file_id"`
				}
			}
		} `json:"file_archive"`
	}
	if json.Unmarshal([]byte(task.Summary), &doc) != nil {
		return false, nil
	}
	inputs := doc.Archive.Inputs
	return inputs.State == "VERIFIED" && len(inputs.Files) == 1 && inputs.Files[0].ID == row.ID, nil
}

func applyWorkbookRange(result *Result, ranges []string) bool {
	if len(ranges) != 1 {
		return false
	}
	unit, span, ok := strings.Cut(ranges[0], "=")
	if !ok || !strings.EqualFold(unit, "bytes") {
		return false
	}
	first, last, ok := strings.Cut(span, "-")
	start, startErr := strconv.ParseUint(first, 10, 64)
	end, endErr := strconv.ParseUint(last, 10, 64)
	size := uint64(len(result.Data))
	if !ok || startErr != nil || endErr != nil || start >= size || end < start {
		return false
	}
	end = min(end, size-1)
	result.Status = http.StatusPartialContent
	result.Data = result.Data[start : end+1]
	result.Headers["Accept-Ranges"] = "bytes"
	result.Headers["Content-Range"] = fmt.Sprintf("bytes %d-%d/%d", start, end, size)
	result.Headers["Content-Length"] = strconv.Itoa(len(result.Data))
	return true
}
