package core

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"gorm.io/gorm"
)

const exportEvidencePrefix = "export-evidence-"
const privatePartLimit = 1 << 20

var exportEvidenceName = regexp.MustCompile("^evidence-[0-9]{6}\\.json\\.part$")

type privatePartPolicy struct {
	app, brand, prefix, operationHeader string
	filename                            *regexp.Regexp
	zeroName                            string
}

var exportParts = privatePartPolicy{reviewProfiles["export"].ApplicationID, reviewProfiles["export"].BrandID, exportEvidencePrefix, "X-EXPORT-Evidence-Operation", exportEvidenceName, "evidence-000000.json.part"}
var documentPDFParts = privatePartPolicy{reviewProfiles["document"].ApplicationID, reviewProfiles["document"].BrandID, "document-pdf-", "X-Document-PDF-Operation", regexp.MustCompile(`^source-[0-9a-f]{64}-[0-9]{3}\.pdf\.part$`), ""}

func (policy privatePartPolicy) validOperation(op string) bool {
	tail, ok := strings.CutPrefix(op, policy.prefix)
	return ok && validSHA256(tail)
}

func (a *App) privatePartScope(policy privatePartPolicy) (workspaceScope, error) {
	key := taskWorkspaceScopeKey{"P4", policy.app, policy.brand}
	grant, ok := a.taskWorkspaceGrants[key]
	if !ok || a.Config.SharedWorkload == nil || (policy.app == reviewProfiles["export"].ApplicationID && !a.reviewScopeEnabled(key.brand, key.application)) {
		return workspaceScope{}, fail("PERMISSION_DENIED", 403)
	}
	return workspaceScope{service: a.Config.SharedWorkload.ServiceID, module: key.module, app: key.application, brand: key.brand, report: grant.report}, nil
}

func evidenceOwner(db *gorm.DB, scope workspaceScope, task, employee string, write bool) error {
	parent, err := findWorkspace(db.Select("task_id", "employee_id"), scope, task)
	if err != nil {
		return err
	}
	if parent.TaskID != task || parent.EmployeeID != employee {
		return fail("RESOURCE_NOT_FOUND", 404)
	}
	return scope.checkBinding(db, parent, write)
}

func (a *App) authorizePrivatePartWrite(db *gorm.DB, access serviceArchiveAccess, policy privatePartPolicy) error {
	scope, err := a.privatePartScope(policy)
	if err != nil {
		return err
	}
	if access.scope.ModuleID != scope.module || access.scope.ApplicationID != scope.app || access.scope.BrandID != scope.brand ||
		access.scope.Report != scope.report || access.principal.Subject != scope.service || access.receiptScope != serviceArchiveScope {
		return fail("PERMISSION_DENIED", 403)
	}
	if err := access.authorize(db); err != nil {
		return err
	}
	if err := scope.authorize(db, access.principal.EmployeeID, "execute"); err != nil {
		return err
	}
	return evidenceOwner(db, scope, access.scope.TaskID, access.principal.EmployeeID, true)
}

func (a *App) putPrivatePart(w http.ResponseWriter, r *http.Request, access serviceArchiveAccess, op string, in serviceArchiveInput, policy privatePartPolicy) {
	reject := func(err error) {
		w.Header().Set("Connection", "close")
		a.error(w, err)
	}
	scope, err := a.privatePartScope(policy)
	if err != nil {
		reject(err)
		return
	}
	if in.Role != "evidence" || !policy.validOperation(op) || !policy.filename.MatchString(in.Filename) ||
		in.Filename == policy.zeroName || in.Size == 0 {
		reject(fail("VALIDATION_ERROR", 422))
		return
	}
	if in.Size > privatePartLimit {
		reject(fail("FILE_TOO_LARGE", 413))
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), uploadDBTimeout)
	err = a.authorizePrivatePartWrite(a.DB.WithContext(ctx), access, policy)
	cancel()
	if err != nil {
		reject(err)
		return
	}
	select {
	case a.uploadSlots <- struct{}{}:
		defer func() { <-a.uploadSlots }()
	default:
		reject(fail("UPLOAD_CAPACITY_UNAVAILABLE", 503))
		return
	}
	control := http.NewResponseController(w)
	_ = control.SetReadDeadline(time.Now().Add(uploadBodyTimeout))
	defer control.SetReadDeadline(time.Time{})
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, in.Size))
	if err != nil {
		reject(uploadReadError(r.Context(), err))
		return
	}
	sum := sha256.Sum256(body)
	if int64(len(body)) != in.Size || hex.EncodeToString(sum[:]) != in.SHA256 {
		reject(fail("FILE_INTEGRITY_MISMATCH", 422))
		return
	}
	out := Result{Status: http.StatusOK}
	ctx, cancel = context.WithTimeout(r.Context(), uploadDBTimeout)
	defer cancel()
	err = coreTransaction(a.DB.WithContext(ctx), func(tx *gorm.DB) error {
		if err := a.authorizePrivatePartWrite(lock(tx).Session(&gorm.Session{}), access, policy); err != nil {
			return err
		}
		var err error
		out.Body, err = idem(tx, access.principal, op, access.receiptScope, in, func() (any, error) {
			if access.expiresAt == 0 || access.expiresAt <= now().Unix() {
				return nil, fail("UNAUTHENTICATED", 401)
			}
			fileID := newID()
			// Dedicated key domains keep parts out of normal task reads, owner lists
			// and their idempotency namespace, including on rollback to an older Core.
			part := serviceTaskWorkspace{
				TaskKey:       scope.key("evidence-part", in.Scope.TaskID, op),
				OwnerKey:      scope.key("evidence-file", fileID),
				EmployeeScope: scope.key("evidence-owner", in.Scope.TaskID, access.principal.EmployeeID),
				CreationNonce: newID(), TaskID: in.Scope.TaskID, EmployeeID: access.principal.EmployeeID,
				IdempotencyKey: op, RequestSHA256: in.SHA256, Revision: 1, Summary: "{}",
				Payload: workspaceJSON(strconv.Quote(base64.StdEncoding.EncodeToString(body))),
			}
			if err := tx.Create(&part).Error; err != nil {
				return nil, err
			}
			if err := audit(tx, access.principal, "file.upload", scope.brand, scope.app, "success",
				map[string]any{"file_id": fileID, "file_role": in.Role, "task_id": in.Scope.TaskID, "sha256": in.SHA256}); err != nil {
				return nil, err
			}
			out.Status = http.StatusCreated
			return serviceArchiveReceipt{in, fileID}, nil
		})
		return err
	})
	if err != nil {
		reject(err)
		return
	}
	a.respond(w, out)
}

