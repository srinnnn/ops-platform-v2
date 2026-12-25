package core

import (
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

	"gorm.io/gorm"
)

func (a *App) localStorage() (string, error) {
	if a.Config.Mode == "production" || !a.Config.EnableLocal || a.Config.StorageRoot == "" {
		return "", fail("FILE_ADAPTER_UNAVAILABLE", 503)
	}
	root, e := filepath.Abs(a.Config.StorageRoot)
	if e != nil {
		return "", fail("UNSAFE_STORAGE_PATH", 422)
	}
	if e = checkStoragePath(root); e != nil {
		return "", e
	}
	if e = os.MkdirAll(root, 0700); e != nil {
		return "", fail("DEPENDENCY_UNAVAILABLE", 503)
	}
	return root, nil
}

func (a *App) openFileUploadRoot() (*os.Root, error) {
	if a.Config.SharedNASRoot != "" {
		return openSharedNAS(a.Config)
	}
	location, err := a.localStorage()
	if err != nil {
		return nil, err
	}
	root, err := os.OpenRoot(location)
	if err != nil {
		return nil, fail("DEPENDENCY_UNAVAILABLE", 503)
	}
	return root, nil
}

func checkStoragePath(path string) error {
	for current := filepath.Clean(path); ; current = filepath.Dir(current) {
		info, e := os.Lstat(current)
		if e == nil {
			if info.Mode()&os.ModeSymlink != 0 {
				return fail("UNSAFE_STORAGE_PATH", 422)
			}
			resolved, err := filepath.EvalSymlinks(current)
			if err != nil || !strings.EqualFold(filepath.Clean(resolved), current) {
				return fail("UNSAFE_STORAGE_PATH", 422)
			}
		} else if !errors.Is(e, os.ErrNotExist) {
			return fail("DEPENDENCY_UNAVAILABLE", 503)
		}
		if filepath.Dir(current) == current {
			break
		}
	}
	return nil
}
func (a *App) storagePath(key string) (string, error) {
	if !validUploadKey(key) {
		return "", fail("UNSAFE_STORAGE_PATH", 422)
	}
	root, e := a.localStorage()
	if e != nil {
		return "", e
	}
	path := filepath.Join(root, key)
	if e = checkStoragePath(path); e != nil {
		return "", e
	}
	return path, nil
}
func (a *App) openStored(row FileRecord) (*os.File, error) {
	// Service archive reads have already authenticated the task and matched
	// the immutable receipt to its file before reaching this boundary.
	return a.openRetainedFile(a.DB, row)
}

func (a *App) openRetainedFile(tx *gorm.DB, row FileRecord) (*os.File, error) {
	if err := checkFileRetention(tx, row.ID); err != nil {
		return nil, err
	}
	var f *os.File
	var e error
	if a.Config.SharedNASRoot != "" {
		if !validUploadKey(row.StorageKey) {
			return nil, fail("UNSAFE_STORAGE_PATH", 422)
		}
		root, err := openSharedNAS(a.Config)
		if err != nil {
			return nil, err
		}
		defer root.Close()
		info, err := root.Lstat(row.StorageKey)
		if err != nil || !info.Mode().IsRegular() {
			return nil, fail("DEPENDENCY_UNAVAILABLE", 503)
		}
		f, e = root.Open(row.StorageKey)
	} else {
		var location string
		location, e = a.storagePath(row.StorageKey)
		if e != nil {
			return nil, e
		}
		f, e = os.Open(location)
	}
	if e != nil {
		return nil, fail("DEPENDENCY_UNAVAILABLE", 503)
	}
	return f, nil
}

