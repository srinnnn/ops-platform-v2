package core

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"gorm.io/gorm"
)

const serviceArchiveScope = "file.service-archive"

const bapeResultLimit = 128 << 20
const bapeResultFilename = "bape-verification.zip"

// The merchant ZIP is nested inside the verified audit package. Originals,
// private evidence parts and ordinary uploads retain their existing limits.
func (a *App) bapeArchiveWriter(access serviceArchiveAccess) bool {
	s := access.scope
	return s.ModuleID == "P4" && bapeScope(s.BrandID, s.ApplicationID) && s.Report == "" && validID(s.TaskID) &&
		access.receiptScope == serviceArchiveScope && access.principal.Kind == "service" &&
		access.principal.SourceApplication == "ops-p4-review" && validID(access.principal.EmployeeID) &&
		a.registeredPilotScope(s.BrandID, s.ApplicationID) && access.principal.Subject == a.Config.SharedWorkload.ServiceID
}

// Read the immutable workspace flag, never a filename or client-provided
// header. The registered workspace also checks the owner, tool, shop and task.
func (a *App) chromeBapeArchive(db *gorm.DB, access serviceArchiveAccess) (bool, error) {
	s := access.scope
	row, ok := a.registeredPilotWorkspace(db, s.BrandID, s.ApplicationID, s.TaskID, access.principal.EmployeeID)
	var task registeredPilotTask
	if !ok || json.Unmarshal([]byte(row.Summary), &task) != nil {
		return false, fail("PERMISSION_DENIED", 403)
	}
	return task.ExportConfirmed, nil
}

func (a *App) serviceArchiveLineage(tx *gorm.DB, access serviceArchiveAccess, input serviceArchiveInput) (string, error) {
	s := input.Scope
	if basePlatformDelivery && access.receiptScope == serviceArchiveScope && s.ModuleID == "P4" && bapeScope(s.BrandID, s.ApplicationID) {
		if s != access.scope || !a.bapeArchiveWriter(access) {
			return "", fail("PERMISSION_DENIED", 403)
		}
		chrome, err := a.chromeBapeArchive(tx, access)
		if err != nil {
			return "", err
		}
		if input.Size > a.Config.MaxFileBytes && (!chrome || input.Role != "result" || input.Filename != bapeResultFilename || input.Size > bapeResultLimit) {
			return "", fail("FILE_TOO_LARGE", 413)
		}
		if chrome {
			switch input.Role {
			case "original":
				return bapeOriginalLineage + newID(), nil
			case "result":
				// Serialize result publication with P4 failure proofs.
				// If the file commits first, verifyChromeStop sees the output.
				scope := workspaceScope{service: access.principal.Subject, module: s.ModuleID, brand: s.BrandID, app: s.ApplicationID}
				row, err := findWorkspace(lock(tx).Select("payload"), scope, s.TaskID)
				if err != nil {
					return "", err
				}
				var doc bapeChromeDocument
				if json.Unmarshal([]byte(row.Payload), &doc) != nil || doc.Task.notSent() || doc.Task.exportRejected() {
					return "", fail("CAPTURE_BINDING_MISMATCH", 409)
				}
				return bapeResultLineage + newID(), nil
			default:
				return "", fail("VALIDATION_ERROR", 422)
			}
		}
	}
	return a.archiveFileLineage(access, input)
}

type serviceArchiveInput struct {
	Scope    SharedTaskScope `json:"scope"`
	Role     string          `json:"file_role"`
	Filename string          `json:"original_name"`
	Size     int64           `json:"size"`
	SHA256   string          `json:"sha256"`
}

type serviceArchiveReceipt struct {
	serviceArchiveInput
	FileID string `json:"file_id"`
}

type serviceArchiveAccess struct {
	scope        SharedTaskScope
	principal    Principal
	receiptScope string
	expiresAt    int64
	authorize    func(*gorm.DB) error
}

func (a *App) registerServiceArchive() {
	if a.Config.SharedWorkload != nil && a.Config.SharedNASRoot != "" {
		a.Mux.HandleFunc("PUT /api/core/v1/service-file-uploads/{operation_id}", a.putServiceArchive)
		a.Mux.HandleFunc("GET /api/core/v1/service-file-uploads/{operation_id}", a.getServiceArchive)
		a.Mux.HandleFunc("GET /api/core/v1/service-file-uploads/{operation_id}/content", a.readServiceArchiveOriginal)
		a.Auth("GET /api/core/v1/bape-evidence/{task_id}/{file_id}/content", a.readBAPEEvidence)
		a.Auth("GET /api/core/v1/rituals-pdf/{task_id}/{file_id}/content", a.readRitualsPDF)
	}
}

