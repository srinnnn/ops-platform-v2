package core

import (
	"crypto/hmac"
	"encoding/json"
	"net/http"

	"gorm.io/gorm"
)

// A request-local grant, never a resource principal with a live lease. Its
// only consumers are the original lease check and the second, terminal event.
type bapeArchiveAccess struct {
	grant   bapeArchiveGrant
	ex      Execution
	res     Resource
	binding serviceTaskBinding
	in      reviewStart
	row     serviceTaskWorkspace
	doc     bapeChromeDocument
}

func (a *App) activeBapeArchive(tx *gorm.DB, ex Execution, res Resource, account AccountLock, b serviceTaskBinding, g *bapeArchiveGrant) (*bapeArchiveAccess, error) {
	denied := fail("PERMISSION_DENIED", 403)
	if g == nil || !g.ExpiresAt.After(now()) || !a.bapeArchiveIncident(b.TaskID, ex.ID) || !bapeScope(ex.BrandID, b.ApplicationID) ||
		b.ExecutionID != ex.ID || b.Report != "" || b.Revoked || b.ExpiresAt == nil || b.ExpiresAt.Before(g.ExpiresAt) || !b.matchesExecution(ex) ||
		ex.Revision != g.Revision || ex.State != "OUTCOME_UNKNOWN" || ex.ErrorCode != "LEASE_EXPIRED" || ex.EventRevision != 1 ||
		ex.ClosureState != "" || ex.RecoveryRef != "" || ex.ResultRef != "" || ex.Kind != "EMPLOYEE_AGENT" ||
		ex.LeaseExpiresAt == nil || ex.LeaseExpiresAt.After(now()) || account.AccountRef != ex.AccountRef || account.ExecutionID != ex.ID || account.Fence != ex.Fence ||
		res.ID != ex.ResourceID || res.State != "QUARANTINED" || res.EmployeeID != ex.EmployeeID || res.OwnerSubject != ex.EmployeeID ||
		res.LastHeartbeat == nil || res.Kind != ex.Kind || !contains(res.Capabilities, "p4-session") || !reviewResourceEligible(res, ex.BrandID, b.ApplicationID) {
		return nil, denied
	}
	actor := Principal{Kind: "employee", EmployeeID: ex.EmployeeID, Subject: ex.EmployeeID}
	if requireAdmin(lock(tx), actor) != nil || lockCurrentApproval(tx, LoginSession{SessionHash: g.Login, EmployeeID: ex.EmployeeID}) != nil ||
		checkReviewWrite(tx, b) != nil {
		return nil, denied
	}
	var grants []reviewSessionGrant
	if lock(tx).Where("execution_id = ? OR resource_id = ?", ex.ID, res.ID).Limit(2).Find(&grants).Error != nil || len(grants) != 1 {
		return nil, denied
	}
	old := grants[0]
	in, err := reviewAssignment(tx, old)
	var original bapeOriginalBrowser
	if err != nil || old.ExecutionID != ex.ID || old.TaskID != b.TaskID || old.ResourceID != ex.ResourceID || old.EmployeeID != ex.EmployeeID ||
		old.LoginHash == g.Login || old.ExpiresAt.After(now()) || old.RedeemBy.After(now()) || !in.ChromeBapePrice || in.ScheduledReviews ||
		!a.expiredBapeBrowser(tx, old, in, "0.2.10", &original) || bapeArchiveAssignment(ex, res, b, original) != g.Assignment {
		return nil, denied
	}
	var events []ResourceEvent
	sender := digest([]any{res.ID, res.Generation})
	if tx.Where("execution_id = ? OR sender = ?", ex.ID, sender).Limit(2).Find(&events).Error != nil ||
		len(events) != 1 || !initialBapeEvent(events[0], ex, sender) || digest(events[0]) != g.Event {
		return nil, denied
	}
	scope := workspaceScope{service: b.ServiceID, module: "P4", app: b.ApplicationID, brand: b.BrandID}
	row, ok := a.registeredPilotWorkspace(tx, b.BrandID, b.ApplicationID, b.TaskID, b.EmployeeID)
	var doc bapeChromeDocument
	if !ok || !registeredPilotOriginal(tx, scope, row) || json.Unmarshal([]byte(row.Payload), &doc) != nil || doc.Task.Binding == nil ||
		!doc.Task.Started || doc.Task.baselineDigest("") == "" || doc.Task.notSent() || doc.Task.exportRejected() || doc.Task.Failure != "" {
		return nil, denied
	}
	if doc.Task.ArchiveRef == "" {
		if digest([]string{string(row.Payload), string(row.Summary)}) != g.Original {
			return nil, denied
		}
	} else if doc.Task.ArchiveRef != g.Ref || !doc.Task.UploadStarted || !validSHA256(g.Credential) || !a.validArchiveCapture(doc.Task.Capture) {
		return nil, denied
	}
	return &bapeArchiveAccess{grant: *g, ex: ex, res: res, binding: b, in: in, row: row, doc: doc}, nil
}

func (a *App) validArchiveCapture(capture string) bool {
	return capture == "" || validSHA256(capture) && (a.syntheticBapeArchive() || textHash(capture) == bapeArchiveCapture)
}