func (a *App) readStored(tx *gorm.DB, row FileRecord) ([]byte, error) {
	large := row.Size > a.Config.MaxFileBytes
	if large {
		if row.Size > exportResultLimit || !strings.HasPrefix(row.LineageID, exportResultLineage) || row.ModuleID != "P4" || !exportScope(row.BrandID, row.ApplicationID) || row.OriginalName != exportResultFilename ||
			a.Config.SharedWorkload == nil {
			return nil, fail("FILE_INTEGRITY_ERROR", 503)
		}
		scope := SharedTaskScope{ModuleID: row.ModuleID, BrandID: row.BrandID, ApplicationID: row.ApplicationID, TaskID: row.TaskID}
		claim := sharedCredential{Scope: scope, ServiceID: a.Config.SharedWorkload.ServiceID, EmployeeID: row.CreatedBy}
		// Do not trust a matching filename. Require the original service writer's
		// reverse result receipt for this exact owner, file, scope and digest.
		if err := a.verifyReviewResultArchive(tx, claim, reviewClosureProof{OutputFileID: row.ID, OutputSHA256: row.SHA256}); err != nil {
			return nil, err
		}
	}
	f, e := a.openRetainedFile(tx, row)
	if e != nil {
		return nil, e
	}
	defer f.Close()
	if large {
		// Allocate once for the bounded response instead of repeatedly growing
		// a buffer while the download transaction is held.
		data := make([]byte, row.Size)
		if _, err := io.ReadFull(f, data); err != nil {
			return nil, fail("FILE_INTEGRITY_ERROR", 503)
		}
		var extra [1]byte
		sum := sha256.Sum256(data)
		if n, err := f.Read(extra[:]); n != 0 || err != io.EOF || hex.EncodeToString(sum[:]) != row.SHA256 {
			return nil, fail("FILE_INTEGRITY_ERROR", 503)
		}
		return data, nil
	}
	content, e := io.ReadAll(io.LimitReader(f, a.Config.MaxFileBytes+1))
	if e != nil {
		return nil, fail("DEPENDENCY_UNAVAILABLE", 503)
	}
	sum := sha256.Sum256(content)
	if int64(len(content)) > a.Config.MaxFileBytes || int64(len(content)) != row.Size || hex.EncodeToString(sum[:]) != row.SHA256 {
		return nil, fail("FILE_INTEGRITY_ERROR", 503)
	}
	return content, nil
}
func fileMetadata(row FileRecord) map[string]any {
	return map[string]any{"file_id": row.ID, "brand_id": row.BrandID, "module_id": row.ModuleID, "application_id": row.ApplicationID, "task_id": nullable(row.TaskID), "original_name": row.OriginalName, "mime_type": row.MimeType, "size": row.Size, "sha256": row.SHA256, "version": row.Version, "created_at": row.CreatedAt}
}

// Only the authenticated archive writer assigns this lineage. Historical
// uploads and ordinary employee files keep their existing brand policy.
const couponTaskFileLineage = "coupon-private-"
const exportOriginalLineage = "export-verified-original-"
const exportResultLineage = "export-verified-result-"

func (row FileRecord) privateCouponFile() bool {
	return strings.Contains(row.LineageID, "-private-")
}

func (row FileRecord) privateTaskFile() bool {
	return row.privateCouponFile() || strings.Contains(row.LineageID, "-verified-original-") || strings.Contains(row.LineageID, "-verified-result-")
}

// Before device enrollment, standalone evidence and PDF parts used a parent
// containing only ownership keys. Never treat a prior dispatch as such a parent.
func (a *App) independentPartParent(s workspaceScope, row serviceTaskWorkspace) bool {
	if basePlatformDelivery || a.Config.PortableReviewSessions || s.module != "P4" || s.report != "" ||
		!exportScope(s.brand, s.app) && (s.brand != reviewProfiles["document"].BrandID || s.app != reviewProfiles["document"].ApplicationID) {
		return false
	}
	grant := a.taskWorkspaceGrants[taskWorkspaceScopeKey{s.module, s.app, s.brand}]
	_, configured := a.Config.SharedWorkload.reviewWorkspace(ReviewPilotScope{s.brand, s.app})
	if !configured || grant.verifier == "" || grant.registration != nil || grant.report != "" ||
		row.EmployeeScope != s.key("employee", row.EmployeeID) ||
		row.OwnerKey != s.key("request", row.EmployeeID, row.IdempotencyKey) {
		return false
	}
	for _, document := range []workspaceJSON{row.Summary, row.Payload} {
		var fields map[string]json.RawMessage
		if json.Unmarshal([]byte(document), &fields) != nil || fields == nil || len(fields) != 0 {
			return false
		}
	}
	return true
}

