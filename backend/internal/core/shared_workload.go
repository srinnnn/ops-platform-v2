package core

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"strings"
	"time"

	"gorm.io/gorm"
)

const sharedCredentialTTL = 5 * time.Minute
const sharedCredentialAudience = "ops-core/shared-task/v1"

type SharedWorkloadConfig struct {
	ServiceID            string                    `json:"service_id"`
	VerifierRef          string                    `json:"verifier_ref,omitempty"`
	SigningKeyRef        string                    `json:"signing_key_ref"`
	WorkspaceVerifierRef string                    `json:"workspace_verifier_ref,omitempty"`
	ReviewPilots         []ReviewPilotScope        `json:"review_pilots,omitempty"`
	ReviewRegistrations  []ReviewPilotRegistration `json:"review_registrations,omitempty"`
	WorkspaceScopes      []TaskWorkspaceScope      `json:"workspace_scopes,omitempty"`
	CouponCollection     *ReviewPilotScope         `json:"coupon_collection,omitempty"`
}

// ReviewPilotRegistration restricts an existing P4 grant. It cannot enroll
// a workspace, select a credential or authorize an employee.
type ReviewPilotRegistration struct {
	ReviewPilotScope
	ShopID     string   `json:"shop_id"`
	Tool       string   `json:"tool"`
	Operations []string `json:"operations"`
}

func (r *ReviewPilotRegistration) matches(shop, tool, operation string) bool {
	return r != nil && r.ShopID == shop && r.Tool == tool && slices.Contains(r.Operations, operation)
}

// A caller may reuse one deployment profile to construct several replicas.
// Revoking a scope on one instance must not mutate another instance's grants.
func (c Config) withReviewSnapshot() Config {
	if c.SharedWorkload == nil || len(c.SharedWorkload.ReviewRegistrations) == 0 {
		return c
	}
	w := *c.SharedWorkload
	w.ReviewPilots = slices.Clone(w.ReviewPilots)
	w.WorkspaceScopes = slices.Clone(w.WorkspaceScopes)
	w.ReviewRegistrations = slices.Clone(w.ReviewRegistrations)
	for i := range w.ReviewRegistrations {
		w.ReviewRegistrations[i].Operations = slices.Clone(w.ReviewRegistrations[i].Operations)
	}
	c.PortableReviewClosureScopes = slices.Clone(c.PortableReviewClosureScopes)
	c.SharedWorkload = &w
	return c
}

type reviewPilotGrant struct {
	ReviewPilotRegistration
	workspace                           TaskWorkspaceScope
	service, verifierRef, signingKeyRef string
}

func (c *SharedWorkloadConfig) reviewWorkspace(pair ReviewPilotScope) (TaskWorkspaceScope, bool) {
	key := taskWorkspaceScopeKey{"P4", pair.ApplicationID, pair.BrandID}
	var match TaskWorkspaceScope
	for _, scope := range c.WorkspaceScopes {
		if scope.scopeKey() != key {
			continue
		}
		if match.VerifierRef != "" || scope.Report != "" || scope.VerifierRef == "" {
			return TaskWorkspaceScope{}, false
		}
		match = scope
	}
	return match, match.VerifierRef != ""
}

func (c *SharedWorkloadConfig) retainsRegistration(entry *reviewPilotGrant) bool {
	workspace, valid := c.reviewWorkspace(entry.ReviewPilotScope)
	if !valid || workspace != entry.workspace || c.ServiceID != entry.service ||
		c.VerifierRef != entry.verifierRef || c.SigningKeyRef != entry.signingKeyRef {
		return false
	}
	found := false
	for _, current := range c.ReviewRegistrations {
		if current.ReviewPilotScope != entry.ReviewPilotScope {
			continue
		}
		if found || current.ShopID != entry.ShopID || current.Tool != entry.Tool || !slices.Equal(current.Operations, entry.Operations) {
			return false
		}
		found = true
	}
	return found
}

// Protocol classification must not depend on whether a grant is still active.
func registeredPilotPair(brand, app string) bool {
	if brand == "" || app == "" {
		return false
	}
	return exportScope(brand, app) || couponScope(brand, app) ||
		brand == reviewProfiles["document"].BrandID && app == reviewProfiles["document"].ApplicationID ||
		brand == reviewProfiles["workbook"].BrandID && app == reviewProfiles["workbook"].ApplicationID
}

