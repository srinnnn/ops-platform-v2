package core

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

const bapeVerificationBase = "/api/core/v1/bape/verification-workspaces/{shop}"

func bapeEmployeeScope(r *http.Request) workspaceScope {
	shop := r.PathValue("shop")
	if strings.Contains(r.Pattern, bapeVerificationBase+"/") {
		return workspaceScope{service: "employee-bape-verify-" + shop, module: "P4", app: bapeToolkitApp, brand: bapeToolkitBrand}
	}
	return priceScope(shop)
}

// Publish the exact uploaded bytes through the same NAS journal and owner-scoped
// receipt as PUT. The digest travels from the server to the browser only.
func (a *App) bapePriceUpload(w http.ResponseWriter, r *http.Request) {
	p, err := a.Identity.Authenticate(a, r)
	if err != nil {
		a.error(w, err)
		return
	}
	shop := r.PathValue("shop")
	access := a.bapeWorkbookAccess(r, p, shop, "", "file.upload")
	db := a.DB.WithContext(r.Context())
	if err = access.authorize(db); err != nil {
		a.error(w, err)
		return
	}
	if r.URL.RawQuery != "" {
		a.error(w, fail("VALIDATION_ERROR", 422))
		return
	}
	r.Header.Set("X-File-Role", "original")
	r.Header.Set("X-File-SHA256", strings.Repeat("0", 64))
	in, err := archiveInput(r, access.scope, bapePriceFileLimit)
	if err != nil {
		a.error(w, err)
		return
	}
	ext := strings.ToLower(filepath.Ext(in.Filename))
	if in.Size < 1 || (ext != ".xlsx" && ext != ".xlsb") {
		a.error(w, fail("BAPE_ORIGINAL_INVALID", 422))
		return
	}
	select {
	case a.uploadSlots <- struct{}{}:
		defer func() { <-a.uploadSlots }()
	default:
		a.error(w, fail("UPLOAD_CAPACITY_UNAVAILABLE", 503))
		return
	}
	root, err := openSharedNAS(a.Config)
	if err != nil {
		a.error(w, err)
		return
	}
	defer root.Close()
	stage, err := a.reserveArchive(r.Context(), root)
	if err != nil {
		a.error(w, err)
		return
	}
	defer func() {
		if !isUnknownOperationError(err) {
			_, clean := stage.clean(context.WithoutCancel(r.Context()), a.DB, false)
			a.reportMaintenanceFailure(MaintenanceFailure{Operation: "upload.cleanup", StorageKey: stage.key, Failures: 1, Cause: clean})
		}
	}()
	file, err := root.OpenFile(stage.part(), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		a.error(w, fail("DEPENDENCY_UNAVAILABLE", 503))
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), uploadBodyTimeout)
	defer cancel()
	controller := http.NewResponseController(w)
	if deadline, ok := ctx.Deadline(); ok {
		_ = controller.SetReadDeadline(deadline)
		defer controller.SetReadDeadline(time.Time{})
	}
	h := sha256.New()
	n, err := io.Copy(io.MultiWriter(uploadDiskWriter{file, ctx}, h), http.MaxBytesReader(w, r.Body, in.Size))
	if err == nil {
		err = file.Sync()
	}
	closeErr := file.Close()
	if err != nil || closeErr != nil || ctx.Err() != nil {
		if err == nil {
			err = closeErr
		}
		a.error(w, uploadReadError(ctx, err))
		return
	}
	if n != in.Size {
		a.error(w, fail("FILE_INTEGRITY_MISMATCH", 422))
		return
	}
	id := hex.EncodeToString(h.Sum(nil))
	in.SHA256 = id
	access.scope.TaskID = id
	in.Scope = access.scope
	reply := func(status int, name string) {
		a.respond(w, Result{Status: status, Body: map[string]any{"file_id": id, "source_sha256": id, "name": name, "size": n}})
	}
	old, err := lookupServiceArchive(db, access, id)
	if err != nil {
		a.error(w, err)
		return
	}
	if old != nil {
		if old.Scope != access.scope || old.Role != "original" || old.Size != n || old.SHA256 != id {
			a.error(w, fail("FILE_INTEGRITY_ERROR", 503))
			return
		}
		if err = access.authorize(db); err != nil {
			a.error(w, err)
			return
		}
		reply(200, old.Filename)
		return
	}
	commit, cancelCommit := context.WithTimeout(r.Context(), uploadDBTimeout)
	defer cancelCommit()
	res, err := a.commitArchive(commit, access, id, in, stage)
	if err != nil {
		a.error(w, err)
		return
	}
	reply(res.Status, in.Filename)
}