// A download authorization or immutable upload receipt is not a current task
// grant. Verify the original owner and the live binding even on a replay.
func (a *App) authorizeTaskFile(tx *gorm.DB, s workspaceScope, task, owner string, part bool) error {
	missing := fail("RESOURCE_NOT_FOUND", 404)
	c := a.Config.SharedWorkload
	if c == nil || c.ServiceID != s.service || !validID(task) || !validID(owner) {
		return missing
	}
	row, err := findWorkspace(tx, s, task)
	if err != nil {
		if isAuthorizationDenial(err) {
			return missing
		}
		return err
	}
	if row.TaskID != task || row.EmployeeID != owner {
		return missing
	}
	binding, err := a.activeReviewBinding(tx, SharedTaskScope{ModuleID: s.module, ApplicationID: s.app, BrandID: s.brand, TaskID: task, Report: s.report})
	if err != nil && !isAuthorizationDenial(err) {
		return err
	}
	if err != nil || binding.ServiceID != s.service || binding.EmployeeID != owner || binding.Revision < 1 {
		return missing
	}
	if !a.workspaceMatchesShop(s, row, owner) && !(part && binding.ExecutionID == "" && a.independentPartParent(s, row)) {
		records, err := workspaceRetention(tx, []serviceTaskWorkspace{row})
		if err != nil {
			return err
		}
		if !a.prunedShopMatches(s, row, owner, records[row.TaskKey]) {
			return missing
		}
	}
	return nil
}

func (a *App) visibleFile(tx *gorm.DB, p Principal, fid, bid, action string) (FileRecord, error) {
	var row FileRecord
	if e := tx.First(&row, "id = ?", fid).Error; e != nil {
		if errors.Is(e, gorm.ErrRecordNotFound) {
			return row, fail("RESOURCE_NOT_FOUND", 404)
		}
		return row, e
	}
	if row.BrandID != bid {
		return row, fail("RESOURCE_NOT_FOUND", 404)
	}
	if strings.HasPrefix(row.LineageID, exportPriceLineage) {
		return row, fail("RESOURCE_NOT_FOUND", 404)
	}
	if row.privateTaskFile() {
		if p.Kind != "employee" || row.TaskID == "" || row.CreatedBy != p.EmployeeID {
			return row, fail("RESOURCE_NOT_FOUND", 404)
		}
		if err := authorize(tx, p, bid, row.ModuleID, row.ApplicationID, "view"); err != nil {
			return row, err
		}
	}
	if err := authorize(tx, p, bid, row.ModuleID, row.ApplicationID, action); err != nil {
		return row, err
	}
	s := workspaceScope{module: row.ModuleID, app: row.ApplicationID, brand: row.BrandID}
	if row.TaskID != "" && s.requiresShop() {
		if a.Config.SharedWorkload == nil {
			return row, fail("RESOURCE_NOT_FOUND", 404)
		}
		s.service = a.Config.SharedWorkload.ServiceID
		if err := a.authorizeTaskFile(tx, s, row.TaskID, row.CreatedBy, false); err != nil {
			return row, err
		}
	}
	return row, nil
}

type fileRegistration struct {
	BrandID       string  `json:"brand_id"`
	ModuleID      string  `json:"module_id"`
	ApplicationID string  `json:"application_id"`
	TaskID        *string `json:"task_id"`
	Name          string  `json:"original_name"`
	Mime          string  `json:"mime_type"`
	Size          int64   `json:"size"`
	SHA256        string  `json:"sha256"`
	StorageRef    string  `json:"verified_storage_ref"`
}
type fileDownload struct {
	BrandID   string `json:"brand_id"`
	Operation string `json:"operation"`
	Reason    string `json:"reason"`
}

