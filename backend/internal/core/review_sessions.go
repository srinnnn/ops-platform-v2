package core

import (
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"net/http"
	"slices"
	"strings"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

const reviewSessionSchema = "0012_p4_review_sessions"
const reviewSessionBearerPrefix = "p4s."
const reviewSessionApprovalTTL = 3 * time.Minute
const reviewSessionExecutionTTL = 2 * time.Hour

type reviewSessionGrant struct {
	Challenge      string  `gorm:"primaryKey;size:43"`
	LoginHash      string  `gorm:"size:64;not null"`
	EmployeeID     string  `gorm:"size:128;not null"`
	BrandID        string  `gorm:"size:128;not null"`
	ApplicationID  string  `gorm:"size:128;not null"`
	TaskID         string  `gorm:"size:128;not null"`
	ExecutionID    string  `gorm:"size:128;not null"`
	ResourceID     string  `gorm:"size:128;not null"`
	CredentialHash *string `gorm:"size:64;uniqueIndex:ux_review_session_credential"`
	RedeemBy       time.Time
	ExpiresAt      time.Time `gorm:"index:ix_review_session_expiry"`
}

func (reviewSessionGrant) TableName() string { return "p4_review_session_grants" }

func validReviewSessionProof(value string) bool {
	if len(value) != 43 {
		return false
	}
	raw, err := base64.RawURLEncoding.Strict().DecodeString(value)
	return err == nil && len(raw) == 32 && base64.RawURLEncoding.EncodeToString(raw) == value
}

func reviewProofDigest(value string) string {
	sum := sha256.Sum256([]byte(value))
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

func (a *App) registerReviewSessions() {
	a.Auth("GET /api/core/v1/automation/review-recovery/{execution_id}", a.reviewRecovery)
	a.Auth("POST /api/core/v1/automation/review-recovery/{execution_id}", a.reviewRecovery)
	a.Auth("GET /api/core/v1/automation/my-review-starts/{execution_id}", a.readReviewStart)
	a.Auth("GET /api/core/v1/me/device-bindings", a.listReviewDevices)
	a.Auth("POST /api/core/v1/automation/my-review-starts", a.approveReviewStart)
	a.Auth("POST /api/core/v1/automation/resources/{resource_id}/review-starts", a.pollReviewStart)
	a.Auth("POST /api/core/v1/automation/my-review-session-grants", a.approveReviewSession)
	a.Mux.HandleFunc("POST /api/core/v1/automation/review-session-grants/redeem", a.redeemReviewSession)
	a.Mux.HandleFunc("POST /api/core/v1/service-review-closures/{task_id}", a.postReviewClosure)
}

func (a *App) approveReviewSession(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	if p.Kind != "employee" {
		return nil, fail("PERMISSION_DENIED", 403)
	}
	r.Body = http.MaxBytesReader(nil, r.Body, 4096)
	var b struct {
		BrandID       string `json:"brand_id"`
		ApplicationID string `json:"application_id"`
		TaskID        string `json:"task_id"`
		Challenge     string `json:"code_challenge"`
	}
	if err := decode(r, &b); err != nil {
		return nil, err
	}
	if !validID(b.BrandID) || !validID(b.TaskID) || !validReviewSessionProof(b.Challenge) {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	if !additionalReviewApplication(b.ApplicationID) || !a.reviewScopeEnabled(b.BrandID, b.ApplicationID) {
		return nil, fail("PERMISSION_DENIED", 403)
	}
	if err := a.requirePortableReviewTrust(b.BrandID, b.ApplicationID); err != nil {
		return nil, err
	}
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
	if gate := a.hcoGateFor(b.BrandID, b.ApplicationID); gate != nil {
		if err := gate.allow(tx); err != nil {
			return nil, err
		}
	}
	g := reviewSessionGrant{
		Challenge: b.Challenge, LoginHash: login.SessionHash, EmployeeID: p.EmployeeID,
		BrandID: b.BrandID, ApplicationID: b.ApplicationID, TaskID: b.TaskID, ResourceID: newID(),
		RedeemBy: now().Add(reviewSessionApprovalTTL),
	}
	ex, err := a.reviewSessionExecution(tx, g)
	if err != nil {
		return nil, err
	}
	if err := a.denyLegacyBapePickup(tx, b.BrandID, b.ApplicationID, b.TaskID, p.EmployeeID); err != nil {
		return nil, err
	}
	if ex.State != "QUEUED" || ex.ResourceID != "" {
		return nil, fail("REVIEW_TASK_NOT_QUEUED", 409)
	}
	g.ExecutionID = ex.ID
	if err := lockReviewStart(tx, ex.ID, false); err != nil {
		return nil, err
	}
	collectionSource, err := a.reviewAcceptanceSource(tx, g)
	if err != nil {
		return nil, err
	}
	g.ExpiresAt = earliestReviewSessionTime(now().Add(reviewSessionExecutionTTL), login.ExpiresAt, ex.ExpiresAt)
	for _, item := range a.Config.ReviewAcceptanceTasks {
		if item.TaskID == g.TaskID {
			g.ExpiresAt = earliestReviewSessionTime(g.ExpiresAt, item.ExpiresAt)
		}
	}
	g.RedeemBy = earliestReviewSessionTime(g.RedeemBy, g.ExpiresAt)
	row := tx.Clauses(clause.OnConflict{DoNothing: true}).Create(&g)
	if row.Error != nil {
		return nil, row.Error
	}
	if err := checkReviewChallenge(tx, b.Challenge); err != nil {
		return nil, err
	}
	if row.RowsAffected != 1 {
		var existing reviewSessionGrant
		if err := tx.Take(&existing, "challenge = ?", b.Challenge).Error; err != nil {
			return nil, err
		}
		if existing.LoginHash != g.LoginHash || existing.EmployeeID != g.EmployeeID ||
			existing.ExecutionID != g.ExecutionID || !existing.RedeemBy.After(now()) {
			return nil, fail("REVIEW_SESSION_APPROVAL_CONFLICT", 409)
		}
		if err := a.confirmReviewSourceApproval(tx, existing, collectionSource); err != nil {
			return nil, err
		}
		return reviewApprovalResult(existing), nil
	}
	if a.reviewSourceReceiptRequired(g) {
		if err := rememberReviewSourceRecord(tx, g, collectionSource, reviewSourceApprovalScope); err != nil {
			return nil, err
		}
		if err := rememberReviewSourceRecord(tx, g, collectionSource, reviewGrantApprovalScope); err != nil {
			return nil, err
		}
	}
	if err := audit(tx, p, "automation.review_session.approve", g.BrandID, g.TaskID, "success", nil); err != nil {
		return nil, err
	}
	return reviewApprovalResult(g), nil
}

func reviewApprovalResult(g reviewSessionGrant) Result {
	return Result{Status: http.StatusOK, Headers: map[string]string{"Cache-Control": "no-store"},
		Body: map[string]any{"expires_at": g.RedeemBy}}
}

func earliestReviewSessionTime(first time.Time, others ...time.Time) time.Time {
	for _, value := range others {
		if value.Before(first) {
			first = value
		}
	}
	return first
}

func (a *App) reviewSessionExecution(tx *gorm.DB, grant reviewSessionGrant) (Execution, error) {
	var ex Execution
	if !additionalReviewApplication(grant.ApplicationID) || !a.reviewScopeEnabled(grant.BrandID, grant.ApplicationID) {
		return ex, fail("PERMISSION_DENIED", 403)
	}
	actor := Principal{Kind: "employee", Subject: grant.EmployeeID, EmployeeID: grant.EmployeeID}
	if err := authorize(tx, actor, grant.BrandID, "P4", grant.ApplicationID, "execute"); err != nil {
		return ex, err
	}
	scope := SharedTaskScope{ModuleID: "P4", BrandID: grant.BrandID, ApplicationID: grant.ApplicationID, TaskID: grant.TaskID}
	var binding serviceTaskBinding
	if err := authorizationLookup(tx.Take(&binding, "id = ?", bindingID(a.Config.SharedWorkload.ServiceID, scope.TaskID)).Error, "RESOURCE_NOT_FOUND", 404); err != nil {
		return ex, err
	}
	if binding.SharedTaskScope != scope || binding.EmployeeID != grant.EmployeeID || binding.Revoked ||
		binding.ExpiresAt == nil || !binding.ExpiresAt.After(now()) ||
		(grant.ExecutionID != "" && grant.ExecutionID != binding.ExecutionID) {
		return ex, fail("RESOURCE_NOT_FOUND", 404)
	}
	if err := authorizationLookup(tx.Take(&ex, "id = ?", binding.ExecutionID).Error, "RESOURCE_NOT_FOUND", 404); err != nil {
		return ex, err
	}
	if !binding.matchesExecution(ex) || ex.Kind != "EMPLOYEE_AGENT" || !ex.ExpiresAt.After(now()) {
		return ex, fail("RESOURCE_NOT_FOUND", 404)
	}
	if basePlatformDelivery && !a.admittedReviewExecution(tx, ex) {
		return ex, fail("RESOURCE_NOT_FOUND", 404)
	}
	return ex, a.checkHCOReviewShop(tx, ex)
}

func checkReviewSessionLogin(tx *gorm.DB, g reviewSessionGrant) error {
	if !g.ExpiresAt.After(now()) {
		return fail("UNAUTHENTICATED", 401)
	}
	if bapeScope(g.BrandID, g.ApplicationID) && strings.HasPrefix(g.ResourceID, reviewStartPrefix) {
		in, err := reviewAssignment(tx, g)
		if err != nil {
			return err
		}
		if in.ScheduledReviews {
			return checkScheduledStart(tx, g, in)
		}
	}
	var session LoginSession
	err := tx.Take(&session, "session_hash = ? AND employee_id = ?", g.LoginHash, g.EmployeeID).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return fail("UNAUTHENTICATED", 401)
	}
	if err != nil {
		return err
	}
	if !session.Active || session.Revoked || !session.ExpiresAt.After(now()) {
		return fail("UNAUTHENTICATED", 401)
	}
	return checkPrincipalEmployee(tx, Principal{Kind: "employee", EmployeeID: g.EmployeeID})
}

func (a *App) redeemReviewSession(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	r.Body = http.MaxBytesReader(w, r.Body, 4096)
	var b reviewSessionRedemption
	if err := decode(r, &b); err != nil {
		a.error(w, err)
		return
	}
	if !validReviewSessionProof(b.Verifier) {
		a.error(w, fail("VALIDATION_ERROR", 422))
		return
	}
	if b.ArchiveOnly {
		a.redeemBapeArchive(w, r, b)
		return
	}
	var g reviewSessionGrant
	var collectionSource map[string]any
	challenge := reviewProofDigest(b.Verifier)
	bearer := reviewSessionBearerPrefix + reviewProofDigest("ops-core/p4-review/session\x00"+b.Verifier)
	fingerprint := textHash(bearer)
	err := coreTransaction(a.DB.WithContext(r.Context()), func(tx *gorm.DB) error {
		err := lock(tx).Take(&g, "challenge = ?", challenge).Error
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return fail("REVIEW_SESSION_NOT_APPROVED", 404)
		}
		if err != nil {
			return err
		}
		if err := a.requirePortableReviewTrust(g.BrandID, g.ApplicationID); err != nil {
			return err
		}
		if !g.RedeemBy.After(now()) {
			return fail("REVIEW_SESSION_APPROVAL_EXPIRED", 410)
		}
		if err := checkReviewSessionLogin(tx, g); err != nil {
			return err
		}
		device, err := a.reviewStartDevice(tx, g)
		if err != nil {
			return err
		}
		if device.ID != "" && g.CredentialHash == nil {
			chrome, err := chromeDevice(tx, device)
			if err != nil {
				return err
			}
			if chrome {
				if err := checkChromePresence(tx, device.ResourceID, chromeCapability(g.BrandID, g.ApplicationID)); err != nil {
					return err
				}
			} else {
				q := tx.Where("key_hash = ? AND owner = ? AND response = ?", presenceKey(device.ResourceID), device.ResourceID, "true")
				if g.ApplicationID == bapeToolkitApp {
					q = q.Where("request_hash = ?", bapePresenceHash())
				} else if g.ApplicationID != anfHcoToolkitApp {
					q = q.Where("request_hash IN ?", []string{pilotPresenceHash(), bapePresenceHash()})
				}
				if err := authorizationLookup(q.Take(&IdempotencyRecord{}).Error, "REVIEW_DEVICE_OFFLINE", 409); err != nil {
					return err
				}
			}
		}
		ex, err := a.reviewSessionExecution(tx, g)
		if err != nil {
			return err
		}
		collectionSource, err = a.reviewAcceptanceSource(tx, g)
		if err != nil {
			return err
		}
		version, capabilities, err := b.registration(g.BrandID, g.ApplicationID, mapString(ex.Envelope, "task_type"))
		if err != nil {
			return err
		}
		if g.CredentialHash != nil {
			if *g.CredentialHash != fingerprint {
				return fail("UNAUTHENTICATED", 401)
			}
			// A lost redeem response can be retried by the same holder for the same resource.
			var existing Resource
			if err := tx.Select("runtime_version", "capabilities").Take(&existing, "id = ?", g.ResourceID).Error; err != nil {
				return err
			}
			if existing.RuntimeVersion != version || !slices.Equal(existing.Capabilities, capabilities) {
				return fail("REVIEW_SESSION_RUNTIME_CONFLICT", 409)
			}
			collectionSource, err = a.frozenReviewSource(tx, g)
			if err != nil {
				return err
			}
			return requireReviewSourceProtocol(collectionSource, b.CollectionSourceProtocol)
		}
		if ex.State != "QUEUED" || ex.ResourceID != "" {
			return fail("REVIEW_TASK_NOT_QUEUED", 409)
		}
		if err := a.confirmReviewSourceApproval(tx, g, collectionSource); err != nil {
			return err
		}
		if err := requireReviewSourceProtocol(collectionSource, b.CollectionSourceProtocol); err != nil {
			return err
		}
		res := Resource{ID: g.ResourceID, OwnerSubject: g.EmployeeID, EmployeeID: g.EmployeeID,
			Kind: "EMPLOYEE_AGENT", Generation: 1, RuntimeVersion: version,
			Capabilities: capabilities,
			State:        "REGISTERED", Revision: 1}
		if device.ID != "" {
			var existing Resource
			row := lock(tx).Where("id = ?", res.ID).Limit(1).Find(&existing)
			if row.Error != nil {
				return row.Error
			}
			if row.RowsAffected == 1 {
				if _, err := a.frozenReviewSource(tx, g); err != nil {
					return err
				}
				if err := resumeReviewResource(tx, existing, res, g); err != nil {
					return err
				}
			} else if err := tx.Create(&res).Error; err != nil {
				return err
			}
		} else if err := tx.Create(&res).Error; err != nil {
			return err
		}
		if err := tx.Model(&g).Update("credential_hash", fingerprint).Error; err != nil {
			return err
		}
		if a.reviewSourceReceiptRequired(g) {
			if err := rememberReviewSourceReceipt(tx, g, collectionSource); err != nil {
				return err
			}
		}
		p := Principal{Kind: "resource", Subject: g.ResourceID, EmployeeID: g.EmployeeID}
		return audit(tx, p, "automation.review_session.redeem", g.BrandID, g.TaskID, "success", nil)
	})
	if err != nil {
		a.error(w, err)
		return
	}
	response := map[string]any{"device_bearer": bearer, "resource_id": g.ResourceID,
		"resource_generation": 1, "expires_at": g.ExpiresAt, "brand_id": g.BrandID,
		"application_id": g.ApplicationID, "task_id": g.TaskID}
	if collectionSource != nil {
		response["collection_source"] = collectionSource
	}
	a.respond(w, response)
}

func (a *App) reviewSessionPrincipal(tx *gorm.DB, r *http.Request, pattern, bearer string) (Principal, error) {
	failAuth := fail("UNAUTHENTICATED", 401)
	if !a.Config.PortableReviewSessions || !validReviewSessionProof(strings.TrimPrefix(bearer, reviewSessionBearerPrefix)) {
		return Principal{}, failAuth
	}
	switch pattern {
	case "GET /api/core/v1/automation/resources/{resource_id}",
		"POST /api/core/v1/automation/resources/{resource_id}/heartbeats",
		"POST /api/core/v1/automation/resources/{resource_id}/claims",
		"POST /api/core/v1/automation/executions/{execution_id}/lease-renewals",
		"POST /api/core/v1/automation/executions/{execution_id}/events",
		"POST /api/core/v1/automation/executions/{execution_id}/lease-checks",
		"POST /api/core/v1/automation/executions/{execution_id}/closure-evidence":
	default:
		return Principal{}, failAuth
	}
	var grant reviewSessionGrant
	err := lock(tx).Take(&grant, "credential_hash = ?", textHash(bearer)).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		if pattern == "POST /api/core/v1/automation/executions/{execution_id}/lease-checks" ||
			pattern == "POST /api/core/v1/automation/executions/{execution_id}/events" {
			return a.bapeArchivePrincipal(tx, r.PathValue("execution_id"), bearer)
		}
		return Principal{}, failAuth
	}
	if err != nil {
		return Principal{}, err
	}
	if (r.PathValue("resource_id") != "" && r.PathValue("resource_id") != grant.ResourceID) ||
		(r.PathValue("execution_id") != "" && r.PathValue("execution_id") != grant.ExecutionID) {
		return Principal{}, fail("RESOURCE_NOT_FOUND", 404)
	}
	if err := a.requirePortableReviewTrust(grant.BrandID, grant.ApplicationID); err != nil {
		return Principal{}, err
	}
	if err := checkReviewSessionLogin(tx, grant); err != nil {
		return Principal{}, err
	}
	device, err := a.reviewStartDevice(tx, grant)
	if err != nil {
		return Principal{}, err
	}
	ex, err := a.reviewSessionExecution(tx, grant)
	if err != nil {
		return Principal{}, err
	}
	scopes := map[string]bool{}
	capability := chromeCapability(grant.BrandID, grant.ApplicationID)
	if device.ID != "" && capability != "" {
		chrome, err := chromeDevice(tx, device)
		if err != nil {
			return Principal{}, err
		}
		if chrome {
			scopes[capability] = true
		}
	}
	if scopes[capability] && ex.ResourceID == "" && ex.State == "QUEUED" &&
		(pattern == "POST /api/core/v1/automation/resources/{resource_id}/claims" || pattern == "POST /api/core/v1/automation/resources/{resource_id}/heartbeats") {
		if _, err := a.activeReviewDevice(tx, device, true); err != nil {
			return Principal{}, err
		}
		if err := checkChromePresence(tx, device.ResourceID, capability); err != nil {
			return Principal{}, err
		}
		scopes["review.resume"] = true
	}
	if _, err := a.reviewAcceptanceSource(tx, grant); err != nil {
		return Principal{}, err
	}
	// Current configuration and authorization checks above remain mandatory.
	// Issued source proof additionally prevents a credential changing source.
	if _, err := a.frozenReviewSource(tx, grant); err != nil {
		return Principal{}, err
	}
	return Principal{Kind: "resource", Subject: grant.ResourceID, EmployeeID: grant.EmployeeID,
		ResourceID: grant.ResourceID, ResourceGeneration: 1, ReviewExecutionID: grant.ExecutionID, Scopes: scopes}, nil
}