type bapeDraft struct {
	File       string            `json:"file_id"`
	Mapping    map[string]any    `json:"mapping,omitempty"`
	Exclusions map[string]string `json:"exclusions,omitempty"`
	Mode       string            `json:"mode,omitempty"`
	Effective  string            `json:"effective_at,omitempty"`
	Promotion  map[string]any    `json:"promotion,omitempty"`
	Collection *struct {
		Task string `json:"task_id"`
		Shop string `json:"shop_id"`
	} `json:"collection,omitempty"`
	Submission string `json:"submission_id,omitempty"`
	Batch      string `json:"batch_id,omitempty"`
}

func (a *App) bapePending(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	shop, scope := r.PathValue("shop"), bapeEmployeeScope(r)
	action := "view"
	if r.Method == "PUT" {
		action = "execute"
	}
	if err := bapeWorkPermission(tx, p, shop, scope, action); err != nil {
		return nil, err
	}
	key := scope.key("pending", p.EmployeeID)
	read := func() (serviceTaskWorkspace, error) {
		var row serviceTaskWorkspace
		err := tx.Take(&row, "task_key = ? AND employee_id = ?", key, p.EmployeeID).Error
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return serviceTaskWorkspace{Payload: "null"}, nil
		}
		return row, err
	}
	result := func(row serviceTaskWorkspace) map[string]any {
		return map[string]any{"revision": row.Revision, "request": json.RawMessage(row.Payload)}
	}
	row, err := read()
	if err != nil {
		return nil, err
	}
	if r.Method == "GET" {
		return result(row), nil
	}
	var input struct {
		Revision *int64     `json:"expected_revision"`
		Request  *bapeDraft `json:"request"`
	}
	if err := decode(r, &input); err != nil {
		return nil, err
	}
	if input.Revision == nil || *input.Revision < 0 {
		return nil, fail("INVALID_REVISION", 422)
	}
	if draft := input.Request; draft != nil {
		if !validSHA256(draft.File) || (draft.Collection != nil && (draft.Collection.Shop != shop || !validUploadKey(draft.Collection.Task))) ||
			(draft.Mode != "" && draft.Mode != "DIRECT" && draft.Mode != "PROMOTION") || len(draft.Mapping) > 24 || len(draft.Promotion) > 16 || len(draft.Exclusions) > 5000 ||
			(draft.Batch != "" && !validUploadKey(draft.Batch)) || (draft.Submission != "" && !validWorkspaceIdempotencyKey(draft.Submission)) {
			return nil, fail("INVALID_BAPE_DRAFT", 422)
		}
		for k, v := range draft.Exclusions {
			n, err := strconv.Atoi(k)
			if err != nil || n < 1 || strconv.Itoa(n) != k || strings.TrimSpace(v) == "" || len([]rune(v)) > 200 {
				return nil, fail("INVALID_BAPE_DRAFT", 422)
			}
		}
		source, err := lookupServiceArchive(tx, employeeWorkbookArchive(p, scope, draft.File), draft.File)
		if err != nil {
			return nil, err
		}
		if source == nil {
			return nil, fail("BAPE_ORIGINAL_NOT_ARCHIVED", 409)
		}
	}
	data, err := json.Marshal(input.Request)
	if err != nil {
		return nil, err
	}
	if len(data) > 2<<20 {
		return nil, fail("REQUEST_TOO_LARGE", 413)
	}
	hash := textHash(string(data))
	if row.RequestSHA256 == hash || (row.Revision == 0 && input.Request == nil) {
		return result(row), nil
	}
	if row.Revision != *input.Revision {
		return nil, fail("REVISION_CONFLICT", 409)
	}
	if row.Revision == 0 {
		record := serviceTaskWorkspace{TaskID: "pending", TaskKey: key, OwnerKey: key, EmployeeID: p.EmployeeID, EmployeeScope: scope.key("employee", p.EmployeeID), CreationNonce: newID(), IdempotencyKey: "pending", Revision: 1, RequestSHA256: hash, Payload: workspaceJSON(data), Summary: "{}"}
		if err := tx.Clauses(clause.OnConflict{DoNothing: true}).Create(&record).Error; err != nil {
			return nil, err
		}
	} else {
		updated := tx.Model(&serviceTaskWorkspace{}).Where("task_key=? AND employee_id=? AND revision=?", key, p.EmployeeID, row.Revision).
			Updates(map[string]any{"revision": row.Revision + 1, "payload": workspaceJSON(data), "request_sha256": hash})
		if updated.Error != nil {
			return nil, updated.Error
		}
	}
	current, err := read()
	if err != nil {
		return nil, err
	}
	if current.RequestSHA256 != hash {
		return nil, fail("REVISION_CONFLICT", 409)
	}
	return result(current), nil
}