func (c *SharedWorkloadConfig) validateReviewRegistrations(closures map[ReviewPilotScope]bool) error {
	invalid := errors.New("INVALID_REVIEW_REGISTRATION")
	seen := make(map[ReviewPilotScope]bool)
	for _, entry := range c.ReviewRegistrations {
		pair := entry.ReviewPilotScope
		if !registeredPilotPair(pair.BrandID, pair.ApplicationID) || !closures[pair] || seen[pair] ||
			!validID(entry.ShopID) || !validID(entry.Tool) || len(entry.Operations) == 0 {
			return invalid
		}
		seen[pair] = true
		if _, ok := c.reviewWorkspace(pair); !ok {
			return invalid
		}
		operations := make(map[string]bool)
		for _, operation := range entry.Operations {
			if !validID(operation) || operations[operation] {
				return invalid
			}
			operations[operation] = true
		}
	}
	return nil
}

func (c Config) validateSharedWorkload() error {
	workload := c.SharedWorkload
	if len(c.PortableReviewClosureScopes) != 0 && !c.PortableReviewSessions {
		return errors.New("INVALID_REVIEW_SESSION_CONFIGURATION")
	}
	if c.PortableReviewSessions && (workload == nil || workload.VerifierRef == "" || len(workload.ReviewPilots) == 0) {
		return errors.New("INVALID_REVIEW_SESSION_CONFIGURATION")
	}
	if workload == nil {
		return nil
	}
	if workload.VerifierRef != "" && (!beeSecretReference.MatchString(workload.VerifierRef) || workload.VerifierRef == workload.SigningKeyRef || (c.Mode == "production" && (c.SecretProvider == nil || c.SecretProvider.Type != "bee-env"))) {
		return errors.New("INVALID_SHARED_WORKLOAD_CONFIGURATION")
	}
	if workspace := workload.WorkspaceVerifierRef; workspace != "" &&
		(workload.VerifierRef == "" || !beeSecretReference.MatchString(workspace) || workspace == workload.VerifierRef || workspace == workload.SigningKeyRef) {
		return errors.New("INVALID_SHARED_WORKLOAD_CONFIGURATION")
	}
	seenPilots := map[ReviewPilotScope]bool{}
	for _, pilot := range workload.ReviewPilots {
		if workload.VerifierRef == "" || !validID(pilot.BrandID) || !additionalReviewApplication(pilot.ApplicationID) || seenPilots[pilot] {
			return errors.New("INVALID_SHARED_REVIEW_PILOT")
		}
		seenPilots[pilot] = true
	}
	closureScopes := map[ReviewPilotScope]bool{}
	for _, scope := range c.PortableReviewClosureScopes {
		if !seenPilots[scope] || closureScopes[scope] {
			return errors.New("INVALID_REVIEW_CLOSURE_SCOPE")
		}
		closureScopes[scope] = true
	}
	for pilot := range seenPilots {
		if pilot.ApplicationID != reviewProfiles["document"].ApplicationID {
			continue
		}
		if pilot.BrandID != reviewProfiles["document"].BrandID || !closureScopes[pilot] {
			return errors.New("INVALID_SHARED_REVIEW_PILOT")
		}
		if !slices.ContainsFunc(workload.WorkspaceScopes, func(scope TaskWorkspaceScope) bool {
			return scope.scopeKey() == (taskWorkspaceScopeKey{"P4", pilot.ApplicationID, pilot.BrandID})
		}) {
			return errors.New("INVALID_SHARED_REVIEW_PILOT")
		}
	}
	if err := workload.validateWorkspaceScopes(seenPilots); err != nil {
		return err
	}
	if err := workload.validateReviewRegistrations(closureScopes); err != nil {
		return err
	}
	ref := workload.SigningKeyRef
	if !validID(workload.ServiceID) || !beeSecretReference.MatchString(ref) ||
		strings.HasPrefix(ref, "oauth-") || strings.HasPrefix(ref, "session-") ||
		ref == c.DatabaseSecretRef || ref == c.ClientSecretRef ||
		(c.HA != nil && (ref == c.HA.SigningSecretRef || ref == c.HA.EncryptionSecretRef)) {
		return errors.New("INVALID_SHARED_WORKLOAD_CONFIGURATION")
	}
	for _, keyRef := range c.UACDomainAccountKeyRefs {
		if ref == keyRef {
			return errors.New("INVALID_SHARED_WORKLOAD_CONFIGURATION")
		}
	}
	if c.AuditDashboard != nil {
		for _, keyRef := range c.AuditDashboard.CursorKeyRefs {
			if ref == keyRef {
				return errors.New("INVALID_SHARED_WORKLOAD_CONFIGURATION")
			}
		}
	}
	return nil
}

