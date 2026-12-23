package core

import (
	"context"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"net/http"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

const bindingSchema = "0010_service_task_bindings"

type serviceTaskBinding struct {
	ID              string `gorm:"primaryKey;size:64"`
	ServiceID       string `gorm:"size:128;not null"`
	SharedTaskScope `gorm:"embedded"`
	EmployeeID      string `gorm:"size:128;not null"`
	ExecutionID     string `gorm:"size:128"`
	Revision        int64
	ExpiresAt       *time.Time
	Revoked         bool
}

func bindingID(service, task string) string { return digest([]string{service, task}) }

type persistedTaskTrust struct {
	db                   *gorm.DB
	service, fingerprint string
	configVersion        string
}

func (*persistedTaskTrust) Synthetic() bool { return false }
func matchesWorkloadBearer(bearer, fingerprint string) bool {
	bytes, err := base64.RawURLEncoding.Strict().DecodeString(bearer)
	return err == nil && len(bytes) == 32 && len(bearer) == 43 && subtle.ConstantTimeCompare([]byte(textHash(bearer)), []byte(fingerprint)) == 1
}

func (t *persistedTaskTrust) AuthenticateWorkload(_ context.Context, service, bearer string) error {
	if service != t.service || !matchesWorkloadBearer(bearer, t.fingerprint) {
		return fail("UNAUTHENTICATED", 401)
	}
	return nil
}
func (t *persistedTaskTrust) ResolveTask(ctx context.Context, service string, scope SharedTaskScope) (string, string, error) {
	return t.resolve(t.db.WithContext(ctx), service, scope, false)
}
func (t *persistedTaskTrust) resolve(tx *gorm.DB, service string, scope SharedTaskScope, forUpdate bool) (string, string, error) {
	query := tx
	if forUpdate {
		query = lock(tx)
	}
	var row serviceTaskBinding
	err := query.First(&row, "id = ?", bindingID(service, scope.TaskID)).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return "", "", fail("PERMISSION_DENIED", 403)
	}
	if err != nil {
		return "", "", err
	}
	if service != t.service || row.SharedTaskScope != scope || row.Revoked || row.ExpiresAt == nil || !row.ExpiresAt.After(now()) {
		return "", "", fail("PERMISSION_DENIED", 403)
	}
	if row.ExecutionID != "" {
		frozen, err := reviewWriteFrozen(tx, row)
		if err != nil {
			return "", "", err
		}
		if frozen {
			return "", "", fail("PERMISSION_DENIED", 403)
		}
		var ex Execution
		if err = tx.First(&ex, "id = ?", row.ExecutionID).Error; err != nil {
			return "", "", err
		}
		if !row.matchesExecution(ex) {
			return "", "", fail("PERMISSION_DENIED", 403)
		}
	}
	return row.EmployeeID, digest([]any{row.ID, row.Revision, t.fingerprint, t.configVersion}), nil
}
func (b serviceTaskBinding) matchesExecution(ex Execution) bool {
	if b.EmployeeID != ex.EmployeeID || b.BrandID != ex.BrandID || b.ApplicationID != mapString(ex.Envelope, "application_id") || b.TaskID != mapString(ex.Envelope, "task_id") {
		return false
	}
	return b.ModuleID == "P4" && ex.SourceApplication == "ops-p4-review" ||
		b.ModuleID == "P3" && b.ApplicationID == clearanceWorkspaceApplication && (b.BrandID == anfToolkitBrand || b.BrandID == hcoToolkitBrand) && ex.SourceApplication == "ops-p3-config"
}
func bindingView(row serviceTaskBinding) map[string]any {
	state := "PENDING"
	switch {
	case row.Revoked:
		state = "REVOKED"
	case row.ExpiresAt != nil && row.ExpiresAt.After(now()):
		state = "ACTIVE"
	case row.ExpiresAt != nil:
		state = "EXPIRED"
	}
	return map[string]any{"binding_id": row.ID, "revision": row.Revision, "state": state, "expires_at": row.ExpiresAt}
}

