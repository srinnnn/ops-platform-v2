package core

import (
	"context"
	"mime"
	"mime/multipart"
	"net/http"
	"net/url"
	"strings"
	"unicode/utf8"

	"gorm.io/gorm"
)

func (a *App) resolveUnboundUploadReplay(db *gorm.DB, replay *OperationReplayKey) error {
	binding, err := a.readOperationReplayBinding(db, *replay)
	if err != nil {
		return authorizationLookup(err, "RESOURCE_NOT_FOUND", 404)
	}
	if !missingReceiptRequestHash(binding.RequestHash) {
		replay.RequestHash = binding.RequestHash
		return nil
	}
	switch binding.State {
	case receiptPending, receiptUnknown:
		return unknown("DEPENDENCY_UNAVAILABLE")
	case receiptNotApplied:
		return fail("IDEMPOTENCY_CONFLICT", 409)
	default:
		return fail("DEPENDENCY_UNAVAILABLE", 503)
	}
}

// Inspect all raw disposition lines and their parameter names before MIME
// parsing can merge duplicates or decode RFC 2231 extensions.
func protectedUploadDisposition(part *multipart.Part) (name, filename string, hasFile bool, err error) {
	headers := part.Header.Values("Content-Disposition")
	if len(headers) != 1 || len(part.Header.Values("Content-Transfer-Encoding")) != 0 {
		return "", "", false, fail("VALIDATION_ERROR", 422)
	}
	raw := headers[0]
	parameterStart := 0
	quoted, escaped := false, false
	filenameCount, nameCount := 0, 0
	for n := 0; n <= len(raw); n++ {
		if n < len(raw) {
			switch {
			case escaped:
				escaped = false
				continue
			case quoted && raw[n] == '\\':
				escaped = true
				continue
			case raw[n] == '"':
				quoted = !quoted
				continue
			case quoted || raw[n] != ';':
				continue
			}
		}
		if parameterStart > 0 {
			key, value, found := strings.Cut(raw[parameterStart:n], "=")
			if !found {
				return "", "", false, fail("VALIDATION_ERROR", 422)
			}
			key = strings.ToLower(strings.TrimSpace(key))
			switch {
			case strings.HasPrefix(key, "filename*"):
				return "", "", false, fail("INVALID_FILE_NAME", 422)
			case key == "filename":
				filenameCount++
				if filenameCount > 1 || !utf8.ValidString(value) {
					return "", "", false, fail("INVALID_FILE_NAME", 422)
				}
			case strings.HasPrefix(key, "name*"):
				return "", "", false, fail("VALIDATION_ERROR", 422)
			case key == "name":
				nameCount++
				if nameCount > 1 {
					return "", "", false, fail("VALIDATION_ERROR", 422)
				}
			}
		}
		parameterStart = n + 1
	}
	disposition, parameters, parseErr := mime.ParseMediaType(raw)
	if parseErr != nil || !utf8.ValidString(raw) || disposition != "form-data" || nameCount != 1 {
		return "", "", false, fail("VALIDATION_ERROR", 422)
	}
	name = parameters["name"]
	filename, hasFile = parameters["filename"]
	if !utf8.ValidString(name) || name == "" || (!hasFile && name == "file") {
		return "", "", false, fail("VALIDATION_ERROR", 422)
	}
	if hasFile {
		if !utf8.ValidString(filename) {
			return "", "", false, fail("INVALID_FILE_NAME", 422)
		}
		filename, parseErr = url.PathUnescape(filename)
		if parseErr != nil || !utf8.ValidString(filename) {
			return "", "", false, fail("INVALID_FILE_NAME", 422)
		}
	}
	return name, filename, hasFile, nil
}

func (a *App) protectedUploadPrecheck(r *http.Request, p Principal, fields map[string]string) error {
	ctx, cancel := context.WithTimeout(r.Context(), uploadDBTimeout)
	defer cancel()
	db := a.DB.WithContext(ctx)
	bid, mid, aid := fields["brand_id"], fields["module_id"], fields["application_id"]
	if err := authorize(db, p, bid, mid, aid, "file.upload"); err != nil {
		return err
	}
	return authorize(db, p, bid, mid, aid, "file.metadata.read")
}

// Hold the gate while the directory and durable intent are first associated.
// The transaction releases every lock before the caller reads the file body.
func (a *App) reserveProtectedUpload(r *http.Request, row OperationReceipt, stage stagedUpload, checks ...func(*gorm.DB) error) error {
	ctx, cancel := context.WithTimeout(r.Context(), uploadDBTimeout)
	defer cancel()
	return coreTransaction(a.DB.WithContext(ctx), func(tx *gorm.DB) error {
		gate, err := lockOperationGate(tx, row.EmployeeID)
		if err != nil {
			return err
		}
		actual, err := lockOperationReceipt(tx, row.OperationIDHash)
		if err != nil {
			return err
		}
		if !gateOwnsReceipt(gate, actual) || actual.Generation != row.Generation || actual.State != receiptPending ||
			actual.UploadStorageKey == nil || *actual.UploadStorageKey != stage.key ||
			gate.LeaseExpiresAt == nil || !gate.LeaseExpiresAt.After(now().Add(uploadBodyTimeout+uploadDBTimeout)) {
			return unknown("DEPENDENCY_UNAVAILABLE")
		}
		if err := stage.root.Mkdir(stage.directory(), 0700); err != nil {
			return fail("DEPENDENCY_UNAVAILABLE", 503)
		}
		return reserveUploadInTransaction(tx, stage.key, checks...)
	})
}

// Keep the completed stream binding when a later business transaction
// rolls back. No file publication or business write happens in this step.
func (a *App) bindProtectedUpload(r *http.Request, reserved OperationReceipt, input *receiptRequest) error {
	ctx, cancel := context.WithTimeout(r.Context(), uploadDBTimeout)
	defer cancel()
	return coreTransaction(a.DB.WithContext(ctx), func(tx *gorm.DB) error {
		_, _, err := lockReservedOperation(tx, reserved, input)
		return err
	})
}