func (a *App) readPrivatePart(tx *gorm.DB, r *http.Request, p Principal, policy privatePartPolicy) (any, error) {
	if p.Kind != "employee" {
		return nil, fail("PERMISSION_DENIED", 403)
	}
	scope, err := a.privatePartScope(policy)
	if err != nil {
		return nil, err
	}
	q, err := url.ParseQuery(r.URL.RawQuery)
	task, fileID := r.PathValue("task_id"), r.PathValue("file_id")
	ops := r.Header.Values(policy.operationHeader)
	if err != nil || len(q) != 1 || len(q["brand_id"]) != 1 || !validID(task) || !validID(fileID) || len(ops) != 1 || !policy.validOperation(ops[0]) {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	if q.Get("brand_id") != scope.brand {
		return nil, fail("RESOURCE_NOT_FOUND", 404)
	}
	if err := scope.authorize(tx, p.EmployeeID, "view"); err != nil {
		return nil, err
	}
	if err := a.authorizeTaskFile(tx, scope, task, p.EmployeeID, true); err != nil {
		return nil, err
	}
	var part serviceTaskWorkspace
	if err := authorizationLookup(tx.Take(&part,
		"task_key = ? AND owner_key = ? AND employee_scope = ? AND task_id = ? AND employee_id = ? AND idempotency_key = ?",
		scope.key("evidence-part", task, ops[0]), scope.key("evidence-file", fileID),
		scope.key("evidence-owner", task, p.EmployeeID), task, p.EmployeeID, ops[0]).Error, "RESOURCE_NOT_FOUND", 404); err != nil {
		return nil, err
	}
	access := serviceArchiveAccess{principal: Principal{Kind: "service", Subject: scope.service}, receiptScope: serviceArchiveScope}
	receipt, err := lookupServiceArchive(tx, access, ops[0])
	if err != nil {
		return nil, err
	}
	expected := SharedTaskScope{ModuleID: scope.module, ApplicationID: scope.app, BrandID: scope.brand, TaskID: task, Report: scope.report}
	if receipt == nil || receipt.Scope != expected || receipt.Role != "evidence" || receipt.FileID != fileID ||
		!policy.filename.MatchString(receipt.Filename) || receipt.Size <= 0 || receipt.Size > privatePartLimit ||
		receipt.SHA256 != part.RequestSHA256 || len(part.Payload) != 2+base64.StdEncoding.EncodedLen(int(receipt.Size)) {
		return nil, fail("FILE_INTEGRITY_ERROR", 503)
	}
	encoded, err := strconv.Unquote(string(part.Payload))
	if err != nil {
		return nil, fail("FILE_INTEGRITY_ERROR", 503)
	}
	body, err := base64.StdEncoding.DecodeString(encoded)
	sum := sha256.Sum256(body)
	if err != nil || int64(len(body)) != receipt.Size || hex.EncodeToString(sum[:]) != receipt.SHA256 {
		return nil, fail("FILE_INTEGRITY_ERROR", 503)
	}
	if err := audit(tx, p, "file.download", scope.brand, scope.app, "success", map[string]any{"file_id": fileID, "file_role": "evidence", "task_id": task}); err != nil {
		return nil, err
	}
	return Result{Data: body, ContentType: "application/octet-stream", Headers: map[string]string{
		"Content-Length": strconv.FormatInt(receipt.Size, 10), "X-File-SHA256": receipt.SHA256,
	}}, nil
}

func (a *App) readExportEvidence(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	return a.readPrivatePart(tx, r, p, exportParts)
}

func (a *App) readDocumentPDF(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	return a.readPrivatePart(tx, r, p, documentPDFParts)
}