func loadWorkspaceVerifier(c *SharedWorkloadConfig, vault SecretStore, archiveFingerprint string) (string, error) {
	if c.WorkspaceVerifierRef == "" {
		return "", nil
	}
	value, err := vault.Get(c.WorkspaceVerifierRef)
	if err != nil || !validSHA256(value) || subtle.ConstantTimeCompare([]byte(value), []byte(archiveFingerprint)) == 1 {
		return "", errors.New("TASK_WORKSPACE_VERIFIER_UNAVAILABLE")
	}
	return value, nil
}

type SharedTaskScope struct {
	ModuleID      string `json:"module_id"`
	BrandID       string `json:"brand_id"`
	ApplicationID string `json:"application_id"`
	TaskID        string `json:"task_id"`
	Report        string `json:"report,omitempty"`
}

func (s SharedTaskScope) valid() bool {
	if !validID(s.BrandID) || !validID(s.ApplicationID) || retiredReportApplication(s.ApplicationID) || !validID(s.TaskID) {
		return false
	}
	switch s.ModuleID {
	case "P1":
		return s.Report != "" && len(s.Report) <= 200 && strings.TrimSpace(s.Report) == s.Report
	case "P4":
		return s.Report == ""
	default:
		return false
	}
}

func (s SharedTaskScope) action() string {
	if s.ModuleID == "P1" {
		return "dictionary.read"
	}
	return "file.upload"
}

// SharedTaskTrust represents the approved workload enrollment and authoritative
// task bindings. A caller's request body cannot supply the employee ID.
// The returned binding revision must change when a grant is revoked or replaced.
type SharedTaskTrust interface {
	AuthenticateWorkload(context.Context, string, string) error
	ResolveTask(context.Context, string, SharedTaskScope) (employeeID, bindingRevision string, err error)
	Synthetic() bool
}

type sharedCredential struct {
	Audience        string          `json:"aud"`
	ServiceID       string          `json:"service_id"`
	Scope           SharedTaskScope `json:"scope"`
	EmployeeID      string          `json:"employee_id"`
	BindingRevision string          `json:"binding_revision"`
	ExpiresAt       int64           `json:"exp"`
}

func (a *App) sharedTrust() (*SharedWorkloadConfig, SharedTaskTrust, error) {
	c, trust := a.Config.SharedWorkload, a.SharedTaskTrust
	if c == nil || trust == nil || (a.Config.Mode == "production" && trust.Synthetic()) {
		return nil, nil, fail("SHARED_WORKLOAD_UNAVAILABLE", 503)
	}
	return c, trust, nil
}

func (a *App) sharedSigningKey(c *SharedWorkloadConfig) ([]byte, error) {
	return sharedSigningKey(a.Vault, c.SigningKeyRef)
}

func sharedSigningKey(v SecretStore, ref string) ([]byte, error) {
	raw, err := v.Get(ref)
	key, decodeErr := base64.StdEncoding.Strict().DecodeString(raw)
	if err != nil || decodeErr != nil || len(key) != 32 || base64.StdEncoding.EncodeToString(key) != raw {
		return nil, fail("SHARED_WORKLOAD_UNAVAILABLE", 503)
	}
	return key, nil
}

func sharedBearer(r *http.Request, maxLength int) (string, error) {
	values := r.Header.Values("Authorization")
	if len(values) != 1 {
		return "", fail("UNAUTHENTICATED", 401)
	}
	scheme, token, ok := strings.Cut(values[0], " ")
	if !ok || !strings.EqualFold(scheme, "Bearer") || token == "" || len(token) > maxLength || strings.ContainsAny(token, " \t\r\n,") {
		return "", fail("UNAUTHENTICATED", 401)
	}
	return token, nil
}

func signSharedCredential(key []byte, payload string) string {
	mac := hmac.New(sha256.New, key)
	mac.Write([]byte(sharedCredentialAudience + "." + payload))
	return base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}