// Keep resource -> execution -> account -> binding order for approval, PKCE
// exchange, lease verification, service closure and the terminal event.
func (a *App) loadBapeArchive(tx *gorm.DB, id string) (*bapeArchiveAccess, error) {
	denied := fail("UNAUTHENTICATED", 401)
	if a.Config.SharedWorkload == nil || !validID(id) {
		return nil, denied
	}
	var snapshot Execution
	if tx.Select("id", "resource_id").Take(&snapshot, "id = ?", id).Error != nil {
		return nil, denied
	}
	var res Resource
	var ex Execution
	if lock(tx).Take(&res, "id = ?", snapshot.ResourceID).Error != nil || lock(tx).Take(&ex, "id = ?", id).Error != nil ||
		!bapeScope(ex.BrandID, mapString(ex.Envelope, "application_id")) || !a.bapeArchiveIncident(mapString(ex.Envelope, "task_id"), id) {
		return nil, denied
	}
	account, err := reviewClosureAccount(tx, ex)
	if err != nil {
		return nil, err
	}
	b, err := a.activeReviewBinding(tx, SharedTaskScope{ModuleID: "P4", BrandID: ex.BrandID, ApplicationID: bapeToolkitApp, TaskID: mapString(ex.Envelope, "task_id")})
	if err != nil {
		return nil, err
	}
	g, err := readBapeArchive(tx, id)
	if err != nil || g == nil {
		return nil, denied
	}
	return a.activeBapeArchive(tx, ex, res, account, b, g)
}

func (a *App) redeemBapeArchive(w http.ResponseWriter, r *http.Request, b reviewSessionRedemption) {
	if b.Version != "" || b.Capabilities != nil || b.CollectionSourceProtocol != "" || r.URL.RawQuery != "" {
		a.error(w, fail("VALIDATION_ERROR", 422))
		return
	}
	challenge := reviewProofDigest(b.Verifier)
	token := reviewSessionBearerPrefix + reviewProofDigest(bapeArchivePurpose+"\x00"+b.Verifier)
	var result map[string]any
	err := coreTransaction(a.DB.WithContext(r.Context()), func(tx *gorm.DB) error {
		var index IdempotencyRecord
		if tx.Take(&index, "key_hash = ?", retiredReviewKey(challenge)).Error != nil ||
			index.RequestHash != digest([]string{bapeArchivePurpose, index.Owner, challenge}) {
			return fail("REVIEW_SESSION_NOT_APPROVED", 404)
		}
		x, err := a.loadBapeArchive(tx, index.Owner)
		if err != nil {
			return err
		}
		g := x.grant
		if g.Challenge != challenge || g.Ref != index.Response || !g.RedeemBy.After(now()) {
			return fail("REVIEW_SESSION_APPROVAL_EXPIRED", 410)
		}
		if g.Credential == "" {
			g.Credential = textHash(token)
			update := tx.Model(&IdempotencyRecord{}).Where("key_hash = ? AND request_hash = ?", archiveKey(x.ex.ID), digest(x.grant)).
				Updates(map[string]any{"request_hash": digest(g), "response": string(mustJSON(g))})
			if update.Error != nil {
				return update.Error
			}
			if update.RowsAffected != 1 {
				return fail("RECOVERY_STATE_CONFLICT", 409)
			}
			if err := audit(tx, Principal{Kind: "resource", Subject: x.res.ID, EmployeeID: x.ex.EmployeeID}, "automation.review_archive.redeem", x.ex.BrandID, x.in.ApplicationID, "success", map[string]any{"execution_id": x.ex.ID, "task_id": x.in.TaskID}); err != nil {
				return err
			}
		} else if !hmac.Equal([]byte(g.Credential), []byte(textHash(token))) {
			return fail("UNAUTHENTICATED", 401)
		}
		result = map[string]any{"device_bearer": token, "archive_only": true, "expires_at": g.ExpiresAt,
			"execution_id": x.ex.ID, "resource_id": x.res.ID, "resource_generation": x.res.Generation,
			"brand_id": x.ex.BrandID, "application_id": x.in.ApplicationID, "task_id": x.in.TaskID}
		return nil
	})
	if err != nil {
		a.error(w, err)
		return
	}
	a.respond(w, result)
}

func (a *App) bapeArchivePrincipal(tx *gorm.DB, id, bearer string) (Principal, error) {
	// Check the token before touching any resource or permission locks.
	denied := fail("UNAUTHENTICATED", 401)
	if !validID(id) {
		return Principal{}, denied
	}
	g, err := readBapeArchive(tx, id)
	if err != nil || g == nil || !hmac.Equal([]byte(g.Credential), []byte(textHash(bearer))) {
		return Principal{}, denied
	}
	x, err := a.loadBapeArchive(tx, id)
	if err != nil || x.grant != *g {
		return Principal{}, denied
	}
	return Principal{Kind: "resource", Subject: x.res.ID, ResourceID: x.res.ID, ResourceGeneration: x.res.Generation,
		EmployeeID: x.ex.EmployeeID, ReviewExecutionID: id, archive: x}, nil
}

func (x *bapeArchiveAccess) check(task, brand, app, resource string, generation int64, lease string, fence int64) (any, error) {
	if task != x.in.TaskID || brand != x.in.BrandID || app != x.in.ApplicationID || resource != x.res.ID || generation != x.res.Generation ||
		lease != x.ex.LeaseID || fence != x.ex.Fence || !x.grant.ExpiresAt.After(now()) {
		return nil, fail("LEASE_CONFLICT", 409)
	}
	return reviewStartResponse(map[string]any{"employee_id": x.ex.EmployeeID, "task_id": task, "execution_id": x.ex.ID,
		"execution_revision": x.ex.Revision, "resource_id": resource, "resource_generation": generation,
		"lease_id": lease, "fencing_token": fence, "brand_id": brand, "application_id": app, "execution_target": x.res.Kind,
		"lease_expires_at": x.ex.LeaseExpiresAt, "archive_only": true, "archive_expires_at": x.grant.ExpiresAt, "archive_ref": x.grant.Ref,
		chromeBapeScope: true, "binding_id": x.in.BindingID, "binding_generation": x.in.Generation}), nil
}
