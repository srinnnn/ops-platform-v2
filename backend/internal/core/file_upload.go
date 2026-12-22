package core

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"math"
	"mime"
	"mime/multipart"
	"net/http"
	"os"
	"strings"
	"time"
	"unicode/utf8"

	"gorm.io/gorm"
)

type receivedUpload struct {
	fields   map[string]string
	filename string
	size     int64
	sha      string
}

type uploadDiskWriter struct {
	file *os.File
	ctx  context.Context
}

func (w uploadDiskWriter) Write(data []byte) (int, error) {
	if err := w.ctx.Err(); err != nil {
		return 0, err
	}
	n, err := w.file.Write(data)
	if err != nil || n != len(data) {
		return n, fail("DEPENDENCY_UNAVAILABLE", 503)
	}
	return n, nil
}

func uploadReadError(ctx context.Context, err error) error {
	if cause := ctx.Err(); cause != nil {
		if errors.Is(cause, context.DeadlineExceeded) {
			return fail("UPLOAD_TIMEOUT", 408)
		}
		return cause
	}
	var limit *http.MaxBytesError
	var api *APIError
	switch {
	case errors.As(err, &limit):
		return fail("FILE_TOO_LARGE", 413)
	case errors.As(err, &api):
		return err
	default:
		return fail("VALIDATION_ERROR", 422)
	}
}