func (a *App) registerSharedWorkload() {
	if a.Config.SharedWorkload != nil {
		a.Mux.HandleFunc("POST /api/core/v1/service-credentials", a.issueSharedCredential)
		if a.Config.SharedWorkload.VerifierRef != "" {
			a.Mux.HandleFunc("POST /api/core/v1/service-task-intents", a.taskIntent)
			if a.ReviewSchedulesAvailable() {
				a.Auth("POST /api/core/v1/automation/my-review-schedules", a.createReviewSchedule)
				a.Auth("GET /api/core/v1/automation/my-review-schedules", a.listReviewSchedules)
				a.Auth("POST /api/core/v1/automation/my-review-schedules/{schedule_id}/cancellations", a.cancelReviewSchedule)
			}
			a.Auth("GET /api/core/v1/automation/my-review-resources", a.myReviewResources)
			a.Auth("POST /api/core/v1/automation/my-review-executions", a.submitMyReview)
			a.Auth("GET /api/core/v1/automation/my-review-executions/{task_id}", a.myReviewReceipt)
			a.Auth("POST /api/core/v1/automation/executions/{execution_id}/lease-checks", a.checkReviewLease)
			a.Auth("PUT /api/core/v1/service-task-bindings/{task_id}", a.bindTask)
			a.Auth("POST /api/core/v1/service-task-bindings/{binding_id}/revocations", a.revokeTask)
		}
	}
}

func (a *App) issueSharedCredential(w http.ResponseWriter, r *http.Request) {
	c, trust, err := a.sharedTrust()
	if err != nil {
		a.error(w, err)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), uploadDBTimeout)
	defer cancel()
	bearer, err := sharedBearer(r, 8192)
	if err != nil {
		a.error(w, err)
		return
	}
	if err := trust.AuthenticateWorkload(ctx, c.ServiceID, bearer); err != nil {
		a.error(w, sharedTrustError(err))
		return
	}
	var scope SharedTaskScope
	r.Body = http.MaxBytesReader(w, r.Body, 4096)
	if err := decode(r, &scope); err != nil || !scope.valid() {
		a.error(w, fail("VALIDATION_ERROR", 422))
		return
	}
	employee, revision, err := trust.ResolveTask(ctx, c.ServiceID, scope)
	if err != nil {
		a.error(w, sharedTrustError(err))
		return
	}
	claim := sharedCredential{
		Audience: sharedCredentialAudience, ServiceID: c.ServiceID, Scope: scope,
		EmployeeID: employee, BindingRevision: revision, ExpiresAt: now().Add(sharedCredentialTTL).Unix(),
	}
	if !validID(employee) || !validID(revision) {
		a.error(w, fail("PERMISSION_DENIED", 403))
		return
	}
	if err := a.authorizeSharedTask(a.DB.WithContext(ctx), claim); err != nil {
		a.error(w, err)
		return
	}
	key, err := a.sharedSigningKey(c)
	if err != nil {
		a.error(w, err)
		return
	}
	raw, err := json.Marshal(claim)
	if err != nil {
		a.error(w, err)
		return
	}
	if c.VerifierRef != "" {
		if err := audit(a.DB.WithContext(ctx), Principal{Kind: "service", Subject: c.ServiceID, EmployeeID: employee}, "service-task.issue", scope.BrandID, scope.ApplicationID, "success", map[string]any{"binding_id": bindingID(c.ServiceID, scope.TaskID)}); err != nil {
			a.error(w, err)
			return
		}
	}
	payload := base64.RawURLEncoding.EncodeToString(raw)
	token := payload + "." + signSharedCredential(key, payload)
	a.respond(w, map[string]any{"access_token": token, "token_type": "Bearer", "expires_at": time.Unix(claim.ExpiresAt, 0).UTC()})
}

func sharedTrustError(err error) error {
	var api *APIError
	if errors.As(err, &api) {
		switch api.Status {
		case http.StatusUnauthorized:
			return fail("UNAUTHENTICATED", 401)
		case http.StatusForbidden, http.StatusNotFound:
			return fail("PERMISSION_DENIED", 403)
		}
	}
	return fail("SHARED_WORKLOAD_UNAVAILABLE", 503)
}

func (a *App) readSharedCredential(r *http.Request) (sharedCredential, error) {
	var claim sharedCredential
	c, _, err := a.sharedTrust()
	if err != nil {
		return claim, err
	}
	token, err := sharedBearer(r, 4096)
	if err != nil {
		return claim, err
	}
	payload, signature, ok := strings.Cut(token, ".")
	if !ok {
		return claim, fail("UNAUTHENTICATED", 401)
	}
	key, err := a.sharedSigningKey(c)
	if err != nil {
		return claim, err
	}
	if !hmac.Equal([]byte(signature), []byte(signSharedCredential(key, payload))) {
		return claim, fail("UNAUTHENTICATED", 401)
	}
	raw, err := base64.RawURLEncoding.DecodeString(payload)
	if err != nil || json.Unmarshal(raw, &claim) != nil ||
		claim.Audience != sharedCredentialAudience || claim.ServiceID != c.ServiceID ||
		!claim.Scope.valid() || !validID(claim.EmployeeID) || !validID(claim.BindingRevision) ||
		claim.ExpiresAt <= now().Unix() {
		return claim, fail("UNAUTHENTICATED", 401)
	}
	return claim, nil
}