func (a *App) archiveCredential(r *http.Request) (sharedCredential, string, error) {
	claim, err := a.readSharedCredential(r)
	if err != nil {
		return claim, "", err
	}
	if claim.Scope.ModuleID != "P4" {
		return claim, "", fail("PERMISSION_DENIED", 403)
	}
	operation := r.PathValue("operation_id")
	if !validID(operation) || r.URL.RawQuery != "" {
		return claim, "", fail("VALIDATION_ERROR", 422)
	}
	return claim, operation, nil
}

func archivePrincipal(claim sharedCredential) Principal {
	return Principal{Kind: "service", Subject: claim.ServiceID, EmployeeID: claim.EmployeeID, SourceApplication: "ops-p4-review"}
}

func (a *App) serviceArchiveAccess(claim sharedCredential) serviceArchiveAccess {
	return serviceArchiveAccess{
		scope: claim.Scope, principal: archivePrincipal(claim), receiptScope: serviceArchiveScope,
		expiresAt: claim.ExpiresAt,
		authorize: func(db *gorm.DB) error { return a.authorizeSharedTask(db, claim) },
	}
}

func lookupServiceArchive(db *gorm.DB, access serviceArchiveAccess, operation string) (*serviceArchiveReceipt, error) {
	key := digest([]any{access.principal.Kind, access.principal.Subject, access.receiptScope, operation})
	var row IdempotencyRecord
	if err := db.First(&row, "key_hash = ?", key).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, nil
		}
		return nil, err
	}
	var receipt serviceArchiveReceipt
	if err := json.Unmarshal([]byte(row.Response), &receipt); err != nil ||
		!validID(receipt.FileID) || row.RequestHash != digest(receipt.serviceArchiveInput) {
		return nil, fail("DEPENDENCY_UNAVAILABLE", 503)
	}
	return &receipt, nil
}

func (a *App) getServiceArchive(w http.ResponseWriter, r *http.Request) {
	claim, operation, err := a.archiveCredential(r)
	if err != nil {
		a.error(w, err)
		return
	}
	access := a.serviceArchiveAccess(claim)
	for _, policy := range []privatePartPolicy{bapeParts, ritualsPDFParts} {
		if strings.HasPrefix(operation, policy.prefix) {
			base := access
			access.authorize = func(db *gorm.DB) error { return a.authorizePrivatePartWrite(db, base, policy) }
			break
		}
	}
	a.getArchiveReceipt(w, r, access, operation)
}

func (a *App) getArchiveReceipt(w http.ResponseWriter, r *http.Request, access serviceArchiveAccess, operation string) {
	ctx, cancel := context.WithTimeout(r.Context(), uploadDBTimeout)
	defer cancel()
	db := a.DB.WithContext(ctx)
	if err := access.authorize(db); err != nil {
		a.error(w, err)
		return
	}
	receipt, err := lookupServiceArchive(db, access, operation)
	if err != nil {
		a.error(w, err)
		return
	}
	if receipt == nil || receipt.Scope != access.scope {
		a.error(w, fail("ARCHIVE_RECEIPT_NOT_FOUND", 404))
		return
	}
	a.respond(w, receipt)
}

func archiveInput(r *http.Request, scope SharedTaskScope, limit int64) (serviceArchiveInput, error) {
	in := serviceArchiveInput{Scope: scope}
	contentType, _, typeErr := mime.ParseMediaType(r.Header.Get("Content-Type"))
	disposition, params, nameErr := mime.ParseMediaType(r.Header.Get("Content-Disposition"))
	in.Role = r.Header.Get("X-File-Role")
	in.Filename = params["filename"]
	in.SHA256 = r.Header.Get("X-File-SHA256")
	size := r.Header.Get("X-File-Size")
	n, sizeErr := strconv.ParseInt(size, 10, 64)
	in.Size = n
	if typeErr != nil || contentType != "application/octet-stream" ||
		nameErr != nil || disposition != "attachment" ||
		!utf8.ValidString(in.Filename) || len([]rune(in.Filename)) > 255 ||
		strings.TrimSpace(in.Filename) == "" || strings.ContainsAny(in.Filename, "/\\\x00\r\n") ||
		in.Filename == "." || in.Filename == ".." ||
		(in.Role != "original" && in.Role != "result" && in.Role != "evidence") || !validSHA256(in.SHA256) ||
		sizeErr != nil || n < 0 || strconv.FormatInt(n, 10) != size ||
		(r.ContentLength >= 0 && r.ContentLength != n) {
		return in, fail("VALIDATION_ERROR", 422)
	}
	if n > limit {
		return in, fail("FILE_TOO_LARGE", 413)
	}
	return in, nil
}

func validSHA256(value string) bool {
	_, err := hex.DecodeString(value)
	return len(value) == 64 && err == nil && value == strings.ToLower(value)
}