func receiveUpload(w http.ResponseWriter, r *http.Request, stage *stagedUpload, maxBytes int64, protected bool, precheck func(map[string]string) error, reserve func(receivedUpload) (bool, error)) (receivedUpload, error) {
	var upload receivedUpload
	ctx, cancel := context.WithTimeout(r.Context(), uploadBodyTimeout)
	defer cancel()
	body := r.Body
	controller := http.NewResponseController(w)
	deadline, _ := ctx.Deadline()
	_ = controller.SetReadDeadline(deadline)
	closed := make(chan struct{})
	stop := context.AfterFunc(ctx, func() {
		defer close(closed)
		_ = controller.SetReadDeadline(time.Now())
		_ = body.Close()
	})
	defer func() {
		if !stop() {
			<-closed
		}
		_ = controller.SetReadDeadline(time.Time{})
	}()
	r = r.Clone(ctx)
	r.Body = http.MaxBytesReader(w, body, maxBytes+65537)
	reader, err := r.MultipartReader()
	if err != nil {
		return upload, uploadReadError(ctx, err)
	}

	upload.fields = make(map[string]string)
	prechecked := false
	runPrecheck := func() error {
		if prechecked {
			return nil
		}
		bid, hasBrand := upload.fields["brand_id"]
		module, hasModule := upload.fields["module_id"]
		aid, hasApp := upload.fields["application_id"]
		if !hasBrand || !hasModule || !hasApp {
			return nil
		}
		if !validID(bid) || !validID(aid) || !checkModule(module) {
			return fail("VALIDATION_ERROR", 422)
		}
		if precheck != nil {
			if err := precheck(upload.fields); err != nil {
				return err
			}
		}
		prechecked = true
		return nil
	}
	var total int64
	for parts := 0; ; parts++ {
		if err := ctx.Err(); err != nil {
			return upload, uploadReadError(ctx, err)
		}
		var part *multipart.Part
		if protected {
			part, err = reader.NextRawPart()
		} else {
			part, err = reader.NextPart()
		}
		if err == io.EOF {
			break
		}
		if err != nil {
			return upload, uploadReadError(ctx, err)
		}
		if parts >= 7 || (protected && upload.filename != "") {
			return upload, fail("VALIDATION_ERROR", 422)
		}
		var name, filename string
		var hasFile bool
		if protected {
			name, filename, hasFile, err = protectedUploadDisposition(part)
			if err != nil {
				return upload, err
			}
		} else {
			name = part.FormName()
			_, disposition, err := mime.ParseMediaType(part.Header.Get("Content-Disposition"))
			if err != nil {
				return upload, fail("VALIDATION_ERROR", 422)
			}
			filename, hasFile = disposition["filename"]
		}
		if hasFile {
			if name != "file" || upload.filename != "" || len([]rune(filename)) > 255 || strings.TrimSpace(filename) == "" || strings.ContainsAny(filename, "/\\\u0000\r\n") || filename == "." || filename == ".." {
				return upload, fail("INVALID_FILE_NAME", 422)
			}
			upload.filename = filename
			// Metadata must precede the file so authorization and format checks
			// reject before any body byte is written and before a slot is taken.
			if protected {
				for _, optional := range []string{"task_id", "previous_file_id"} {
					if value := upload.fields[optional]; value != "" && !validID(value) {
						return upload, fail("VALIDATION_ERROR", 422)
					}
				}
				if err := runPrecheck(); err != nil {
					return upload, err
				}
			}
			if !prechecked {
				return upload, fail("VALIDATION_ERROR", 422)
			}
			staging, err := reserve(upload)
			if err != nil {
				return upload, err
			}
			var file *os.File
			hash := sha256.New()
			var writer io.Writer = hash
			if staging {
				file, err = stage.root.OpenFile(stage.part(), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
				if err != nil {
					return upload, fail("DEPENDENCY_UNAVAILABLE", 503)
				}
				writer = io.MultiWriter(uploadDiskWriter{file, ctx}, hash)
			}
			size, err := io.Copy(writer, io.LimitReader(part, maxBytes+1))
			if err != nil || size > maxBytes {
				if file != nil {
					_ = file.Close()
				}
				if err != nil {
					return upload, uploadReadError(ctx, err)
				}
				return upload, fail("FILE_TOO_LARGE", 413)
			}
			if file != nil {
				syncErr := file.Sync()
				closeErr := file.Close()
				if syncErr != nil || closeErr != nil {
					return upload, fail("DEPENDENCY_UNAVAILABLE", 503)
				}
			}
			upload.size, upload.sha = size, hex.EncodeToString(hash.Sum(nil))
			total += size
		} else {
			switch name {
			case "brand_id", "module_id", "application_id", "task_id", "previous_file_id":
			default:
				return upload, fail("VALIDATION_ERROR", 422)
			}
			if _, exists := upload.fields[name]; exists {
				return upload, fail("VALIDATION_ERROR", 422)
			}
			value, err := io.ReadAll(io.LimitReader(part, 513))
			if err != nil {
				return upload, uploadReadError(ctx, err)
			}
			if len(value) > 512 || (protected && !utf8.Valid(value)) {
				return upload, fail("VALIDATION_ERROR", 422)
			}
			upload.fields[name] = string(value)
			if !protected {
				if err := runPrecheck(); err != nil {
					return upload, err
				}
			}
			total += int64(len(value))
		}
		if total > maxBytes+4096 {
			return upload, fail("FILE_TOO_LARGE", 413)
		}
	}
	if protected && upload.filename == "" {
		return upload, fail("VALIDATION_ERROR", 422)
	}
	// Drain the bounded epilogue before allowing a keep-alive response.
	if _, err := io.Copy(io.Discard, r.Body); err != nil {
		return upload, uploadReadError(ctx, err)
	}
	if err := ctx.Err(); err != nil {
		return upload, uploadReadError(ctx, err)
	}
	return upload, nil
}

func (a *App) uploadFile(w http.ResponseWriter, r *http.Request) {
	reject := func(err error) {
		// Avoid net/http draining a rejected upload before the response.
		w.Header().Set("Connection", "close")
		a.error(w, err)
	}
	principal, err := a.Identity.Authenticate(a, r)
	if err == nil {
		err = checkPrincipalEmployee(a.DB.WithContext(r.Context()), principal)
	}
	if err != nil {
		reject(err)
		return
	}
	protected := a.Config.OperationReceiptUploads
	shared := a.Config.SharedNASRoot != ""
	if shared && (!protected || !a.Config.OperationReceipts) || !shared && (a.Config.Mode == "production" || !a.Config.EnableLocal) {
		reject(fail("FILE_ADAPTER_UNAVAILABLE", 503))
		return
	}
	if protected {
		if principal.Kind != "employee" {
			reject(fail("PERMISSION_DENIED", 403))
			return
		}
		if _, err := receiptRequestHeaders(r, principal.EmployeeID, receiptRoutes["POST /api/core/v1/files"]); err != nil {
			reject(err)
			return
		}
	} else {
		if err := a.rejectDisabledReceiptWrite(r, true); err != nil {
			reject(err)
			return
		}
		if !validID(r.Header.Get("Idempotency-Key")) {
			reject(fail("IDEMPOTENCY_KEY_REQUIRED", 422))
			return
		}
	}
	if a.Config.MaxFileBytes < 1 || a.Config.MaxFileBytes > math.MaxInt64-65537 {
		reject(fail("FILE_ADAPTER_UNAVAILABLE", 503))
		return
	}
	var stage stagedUpload
	var storageRoot *os.Root
	slotHeld := false
	defer func() {
		if storageRoot != nil {
			_ = storageRoot.Close()
		}
		if slotHeld {
			<-a.uploadSlots
		}
	}()
	// The server-wide write deadline also covers body receipt. Give this route
	// a bounded response window that includes reservation and cleanup.
	_ = http.NewResponseController(w).SetWriteDeadline(time.Now().Add(uploadBodyTimeout + 3*uploadDBTimeout))
	// Only a preauthorized file part can hold a slot or create staging.
	var receipt OperationReceipt
	ownedReservation := false
	var receiptInput *receiptRequest
	var replay *OperationReplayKey
	holdSlot := func() error {
		if slotHeld {
			return nil
		}
		select {
		case a.uploadSlots <- struct{}{}:
			slotHeld = true
			return nil
		default:
			return fail("UPLOAD_CAPACITY_UNAVAILABLE", 503)
		}
	}
	stageFile := func(fields map[string]string) error {
		check := func(tx *gorm.DB) error { return a.checkReviewUpload(tx, fields) }
		if err := holdSlot(); err != nil {
			return err
		}
		if storageRoot == nil {
			root, err := a.openFileUploadRoot()
			if err != nil {
				return err
			}
			storageRoot = root
		}
		root := storageRoot
		if protected {
			if receipt.UploadStorageKey == nil || !validUploadKey(*receipt.UploadStorageKey) {
				return fail("DEPENDENCY_UNAVAILABLE", 503)
			}
			stage = stagedUpload{root, *receipt.UploadStorageKey}
		}
		if err := root.Mkdir(uploadJournal, 0700); err != nil && !errors.Is(err, os.ErrExist) {
			return fail("DEPENDENCY_UNAVAILABLE", 503)
		}
		if exists, err := uploadJournalExists(root); err != nil || !exists {
			return fail("DEPENDENCY_UNAVAILABLE", 503)
		}
		if protected {
			return a.reserveProtectedUpload(r, receipt, stage, check)
		}
		candidate := stagedUpload{root, newID()}
		if err := root.Mkdir(candidate.directory(), 0700); err != nil {
			return fail("DEPENDENCY_UNAVAILABLE", 503)
		}
		// The directory must exist before reserving a durable intent, so
		// recovery can reconcile failures between the two operations.
		stage = candidate
		err = reserveUpload(r.Context(), a.DB, stage.key, check)
		if err == nil {
			return nil
		}
		var api *APIError
		if errors.As(err, &api) && api.Code == "UPLOAD_CAPACITY_UNAVAILABLE" {
			// Expired slots are reclaimed before refusing the upload.
			recovery, cancel := context.WithTimeout(r.Context(), uploadDBTimeout)
			recovered, recoveryErr := RecoverLocalUploads(recovery, a.Config, a.DB)
			cancel()
			a.reportMaintenanceFailure(MaintenanceFailure{Operation: "upload.reclaim", StorageKey: stage.key, Failures: 1, Recovered: recovered, Cause: recoveryErr})
			if recovered > 0 {
				return reserveUpload(r.Context(), a.DB, stage.key, check)
			}
		}
		return err
	}
	reserve := func(upload receivedUpload) (bool, error) {
		if protected {
			var err error
			receiptInput, err = operationReceiptUploadInput(r, principal.EmployeeID, upload.fields, upload.filename)
			if err != nil {
				return false, err
			}
			ctx, cancel := context.WithTimeout(r.Context(), uploadDBTimeout)
			defer cancel()
			db := a.DB.WithContext(ctx)
			replay, err = findOperationReplay(db, receiptInput)
			if err != nil {
				return false, err
			}
			if replay == nil {
				if err := a.checkReviewUpload(db, upload.fields); err != nil {
					return false, err
				}
				if err := holdSlot(); err != nil {
					return false, err
				}
				// A missing NAS must fail before a receipt can occupy the employee gate.
				if shared {
					storageRoot, err = a.openFileUploadRoot()
					if err != nil {
						return false, err
					}
				}
				receipt, err = a.reserveReceipt(db, principal, receiptInput)
				if errors.Is(err, gorm.ErrDuplicatedKey) || operationReservationConflict(err) {
					other, lookupErr := findOperationReplay(db, receiptInput)
					if lookupErr != nil {
						return false, lookupErr
					}
					if other != nil {
						replay, err = other, nil
					}
				}
				if err != nil {
					return false, err
				}
				ownedReservation = replay == nil
			}
			if replay != nil {
				if replay.DigestVersion != receiptDigestVersion {
					return false, fail("DEPENDENCY_UNAVAILABLE", 503)
				}
				if missingReceiptRequestHash(replay.RequestHash) {
					err := a.resolveUnboundUploadReplay(db, replay)
					if isUnknownOperationError(err) {
						w.Header().Set("Operation-Id", receiptInput.OperationID)
					}
					return false, err
				}
				return false, nil
			}
		}
		if err := stageFile(upload.fields); err != nil {
			return false, err
		}
		return true, nil
	}
	upload, err := receiveUpload(w, r, &stage, a.Config.MaxFileBytes, protected, func(fields map[string]string) error {
		if protected {
			return a.protectedUploadPrecheck(r, principal, fields)
		}
		// Reject unauthorized uploaders before the file body is written; the
		// commit transaction re-checks because grants can change mid-upload.
		ctx, cancel := context.WithTimeout(r.Context(), uploadDBTimeout)
		defer cancel()
		return authorize(a.DB.WithContext(ctx), principal, fields["brand_id"], fields["module_id"], fields["application_id"], "file.upload")
	}, reserve)
	if protected && err == nil {
		receiptInput.bindUpload(upload.size, upload.sha)
		if replay != nil {
			a.respondOperationReplay(w, r, principal, receiptInput, *replay)
			return
		}
		err = a.bindProtectedUpload(r, receipt, receiptInput)
	}
	var result any
	if err == nil {
		ctx, cancel := context.WithTimeout(r.Context(), uploadDBTimeout)
		result, err = a.commitUpload(r.WithContext(ctx), principal, stage, upload, receiptInput, receipt)
		cancel()
	}
	uncertain := isUnknownOperationError(err)
	if stage.key != "" && !uncertain {
		// Cleanup uses a fresh deadline and the durable intent. If it fails,
		// the maintenance command can reclaim the slot after the lease expires.
		if _, cleanErr := stage.clean(context.WithoutCancel(r.Context()), a.DB, false); cleanErr != nil {
			a.reportMaintenanceFailure(MaintenanceFailure{Operation: "upload.cleanup", StorageKey: stage.key, Failures: 1, Cause: cleanErr})
			uncertain = err != nil
		} else if protected && err != nil {
			if settleErr := a.settleUploadReceipt(r.Context(), receipt, stage); settleErr != nil {
				a.reportMaintenanceFailure(MaintenanceFailure{Operation: "upload.cleanup", StorageKey: stage.key, Failures: 1, Cause: settleErr})
				uncertain = true
			}
		}
	}
	if err != nil {
		if protected && replay == nil && receipt.OperationIDHash != "" && (uncertain || ownedReservation && stage.key == "") {
			a.recordOperationUnknown(r.Context(), receipt)
			w.Header().Set("Operation-Id", receipt.OperationID)
			err = unknown("DEPENDENCY_UNAVAILABLE")
		}
		reject(err)
		return
	}
	if protected {
		w.Header().Set("Operation-Id", receipt.OperationID)
	}
	a.respond(w, Result{Status: 201, Body: result})
}

func (a *App) commitUpload(r *http.Request, principal Principal, stage stagedUpload, upload receivedUpload, receiptInput *receiptRequest, reserved OperationReceipt) (any, error) {
	bid, module, aid := upload.fields["brand_id"], upload.fields["module_id"], upload.fields["application_id"]
	task, previous := upload.fields["task_id"], upload.fields["previous_file_id"]
	if upload.filename == "" || !validID(bid) || !validID(aid) || !checkModule(module) || (task != "" && !validID(task)) || (previous != "" && !validID(previous)) {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	payload := map[string]any{"brand_id": bid, "module_id": module, "application_id": aid, "task_id": task, "previous_file_id": previous, "name": upload.filename, "size": upload.size, "sha256": upload.sha}
	var out any
	err := coreTransaction(a.DB.WithContext(r.Context()), func(tx *gorm.DB) error {
		var gate OperationEmployeeGate
		var receipt OperationReceipt
		var actor Employee
		if receiptInput != nil {
			var err error
			gate, receipt, err = lockReservedOperation(tx, reserved, receiptInput)
			if err != nil {
				return err
			}
			if receipt.UploadStorageKey == nil || *receipt.UploadStorageKey != stage.key {
				return fail("DEPENDENCY_UNAVAILABLE", 503)
			}
			execution, err := reserveLegacyExecution(tx, principal, receiptInput)
			if err != nil {
				return err
			}
			tx = tx.WithContext(context.WithValue(r.Context(), receiptExecutionKey{}, execution))
		}
		if err := a.checkReviewUpload(tx, upload.fields); err != nil {
			return err
		}
		intent := tx.Model(&FileUploadIntent{}).Where("storage_key = ? AND phase = ? AND expires_at > ?", stage.key, uploadStaging, now()).Update("phase", uploadPublishing)
		if intent.Error != nil {
			return intent.Error
		}
		if intent.RowsAffected != 1 {
			return fail("DEPENDENCY_UNAVAILABLE", 503)
		}
		if receiptInput != nil {
			if err := lock(tx).First(&actor, "id = ?", principal.EmployeeID).Error; err != nil {
				return authorizationLookup(err, "UNAUTHENTICATED", 401)
			}
		}
		if err := checkPrincipalEmployee(tx, principal); err != nil {
			return err
		}
		permissions := tx
		if receiptInput != nil {
			permissions = lock(tx).Session(&gorm.Session{})
		}
		if err := authorize(permissions, principal, bid, module, aid, "file.upload"); err != nil {
			return err
		}
		if receiptInput != nil {
			if err := authorize(permissions, principal, bid, module, aid, "file.metadata.read"); err != nil {
				return err
			}
		}
		var committedFile FileRecord
		var err error
		out, err = idem(tx, principal, r.Header.Get("Idempotency-Key"), "file.upload:"+bid, payload, func() (any, error) {
			version := int64(1)
			lineage := newID()
			if previous != "" {
				var old FileRecord
				if err := mgFind(tx, &old, "id = ?", previous); err != nil {
					return nil, err
				}
				if old.privateRapidoFile() || old.BrandID != bid || old.ModuleID != module || old.ApplicationID != aid {
					return nil, fail("RESOURCE_NOT_FOUND", 404)
				}
				var count int64
				if err := tx.Model(&FileRecord{}).Where("lineage_id = ? AND version > ?", old.LineageID, old.Version).Count(&count).Error; err != nil {
					return nil, err
				}
				if count > 0 {
					return nil, fail("REVISION_CONFLICT", 409)
				}
				lineage, version = old.LineageID, old.Version+1
			}
			row := FileRecord{ID: newID(), BrandID: bid, ModuleID: module, ApplicationID: aid, TaskID: task, OriginalName: upload.filename,
				MimeType: "application/octet-stream", Size: upload.size, SHA256: upload.sha, StorageKey: stage.key, LineageID: lineage, Version: version, PreviousFileID: previous, CreatedBy: principal.EmployeeID, CreatedAt: now()}
			if err := tx.Create(&row).Error; err != nil {
				// The pre-check above can race another upload of the same lineage.
				if errors.Is(err, gorm.ErrDuplicatedKey) {
					return nil, fail("REVISION_CONFLICT", 409)
				}
				return nil, err
			}
			if err := audit(tx, principal, "file.upload", bid, aid, "success", map[string]any{"file_id": row.ID, "sha256": upload.sha}); err != nil {
				return nil, err
			}
			if err := stage.publish(); err != nil {
				return nil, err
			}
			committedFile = row
			return fileMetadata(row), nil
		})
		if err != nil || receiptInput == nil {
			return err
		}
		if err := recordCommittedOperation(tx, &receipt, actor, committedFile); err != nil {
			return err
		}
		return tx.Model(&gate).Update("lease_expires_at", nil).Error
	})
	return out, err
}