func (a *App) authorizeSharedTask(db *gorm.DB, claim sharedCredential) error {
	// Document supports an existing workspace-only PDF archive, independently
	// of device enrollment. It still requires the exact workspace and binding.
	if claim.Scope.ModuleID == "P4" && claim.Scope.ApplicationID == reviewProfiles["document"].ApplicationID {
		if _, ok := a.taskWorkspaceGrants[taskWorkspaceScopeKey{"P4", reviewProfiles["document"].ApplicationID, claim.Scope.BrandID}]; !ok {
			return fail("PERMISSION_DENIED", 403)
		}
	} else if claim.Scope.ModuleID == "P4" && additionalReviewApplication(claim.Scope.ApplicationID) && !a.reviewScopeEnabled(claim.Scope.BrandID, claim.Scope.ApplicationID) {
		return fail("PERMISSION_DENIED", 403)
	}

	if claim.ExpiresAt <= now().Unix() {
		return fail("UNAUTHENTICATED", 401)
	}
	c, trust, err := a.sharedTrust()
	if err != nil {
		return err
	}
	var employee, revision string
	if persisted, ok := trust.(*persistedTaskTrust); ok {
		employee, revision, err = persisted.resolve(db, c.ServiceID, claim.Scope, true)
	} else {
		employee, revision, err = trust.ResolveTask(db.Statement.Context, c.ServiceID, claim.Scope)
	}
	if err != nil {
		return sharedTrustError(err)
	}
	if claim.ServiceID != c.ServiceID || employee != claim.EmployeeID || revision != claim.BindingRevision {
		return fail("PERMISSION_DENIED", 403)
	}
	if err := a.checkRegisteredTask(db, claim.Scope, employee); err != nil {
		return err
	}
	return authorize(db, Principal{Kind: "employee", EmployeeID: employee},
		claim.Scope.BrandID, claim.Scope.ModuleID, claim.Scope.ApplicationID, claim.Scope.action())
}

func (a *App) registerDictionaryReads() {
	const route = "GET /api/core/v1/brands/{brand_id}/field-dictionary"
	if a.Config.SharedWorkload == nil {
		a.Auth("GET /api/core/v1/brands/{brand_id}/field-dictionary", a.readFieldDictionary)
		return
	}
	a.Mux.HandleFunc(route, func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := context.WithTimeout(r.Context(), uploadDBTimeout)
		defer cancel()
		r = r.WithContext(ctx)
		db := a.DB.WithContext(ctx)
		var principal Principal
		var serviceClaim *sharedCredential
		var err error
		if len(r.Header.Values("Authorization")) == 0 {
			principal, err = a.Identity.Authenticate(a, r)
		} else {
			var claim sharedCredential
			claim, err = a.readSharedCredential(r)
			if err == nil {
				q := r.URL.Query()
				if claim.Scope.ModuleID != "P1" || claim.Scope.BrandID != r.PathValue("brand_id") ||
					claim.Scope.ApplicationID != q.Get("application_id") || claim.Scope.Report != q.Get("report") {
					err = fail("PERMISSION_DENIED", 403)
				} else {
					serviceClaim = &claim
				}
			}
		}
		if err != nil {
			a.error(w, err)
			return
		}
		var out any
		err = coreTransaction(db, func(tx *gorm.DB) error {
			var readErr error
			if serviceClaim != nil {
				if err := a.authorizeSharedTask(tx, *serviceClaim); err != nil {
					return err
				}
				scope := serviceClaim.Scope
				query, err := managementQuery(r, "application_id", "report", "catalog_version")
				if err != nil || query.Application != scope.ApplicationID {
					return fail("VALIDATION_ERROR", 422)
				}
				out, readErr = a.fieldDictionaryResult(tx, scope.BrandID, scope.Report, r.URL.Query().Get("catalog_version"), true)
				return readErr
			}
			if err := checkPrincipalEmployee(tx, principal); err != nil {
				return err
			}
			out, readErr = a.readFieldDictionary(tx, r, principal)
			return readErr
		})
		if err != nil {
			a.error(w, err)
			return
		}
		a.respond(w, out)
	})
}