func writeArchiveBody(w http.ResponseWriter, r *http.Request, input serviceArchiveInput, file *os.File) error {
	ctx, cancel := context.WithTimeout(r.Context(), uploadBodyTimeout)
	defer cancel()
	controller := http.NewResponseController(w)
	deadline, _ := ctx.Deadline()
	_ = controller.SetReadDeadline(deadline)
	defer controller.SetReadDeadline(time.Time{})
	hash := sha256.New()
	var writer io.Writer = hash
	if file != nil {
		writer = io.MultiWriter(uploadDiskWriter{file, ctx}, hash)
	}
	body := http.MaxBytesReader(w, r.Body, input.Size)
	size, err := io.Copy(writer, body)
	if err != nil {
		return uploadReadError(ctx, err)
	}
	if err := ctx.Err(); err != nil {
		return uploadReadError(ctx, err)
	}
	if size != input.Size || hex.EncodeToString(hash.Sum(nil)) != input.SHA256 {
		return fail("FILE_INTEGRITY_MISMATCH", 422)
	}
	if file != nil {
		if err := file.Sync(); err != nil {
			return fail("DEPENDENCY_UNAVAILABLE", 503)
		}
	}
	return nil
}

func (a *App) putServiceArchive(w http.ResponseWriter, r *http.Request) {
	claim, operation, err := a.archiveCredential(r)
	if err != nil {
		w.Header().Set("Connection", "close")
		a.error(w, err)
		return
	}
	a.putArchive(w, r, a.serviceArchiveAccess(claim), operation)
}

func (a *App) putArchive(w http.ResponseWriter, r *http.Request, access serviceArchiveAccess, operation string) {
	reject := func(err error) {
		w.Header().Set("Connection", "close")
		a.error(w, err)
	}
	limit := a.archiveFileLimit(access)
	bapeResult := r.Header.Get("X-File-Role") == "result" && a.bapeArchiveWriter(access)
	if bapeResult {
		limit = bapeResultLimit
	}
	input, err := archiveInput(r, access.scope, limit)
	if err != nil {
		reject(err)
		return
	}
	if bapeResult && input.Size > a.Config.MaxFileBytes {
		if input.Filename != bapeResultFilename {
			reject(fail("FILE_TOO_LARGE", 413))
			return
		}
		base := access
		access.authorize = func(db *gorm.DB) error {
			if err := base.authorize(db); err != nil {
				return err
			}
			chrome, err := a.chromeBapeArchive(db, base)
			if err != nil {
				return err
			}
			if !chrome {
				return fail("FILE_TOO_LARGE", 413)
			}
			return nil
		}
	}
	if a.bapeArchiveWriter(access) {
		base := access
		access.authorize = func(db *gorm.DB) error {
			if err := base.authorize(db); err != nil {
				return err
			}
			return a.guardBapeArchiveFile(db, base, input, operation)
		}
	}
	for _, policy := range []privatePartPolicy{bapeParts, ritualsPDFParts} {
		matchesApp := input.Scope.BrandID == policy.brand && input.Scope.ApplicationID == policy.app
		if strings.HasPrefix(operation, policy.prefix) || matchesApp && (input.Role == "evidence" || policy.filename.MatchString(input.Filename)) {
			a.putPrivatePart(w, r, access, operation, input, policy)
			return
		}
	}
	if input.Role == "evidence" {
		a.putPrivatePart(w, r, access, operation, input, bapeParts)
		return
	}
	_ = http.NewResponseController(w).SetWriteDeadline(time.Now().Add(uploadBodyTimeout + 4*uploadDBTimeout))
	ctx, cancel := context.WithTimeout(r.Context(), uploadDBTimeout)
	db := a.DB.WithContext(ctx)
	err = access.authorize(db)
	var previous *serviceArchiveReceipt
	if err == nil {
		previous, err = lookupServiceArchive(db, access, operation)
	}
	cancel()
	if err != nil {
		reject(err)
		return
	}
	if previous != nil {
		if previous.serviceArchiveInput != input {
			reject(fail("IDEMPOTENCY_CONFLICT", 409))
			return
		}
		if err := writeArchiveBody(w, r, input, nil); err != nil {
			reject(err)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), uploadDBTimeout)
		defer cancel()
		if err := access.authorize(a.DB.WithContext(ctx)); err != nil {
			reject(err)
			return
		}
		a.respond(w, Result{Status: http.StatusOK, Body: previous})
		return
	}

	select {
	case a.uploadSlots <- struct{}{}:
		defer func() { <-a.uploadSlots }()
	default:
		reject(fail("UPLOAD_CAPACITY_UNAVAILABLE", 503))
		return
	}
	root, err := openSharedNAS(a.Config)
	if err != nil {
		reject(err)
		return
	}
	defer root.Close()
	// Recovery checks for outstanding intents under the binding lock.
	// Repeat authorization under that lock before admitting the body.
	var checks []func(*gorm.DB) error
	if freezableReview(access.scope) {
		checks = append(checks, access.authorize)
	}
	stage, err := a.reserveArchive(r.Context(), root, checks...)
	if err != nil {
		reject(err)
		return
	}

	var result Result
	file, err := root.OpenFile(stage.part(), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err == nil {
		err = writeArchiveBody(w, r, input, file)
		if file.Close() != nil && err == nil {
			err = fail("DEPENDENCY_UNAVAILABLE", 503)
		}
	}
	if err == nil {
		ctx, cancel := context.WithTimeout(r.Context(), uploadDBTimeout)
		result, err = a.commitArchive(ctx, access, operation, input, stage)
		cancel()
	}
	if !isUnknownOperationError(err) {
		_, cleanErr := stage.clean(context.WithoutCancel(r.Context()), a.DB, false)
		a.reportMaintenanceFailure(MaintenanceFailure{Operation: "upload.cleanup", StorageKey: stage.key, Failures: 1, Cause: cleanErr})
	}
	if err != nil {
		reject(err)
		return
	}
	a.respond(w, result)
}