// The employee session cannot reserve or take ownership of an arbitrary P4 task.
// The business service first records the owner from its authenticated creation transaction.
func (a *App) taskIntent(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), uploadDBTimeout)
	defer cancel()
	service, trust, err := a.sharedTrust()
	if err != nil {
		a.error(w, err)
		return
	}
	bearer, err := sharedBearer(r, 8192)
	if err == nil {
		err = trust.AuthenticateWorkload(ctx, service.ServiceID, bearer)
	}
	if err != nil {
		a.error(w, sharedTrustError(err))
		return
	}
	var in struct {
		SharedTaskScope
		EmployeeID string `json:"employee_id"`
	}
	r.Body = http.MaxBytesReader(w, r.Body, 4096)
	if decode(r, &in) != nil || !in.valid() || !validID(in.EmployeeID) {
		a.error(w, fail("VALIDATION_ERROR", 422))
		return
	}
	row := serviceTaskBinding{ID: bindingID(service.ServiceID, in.TaskID), ServiceID: service.ServiceID, SharedTaskScope: in.SharedTaskScope, EmployeeID: in.EmployeeID}
	err = coreTransaction(a.DB.WithContext(ctx), func(tx *gorm.DB) error {
		actor := Principal{Kind: "employee", EmployeeID: in.EmployeeID}
		if e := authorize(tx, actor, in.BrandID, in.ModuleID, in.ApplicationID, in.action()); e != nil {
			return e
		}
		if in.ModuleID == "P3" {
			if !a.clearanceTaskEnabled() {
				return fail("RESOURCE_NOT_FOUND", 404)
			}
			if _, err := a.clearanceTaskExecutionScope(tx, actor, in.BrandID, in.TaskID); err != nil {
				return err
			}
		}
		created := tx.Clauses(clause.OnConflict{DoNothing: true}).Create(&row)
		if created.Error != nil {
			return created.Error
		}
		if e := lock(tx).First(&row, "id = ?", row.ID).Error; e != nil {
			return e
		}
		if row.EmployeeID != in.EmployeeID || row.SharedTaskScope != in.SharedTaskScope {
			return fail("TASK_BINDING_CONFLICT", 409)
		}
		if e := a.checkWorkspaceOwnerForBinding(tx, row); e != nil {
			return e
		}
		if created.RowsAffected == 1 {
			return audit(tx, Principal{Kind: "service", Subject: service.ServiceID}, "service-task.intent", in.BrandID, in.ApplicationID, "success", map[string]any{"binding_id": row.ID})
		}
		return nil
	})
	if err != nil {
		a.error(w, err)
		return
	}
	a.respond(w, bindingView(row))
}
func (a *App) bindTask(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	var req struct {
		ModuleID      string `json:"module_id"`
		BrandID       string `json:"brand_id"`
		ApplicationID string `json:"application_id"`
		Report        string `json:"report,omitempty"`
	}
	if p.Kind != "employee" {
		return nil, fail("PERMISSION_DENIED", 403)
	}
	r.Body = http.MaxBytesReader(nil, r.Body, 4096)
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	scope := SharedTaskScope{ModuleID: req.ModuleID, BrandID: req.BrandID, ApplicationID: req.ApplicationID, Report: req.Report, TaskID: r.PathValue("task_id")}
	if !scope.valid() {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	if err := authorize(tx, p, scope.BrandID, scope.ModuleID, scope.ApplicationID, scope.action()); err != nil {
		return nil, err
	}
	if scope.ModuleID == "P3" {
		if !a.clearanceTaskEnabled() {
			return nil, fail("RESOURCE_NOT_FOUND", 404)
		}
		if a.clearanceSessionEnabled() {
			login, err := readLoginSessionDB(tx, r)
			if err != nil {
				return nil, err
			}
			if login.EmployeeID != p.EmployeeID {
				return nil, fail("PERMISSION_DENIED", 403)
			}
			if err := a.checkCSRF(r, login); err != nil {
				return nil, err
			}
		}
		if _, err := a.clearanceTaskExecutionScope(tx, p, scope.BrandID, scope.TaskID); err != nil {
			return nil, err
		}
	}
	var row serviceTaskBinding
	if err := lock(tx).First(&row, "id = ?", bindingID(a.Config.SharedWorkload.ServiceID, scope.TaskID)).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, fail("TASK_INTENT_NOT_FOUND", 404)
		}
		return nil, err
	}
	if row.EmployeeID != p.EmployeeID || row.SharedTaskScope != scope || row.Revoked {
		return nil, fail("TASK_BINDING_CONFLICT", 409)
	}
	if err := checkReviewWrite(tx, row); err != nil {
		return nil, err
	}
	if e := a.checkWorkspaceOwnerForBinding(tx, row); e != nil {
		return nil, e
	}
	if row.ExpiresAt != nil && row.ExpiresAt.After(now()) {
		return bindingView(row), nil
	}
	expires := now().Add(7 * 24 * time.Hour)
	row.ExpiresAt = &expires
	row.Revision++
	if err := tx.Save(&row).Error; err != nil {
		return nil, err
	}
	if err := audit(tx, p, "service-task.bind", row.BrandID, row.ApplicationID, "success", map[string]any{"binding_id": row.ID, "revision": row.Revision}); err != nil {
		return nil, err
	}
	return bindingView(row), nil
}
func (a *App) revokeTask(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	var req struct {
		ExpectedRevision int64  `json:"expected_revision"`
		Reason           string `json:"reason"`
	}
	if p.Kind != "employee" {
		return nil, fail("PERMISSION_DENIED", 403)
	}
	r.Body = http.MaxBytesReader(nil, r.Body, 4096)
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	if !validSHA256(r.PathValue("binding_id")) || req.ExpectedRevision < 1 || !checkName(req.Reason) {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	var row serviceTaskBinding
	if err := lock(tx).First(&row, "id = ?", r.PathValue("binding_id")).Error; err != nil {
		return nil, err
	}
	if row.EmployeeID != p.EmployeeID {
		if err := requireAdmin(tx, p); err != nil {
			return nil, err
		}
	}
	if err := revision(row.Revision, req.ExpectedRevision); err != nil {
		return nil, err
	}
	if row.Revoked {
		return bindingView(row), nil
	}
	row.Revoked = true
	row.Revision++
	if err := tx.Save(&row).Error; err != nil {
		return nil, err
	}
	if err := audit(tx, p, "service-task.revoke", row.BrandID, row.ApplicationID, "success", map[string]any{"binding_id": row.ID, "revision": row.Revision, "reason": req.Reason}); err != nil {
		return nil, err
	}
	return bindingView(row), nil
}

// Link only this pilot's execution in the same transaction as its creation.
func (a *App) linkReviewExecution(tx *gorm.DB, ex Execution) error {
	c := a.Config.SharedWorkload
	app := mapString(ex.Envelope, "application_id")
	if ex.SourceApplication != "ops-p4-review" || (app != "p4-biore-review" && !additionalReviewApplication(app)) {
		return nil
	}
	if c == nil || c.VerifierRef == "" {
		if additionalReviewApplication(app) {
			return fail("PERMISSION_DENIED", 403)
		}
		return nil
	}
	if !a.reviewScopeEnabled(ex.BrandID, app) {
		return fail("PERMISSION_DENIED", 403)
	}
	var row serviceTaskBinding
	if err := lock(tx).First(&row, "id = ?", bindingID(c.ServiceID, mapString(ex.Envelope, "task_id"))).Error; err != nil {
		return err
	}
	if !row.matchesExecution(ex) || row.Revoked || row.ExpiresAt == nil || !row.ExpiresAt.After(now()) || row.ExecutionID != "" {
		return fail("TASK_BINDING_CONFLICT", 409)
	}
	if err := a.checkActivityWorkspace(tx, row, ex); err != nil {
		return err
	}
	return tx.Model(&row).Update("execution_id", ex.ID).Error
}