func (a *App) registerFiles() {
	a.Auth("GET /api/core/v1/brand-toolkits/{brand_id}", a.denyRetiredToolkit)
	a.Auth("GET /api/core/v1/brand-toolkits/{brand_id}/{component}/content", a.denyRetiredToolkit)
	a.Auth("GET /api/core/v1/application-toolkits/{brand_id}/{application_id}", a.denyRetiredToolkit)
	a.Auth("GET /api/core/v1/application-toolkits/{brand_id}/{application_id}/{component}/content", a.denyRetiredToolkit)
	a.Auth("GET /api/core/v1/application-toolkits/{brand_id}/{application_id}/{component}/content/{sha256}", a.denyRetiredToolkit)
	a.Mux.HandleFunc("POST /api/core/v1/files", a.uploadFile)
	a.Auth("POST /api/core/v1/files/metadata", func(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
		var b fileRegistration
		if e := decode(r, &b); e != nil {
			return nil, e
		}
		if !validID(b.BrandID) || !checkModule(b.ModuleID) || !validID(b.ApplicationID) || !validID(b.StorageRef) || b.Size < 0 || (b.TaskID != nil && !validID(*b.TaskID)) {
			return nil, fail("VALIDATION_ERROR", 422)
		}
		row, e := a.visibleFile(tx, p, b.StorageRef, b.BrandID, "file.metadata.create")
		if e != nil {
			return nil, e
		}
		task := ""
		if b.TaskID != nil {
			task = *b.TaskID
		}
		if row.ModuleID != b.ModuleID || row.ApplicationID != b.ApplicationID || row.TaskID != task || row.OriginalName != b.Name || row.MimeType != b.Mime || row.Size != b.Size || row.SHA256 != b.SHA256 {
			return nil, fail("FILE_METADATA_MISMATCH", 422)
		}
		if _, e = a.readStored(tx, row); e != nil {
			return nil, e
		}
		return Result{Status: 201, Body: fileMetadata(row)}, nil
	})
	a.Auth("GET /api/core/v1/files/{file_id}/metadata", func(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
		row, e := a.visibleFile(tx, p, r.PathValue("file_id"), r.URL.Query().Get("brand_id"), "file.metadata.read")
		if e != nil {
			return nil, e
		}
		meta := fileMetadata(row)
		rec, err := expiredFile(tx, row.ID)
		if err != nil {
			return nil, err
		}
		if rec != nil {
			meta["retention_state"], meta["purged_at"], meta["purge_reason"] = FileRetentionPurged, rec.PurgedAt, rec.PurgeReason
		}
		return meta, nil
	})
	a.Auth("POST /api/core/v1/files/{file_id}/access-authorizations", a.authorizeFileDownload)
	a.Auth("GET /api/core/v1/files/{file_id}/content", func(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
		row, e := a.visibleFile(tx, p, r.PathValue("file_id"), r.URL.Query().Get("brand_id"), "file.download")
		if e != nil {
			return nil, e
		}
		var auth FileAuthorization
		if err := authorizationLookup(tx.First(&auth, "id = ?", r.URL.Query().Get("authorization_id")).Error, "PERMISSION_DENIED", 403); err != nil {
			return nil, err
		}
		if auth.FileID != row.ID || auth.EmployeeID != p.EmployeeID || !auth.ExpiresAt.After(now()) {
			return nil, fail("PERMISSION_DENIED", 403)
		}
		content, e := a.readStored(tx, row)
		if e != nil {
			return nil, e
		}
		result := Result{Data: content, ContentType: "application/octet-stream", Headers: map[string]string{"Content-Disposition": "attachment"}}
		if ranges := r.Header.Values("Range"); len(ranges) != 0 {
			original, err := a.archivedWorkbook(tx, row)
			if err != nil {
				return nil, err
			}
			if original && !applyWorkbookRange(&result, ranges) {
				return Result{Status: http.StatusRequestedRangeNotSatisfiable, Data: []byte{}, ContentType: result.ContentType,
					Headers: map[string]string{"Accept-Ranges": "bytes", "Content-Range": "bytes */" + strconv.Itoa(len(content))}}, nil
			}
		}
		if e = audit(tx, p, "file.download", row.BrandID, row.ApplicationID, "success", map[string]any{"file_id": row.ID}); e != nil {
			return nil, e
		}
		return result, nil
	})
}