func (a *App) reserveArchive(ctx context.Context, root *os.Root, checks ...func(*gorm.DB) error) (stagedUpload, error) {
	if err := root.Mkdir(uploadJournal, 0700); err != nil && !errors.Is(err, os.ErrExist) {
		return stagedUpload{}, err
	}
	if exists, err := uploadJournalExists(root); err != nil || !exists {
		return stagedUpload{}, fail("FILE_STORAGE_UNSUPPORTED", 503)
	}
	stage := stagedUpload{root, newID()}
	if err := root.Mkdir(stage.directory(), 0700); err != nil {
		return stagedUpload{}, err
	}
	if err := reserveUpload(ctx, a.DB, stage.key, checks...); err != nil {
		// No body has been written. An uncertain intent remains recoverable.
		if !isUnknownOperationError(err) {
			_ = root.Remove(stage.directory())
		}
		return stagedUpload{}, err
	}
	return stage, nil
}

func (a *App) commitArchive(ctx context.Context, access serviceArchiveAccess, operation string, input serviceArchiveInput, stage stagedUpload) (Result, error) {
	var out Result
	err := coreTransaction(a.DB.WithContext(ctx), func(tx *gorm.DB) error {
		out = Result{Status: http.StatusOK}
		if err := access.authorize(lock(tx).Session(&gorm.Session{})); err != nil {
			return err
		}
		intent := tx.Model(&FileUploadIntent{}).Where("storage_key = ? AND phase = ? AND expires_at > ?", stage.key, uploadStaging, now()).Update("phase", uploadPublishing)
		if intent.Error != nil {
			return intent.Error
		}
		if intent.RowsAffected != 1 {
			return fail("DEPENDENCY_UNAVAILABLE", 503)
		}
		principal := access.principal
		var err error
		out.Body, err = idem(tx, principal, operation, access.receiptScope, input, func() (any, error) {
			if access.expiresAt != 0 && access.expiresAt <= now().Unix() {
				return nil, fail("UNAUTHENTICATED", 401)
			}
			lineage, err := a.serviceArchiveLineage(tx, access, input)
			if err != nil {
				return nil, err
			}
			row := FileRecord{ID: newID(), BrandID: input.Scope.BrandID, ModuleID: input.Scope.ModuleID,
				ApplicationID: input.Scope.ApplicationID, TaskID: input.Scope.TaskID,
				OriginalName: input.Filename, MimeType: "application/octet-stream", Size: input.Size,
				SHA256: input.SHA256, StorageKey: stage.key, LineageID: lineage, Version: 1,
				CreatedBy: principal.EmployeeID, CreatedAt: now()}
			if row.privateRapidoFile() && a.rapidoRecovery != nil {
				if err := a.rapidoRecovery.allow(tx); err != nil {
					return nil, err
				}
			}
			if err := tx.Create(&row).Error; err != nil {
				return nil, err
			}
			if err := audit(tx, principal, "file.upload", row.BrandID, row.ApplicationID, "success",
				map[string]any{"file_id": row.ID, "sha256": row.SHA256, "file_role": input.Role, "service_id": principal.Subject, "task_id": row.TaskID}); err != nil {
				return nil, err
			}
			if err := stage.publish(); err != nil {
				return nil, err
			}
			out.Status = http.StatusCreated
			receipt := serviceArchiveReceipt{serviceArchiveInput: input, FileID: row.ID}
			if err := rememberReviewResultArchive(tx, access, receipt); err != nil {
				return nil, err
			}
			return receipt, nil
		})
		return err
	})
	return out, err
}
