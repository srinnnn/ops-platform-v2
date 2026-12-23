package core

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"github.com/srinnnn/ops-core/internal/logging"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
	"io"
	"net/http"
	"regexp"
	"strings"
	"time"
)

type Principal struct {
	Subject, Kind, EmployeeID, SourceApplication, ResourceID string
	ResourceGeneration                                       int64
	ReviewExecutionID                                        string
	Scopes                                                   map[string]bool
}
type IdentityProvider interface {
	Authenticate(*App, *http.Request) (Principal, error)
	Synthetic() bool
}
type SecretStore interface {
	Get(string) (string, error)
	Put(string, string) error
	Delete(string) error
	Synthetic() bool
}
type VerifiedIdentityProvider interface {
	Resolve(string) (string, error)
	Synthetic() bool
}
type RuntimePolicy interface {
	Enroll(Principal, string, string, []string, string) bool
	Synthetic() bool
}
type ClosureVerifier interface {
	Verify(*Execution, map[string]any) bool
	Synthetic() bool
}
type RecoveryVerifier interface {
	Reconcile(*Execution, Principal, string) (string, error)
	Synthetic() bool
}
type WarehouseAdapter interface {
	Resolve(string) (DataBatch, error)
	Query(string, string, string) ([]map[string]any, error)
	Write(string, string, string, string, []map[string]any) error
	Readback(string) (string, error)
	Synthetic() bool
}
type DataBatch struct {
	BrandID, DatasetID, TaskID, SHA256 string
	Rows                               []map[string]any
}
type Config struct {
	ClearanceExecutionEnabled bool                      `json:"clearance_execution_enabled,omitempty"`
	EmployeeDeviceBindings    bool                      `json:"employee_device_bindings,omitempty"`
	PlatformValidation        *PlatformValidationConfig `json:"platform_validation,omitempty"`
	TaskNotifications         *TaskNotificationConfig   `json:"task_notifications,omitempty"`
	ReleasedReviewScopes      []ReviewPilotScope        `json:"released_review_scopes,omitempty"`
	ReviewAcceptanceTasks     []ReviewAcceptanceTask    `json:"review_acceptance_tasks,omitempty"`

	AntaImageBrandID              string                 `json:"anta_image_brand_id,omitempty"`
	BioreRuleOperators            map[string]string      `json:"biore_rule_operators,omitempty"`
	FieldDictionaryOperators      map[string]string      `json:"field_dictionary_operators,omitempty"`
	HumanEffortView               bool                   `json:"human_effort_view,omitempty"`
	RuntimeMetricsViews           bool                   `json:"runtime_metrics_views,omitempty"`
	RuntimeAlertsView             bool                   `json:"runtime_alerts_view,omitempty"`
	BusinessOutcomeTrendView      bool                   `json:"business_outcome_trend_view,omitempty"`
	TaskNotificationDirectoryView bool                   `json:"task_notification_directory_view,omitempty"`
	EmployeeTaskEvidenceView      bool                   `json:"employee_task_evidence_view,omitempty"`
	DomainObservationsView        bool                   `json:"domain_observations_view,omitempty"`
	BusinessExceptionsView        bool                   `json:"business_exceptions_view,omitempty"`
	EmployeeActivityView          bool                   `json:"employee_activity_view,omitempty"`
	BusinessOutcomesView          bool                   `json:"business_outcomes_view,omitempty"`
	TaskDashboard                 *TaskDashboardConfig   `json:"task_dashboard,omitempty"`
	SharedWorkload                *SharedWorkloadConfig  `json:"shared_workload,omitempty"`
	SharedNASRoot                 string                 `json:"shared_nas_root,omitempty"`
	FieldDictionary               *FieldDictionaryConfig `json:"field_dictionary,omitempty"`
	SecretProvider                *SecretProviderConfig  `json:"secret_provider,omitempty"`
	Logging                       *logging.Config        `json:"logging,omitempty"`
	HA                            *HAConfig              `json:"ha,omitempty"`
	Mode                          string                 `json:"mode"`
	DatabaseDriver                string                 `json:"database_driver"`
	DatabaseDSN                   string                 `json:"database_dsn"`
	DatabaseSecretRef             string                 `json:"database_secret_ref"`
	// Relative StorageRoot paths are resolved against the process working directory.
	// This is an isolated local adapter directory, not an approved NAS location.
	StorageRoot               string                `json:"storage_root"`
	PublicOrigin              string                `json:"public_origin"`
	BEEPublicOriginEnv        string                `json:"bee_public_origin_env,omitempty"`
	Issuer                    string                `json:"oidc_issuer"`
	ClientID                  string                `json:"oidc_client_id"`
	ClientSecretRef           string                `json:"oidc_secret_ref"`
	RedirectURI               string                `json:"oidc_redirect_uri"`
	PostLogoutURI             string                `json:"post_logout_redirect_uri"`
	SessionTTL                int                   `json:"session_ttl_seconds"`
	MaxFileBytes              int64                 `json:"max_file_bytes"`
	LeaseSeconds              int                   `json:"lease_seconds"`
	HeartbeatSeconds          int                   `json:"heartbeat_timeout_seconds"`
	EnableLocal               bool                  `json:"enable_local_adapters"`
	PortableReviewSessions    bool                  `json:"portable_review_sessions,omitempty"`
	OperationReceipts         bool                  `json:"operation_receipts,omitempty"`
	OperationReceiptUploads   bool                  `json:"operation_receipt_uploads,omitempty"`
	UACDomainAccountMapping   bool                  `json:"uac_domain_account_mapping,omitempty"`
	UACDomainAccountActiveKey string                `json:"uac_domain_account_active_key,omitempty"`
	UACDomainAccountKeyRefs   map[string]string     `json:"uac_domain_account_key_refs,omitempty"`
	UACDomainAccountOperators map[string]string     `json:"uac_domain_account_operators,omitempty"`
	AuditDashboard            *AuditDashboardConfig `json:"audit_dashboard,omitempty"`
	BrandMasterOperators      map[string]string     `json:"brand_master_operators,omitempty"`

	PortableReviewClosureScopes []ReviewPilotScope `json:"portable_review_closure_scopes,omitempty"`

	HistoricalReviewAccess *HistoricalReviewAccessConfig `json:"historical_review_access,omitempty"`
}
type App struct {
	runtimeObservation *runtimeObservation
	rapidoRecovery     *rapidoRecoveryGate
	hcoAdmission       *hcoAdmission
	antaImages         *antaImageStore
	// The BAPE employee collector is pinned to the release image.
	bapeCollectorDir       string
	anfToolkits            *anfToolkitRelease
	anfOnlyActivity        bool
	legacyBAPEToolkit      bool
	SharedTaskTrust        SharedTaskTrust
	fieldDictionary        *fieldDictionary
	taskWorkspaceGrants    map[taskWorkspaceScopeKey]taskWorkspaceGrant
	Config                 Config
	DB                     *gorm.DB
	Vault                  SecretStore
	Identity               IdentityProvider
	VerifiedIdentity       VerifiedIdentityProvider
	HTTPClient             *http.Client
	RuntimePolicy          RuntimePolicy
	ClosureVerifier        ClosureVerifier
	ReviewRecoveryVerifier ClosureVerifier
	RecoveryVerifier       RecoveryVerifier
	Warehouse              WarehouseAdapter
	// OnCredentialCleanupFailure is configured before serving; it receives only the server request ID.
	OnCredentialCleanupFailure func(requestID string)
	OnLoginDiagnostic          func(requestID string, detail logging.LoginDetail)
	// OnMaintenanceFailure reports internal recovery, cleanup and integrity
	// failures independently of the HTTP outcome.
	// Only the closed field set on MaintenanceFailure may reach the logger.
	OnMaintenanceFailure func(MaintenanceFailure)
	Mux                  *http.ServeMux
	managementPages      *managementReadPages
	cursorKey            []byte
	uploadSlots          chan struct{}
	haCheck              func(context.Context) error
	haConfigDigest       string
	receiptSchemaPresent bool
	uacDomainAccountKeys map[string][]byte
	auditCursorKeys      map[string][]byte
}
type Result struct {
	Status      int
	Body        any
	Data        []byte
	ContentType string
	Cookies     []*http.Cookie
	Headers     map[string]string
}
type APIError struct {
	Code    string
	Status  int
	Outcome string
}

func (e *APIError) Error() string        { return e.Code }
func fail(code string, status int) error { return &APIError{code, status, "NOT_APPLIED"} }
func unknown(code string) error          { return &APIError{code, 503, "UNKNOWN"} }
func newID() string {
	b := make([]byte, 16)
	if _, e := rand.Read(b); e != nil {
		panic("RANDOM_SOURCE_UNAVAILABLE")
	}
	return hex.EncodeToString(b)
}
func now() time.Time { return time.Now().UTC().Truncate(time.Microsecond) }
func digest(v any) string {
	b, _ := json.Marshal(v)
	s := sha256.Sum256(b)
	return hex.EncodeToString(s[:])
}
func textHash(v string) string { s := sha256.Sum256([]byte(v)); return hex.EncodeToString(s[:]) }

var idPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`)

func validID(s string) bool { return idPattern.MatchString(s) }
func decode(r *http.Request, out any) error {
	d := json.NewDecoder(io.LimitReader(r.Body, 11<<20))
	d.UseNumber()
	d.DisallowUnknownFields()
	if e := d.Decode(out); e != nil {
		return fail("VALIDATION_ERROR", 422)
	}
	var extra any
	if d.Decode(&extra) != io.EOF {
		return fail("VALIDATION_ERROR", 422)
	}
	return nil
}
func contains(xs []string, x string) bool {
	for _, v := range xs {
		if v == x {
			return true
		}
	}
	return false
}
func revision(actual, expected int64) error {
	if actual != expected {
		return fail("REVISION_CONFLICT", 409)
	}
	return nil
}
func lock(tx *gorm.DB) *gorm.DB {
	if tx.Statement.Context.Value(receiptPreflightKey{}) != nil {
		return tx
	}
	return tx.Clauses(clause.Locking{Strength: "UPDATE"})
}
func requireAdmin(tx *gorm.DB, p Principal) error {
	var e Employee
	if p.Kind != "employee" {
		return fail("PERMISSION_DENIED", 403)
	}
	if err := tx.First(&e, "id = ?", p.EmployeeID).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return fail("PERMISSION_DENIED", 403)
		}
		return err
	}
	if e.Status != "ACTIVE" || !e.Superadmin {
		return fail("PERMISSION_DENIED", 403)
	}
	return nil
}
func requireService(p Principal, scope string) error {
	if p.Kind != "service" || p.SourceApplication == "" || !p.Scopes[scope] {
		return fail("PERMISSION_DENIED", 403)
	}
	return nil
}

var serviceModules = map[string]string{"ops-p1-data": "P1", "ops-p2-image": "P2", "ops-p3-config": "P3", "ops-p4-review": "P4", platformValidationSource: "P1"}

func authorizationLookup(err error, missingCode string, missingStatus int) error {
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return fail(missingCode, missingStatus)
	}
	return err
}

func isAuthorizationDenial(err error) bool {
	var api *APIError
	return errors.As(err, &api) && (api.Status == http.StatusForbidden || api.Status == http.StatusNotFound)
}

func authorize(tx *gorm.DB, p Principal, bid, module, aid, action string) error {
	return authorizeAccess(tx, p, bid, module, aid, action, true)
}

func authorizeAccess(tx *gorm.DB, p Principal, bid, module, aid, action string, allowAdminOverride bool) error {
	var e Employee
	var b Brand
	var a Application
	var opening BrandApplication
	if err := authorizationLookup(tx.First(&e, "id = ?", p.EmployeeID).Error, "PERMISSION_DENIED", 403); err != nil {
		return err
	}
	if e.Status != "ACTIVE" {
		return fail("PERMISSION_DENIED", 403)
	}
	if err := authorizationLookup(tx.First(&b, "id = ?", bid).Error, "RESOURCE_NOT_FOUND", 404); err != nil {
		return err
	}
	if !(e.Superadmin && allowAdminOverride) {
		var m BrandMembership
		if err := authorizationLookup(tx.First(&m, "employee_id = ? AND brand_id = ?", e.ID, bid).Error, "RESOURCE_NOT_FOUND", 404); err != nil {
			return err
		}
		if !m.Active || !m.Confirmed || m.Epoch != b.Epoch {
			return fail("RESOURCE_NOT_FOUND", 404)
		}
	}
	if b.Status != "ACTIVE" {
		return fail("BRAND_DISABLED", 403)
	}
	if err := authorizationLookup(tx.First(&a, "id = ?", aid).Error, "BRAND_NOT_ENABLED", 403); err != nil {
		return err
	}
	if a.ModuleID != module || !a.Active {
		return fail("BRAND_NOT_ENABLED", 403)
	}
	if err := authorizationLookup(tx.First(&opening, "brand_id = ? AND application_id = ?", bid, aid).Error, "BRAND_NOT_ENABLED", 403); err != nil {
		return err
	}
	if !opening.Active {
		return fail("BRAND_NOT_ENABLED", 403)
	}
	if !contains(a.Actions, action) {
		return fail("PERMISSION_DENIED", 403)
	}
	if e.Superadmin && allowAdminOverride {
		return nil
	}
	var m ModuleMembership
	if err := authorizationLookup(tx.First(&m, "employee_id = ? AND brand_id = ? AND module_id = ?", e.ID, bid, module).Error, "PERMISSION_DENIED", 403); err != nil {
		return err
	}
	if !m.Active || !m.Confirmed || m.Epoch != b.Epoch {
		return fail("PERMISSION_DENIED", 403)
	}
	var gs []Grant
	if err := tx.Where("employee_id = ? AND brand_id = ? AND module_id = ? AND application_id = ? AND epoch = ? AND status = ?", e.ID, bid, module, aid, b.Epoch, "ACTIVE").Find(&gs).Error; err != nil {
		return err
	}
	at := now()
	for _, g := range gs {
		if g.StartsAt == nil || g.StartsAt.After(at) {
			continue
		}
		if g.ExpiresAt != nil && !g.ExpiresAt.After(at) {
			continue
		}
		if contains(g.Actions, action) {
			return nil
		}
		if g.RoleID != nil {
			var role Role
			if err := tx.First(&role, "id = ?", *g.RoleID).Error; err != nil {
				if errors.Is(err, gorm.ErrRecordNotFound) {
					continue
				}
				return err
			}
			for _, perm := range role.Permissions {
				if perm.ModuleID == module && perm.ApplicationID == aid && perm.Action == action {
					return nil
				}
			}
		}
	}
	return fail("PERMISSION_DENIED", 403)
}
func idem(tx *gorm.DB, p Principal, key, scope string, payload any, op func() (any, error)) (any, error) {
	if !validID(key) {
		return nil, fail("IDEMPOTENCY_KEY_REQUIRED", 422)
	}
	if preflight, ok := tx.Statement.Context.Value(receiptPreflightKey{}).(*receiptPreflight); ok {
		preflight.scope = scope
		return nil, errReceiptPreflightComplete
	}
	if execution, ok := tx.Statement.Context.Value(receiptExecutionKey{}).(*receiptExecution); ok {
		return execution.runIdempotent(tx, p, key, scope, payload, op)
	}
	kh := digest([]any{p.Kind, p.Subject, scope, key})
	rh := digest(payload)
	owner := newID()
	reservation := IdempotencyRecord{KeyHash: kh, RequestHash: rh, Response: "null", Owner: owner, CreatedAt: now()}
	if e := tx.Clauses(clause.OnConflict{Columns: []clause.Column{{Name: "key_hash"}}, DoNothing: true}).Create(&reservation).Error; e != nil {
		return nil, e
	}
	if e := lock(tx).First(&reservation, "key_hash = ?", kh).Error; e != nil {
		return nil, e
	}
	if reservation.Owner != owner {
		if reservation.RequestHash != rh {
			return nil, fail("IDEMPOTENCY_CONFLICT", 409)
		}
		var result any
		if json.Unmarshal([]byte(reservation.Response), &result) != nil {
			return nil, fail("DEPENDENCY_UNAVAILABLE", 503)
		}
		return result, nil
	}
	result, e := op()
	if e != nil {
		return nil, e
	}
	return finishIdempotent(tx, kh, owner, rh, result)
}

func finishIdempotent(tx *gorm.DB, keyHash, owner, requestHash string, result any) (any, error) {
	body, err := json.Marshal(result)
	if err != nil {
		return nil, err
	}
	updated := tx.Model(&IdempotencyRecord{}).Where("key_hash = ? AND owner = ?", keyHash, owner).
		Updates(map[string]any{"request_hash": requestHash, "response": string(body)})
	if updated.Error != nil {
		return nil, updated.Error
	}
	if updated.RowsAffected != 1 {
		return nil, fail("DEPENDENCY_UNAVAILABLE", 503)
	}
	return result, nil
}
func audit(tx *gorm.DB, p Principal, action, bid, aid, status string, details map[string]any) error {
	return writeAudit(tx, "MANAGEMENT", p, action, bid, aid, status, details)
}

func writeAudit(tx *gorm.DB, category string, p Principal, action, bid, aid, status string, details map[string]any) error {
	source := p.SourceApplication
	if source == "" {
		source = "ops-core"
	}
	actor := p.EmployeeID
	if actor == "" {
		actor = p.Subject
	}
	return tx.Create(&AuditEvent{ID: newID(), Source: source, EventID: newID(), ActorID: actor, BrandID: bid, ApplicationID: aid, Action: action, Status: status, Category: category, Details: details, ContentHash: digest(details), OccurredAt: now(), ReceivedAt: now()}).Error
}
func (a *App) error(w http.ResponseWriter, e error) {
	scoped := responseRequestID(w)
	var api *APIError
	if !errors.As(e, &api) {
		api = &APIError{"DEPENDENCY_UNAVAILABLE", 503, "NOT_APPLIED"}
	}
	a.respond(scoped, Result{Status: api.Status, Body: map[string]any{"error": map[string]any{"code": api.Code, "message": api.Code, "request_id": scoped.id, "retryable": false, "outcome": api.Outcome}}})
}

// MaintenanceFailure carries the sanitized facts of a failed recovery or
// cleanup step. Cause stays in-process; only ErrorCode may be logged.
type MaintenanceFailure struct {
	Operation  string
	StorageKey string
	Failures   int
	Recovered  int
	Cause      error
}

// ErrorCode reduces the cause to a closed diagnostic code so raw driver text,
// paths and SQL never reach a log file.
func (f MaintenanceFailure) ErrorCode() string {
	var api *APIError
	if errors.As(f.Cause, &api) {
		return api.Code
	}
	return "MAINTENANCE_FAILURE"
}

func (a *App) reportMaintenanceFailure(failure MaintenanceFailure) {
	if failure.Cause == nil || a.OnMaintenanceFailure == nil {
		return
	}
	a.OnMaintenanceFailure(failure)
}

func (a *App) respond(w http.ResponseWriter, value any) {
	scoped := responseRequestID(w)
	w = scoped
	res, ok := value.(Result)
	if !ok {
		res = Result{Body: value}
	}
	if res.Status == 0 {
		res.Status = 200
	}
	for k, v := range res.Headers {
		w.Header().Set(k, v)
	}
	for _, c := range res.Cookies {
		http.SetCookie(w, c)
	}
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("X-Request-ID", scoped.id)
	if res.Data != nil {
		w.Header().Set("Content-Type", res.ContentType)
		w.WriteHeader(res.Status)
		_, _ = w.Write(res.Data)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(res.Status)
	_ = json.NewEncoder(w).Encode(res.Body)
}
func checkPrincipalEmployee(tx *gorm.DB, p Principal) error {
	if p.EmployeeID != "" {
		var emp Employee
		if err := tx.First(&emp, "id = ?", p.EmployeeID).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return fail("UNAUTHENTICATED", 401)
			}
			return err
		}
		if emp.Status != "ACTIVE" {
			return fail("UNAUTHENTICATED", 401)
		}
	}
	if p.Kind == "employee" && p.EmployeeID == "" {
		return fail("UNAUTHENTICATED", 401)
	}
	return nil
}

func (a *App) Auth(pattern string, h coreHandler) {
	_, protected := receiptRouteFor(pattern)
	a.Mux.HandleFunc(pattern, func(w http.ResponseWriter, r *http.Request) {
		bearer, portable := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer "+reviewSessionBearerPrefix)
		deviceBearer, device := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer "+employeeDeviceBearerPrefix)
		var p Principal
		var e error
		if !portable && !device {
			p, e = a.Identity.Authenticate(a, r)
			if e != nil {
				a.error(w, e)
				return
			}
		}
		if protected {
			if portable || device {
				a.error(w, fail("UNAUTHENTICATED", 401))
				return
			}
			if a.Config.OperationReceipts {
				a.protectedManagementOperation(w, r, p, h)
				return
			}
			if err := a.rejectDisabledReceiptWrite(r, false); err != nil {
				a.error(w, err)
				return
			}
		}
		var out any
		e = coreTransaction(a.DB.WithContext(r.Context()), func(tx *gorm.DB) error {
			if portable {
				var err error
				p, err = a.reviewSessionPrincipal(tx, r, pattern, reviewSessionBearerPrefix+bearer)
				if err != nil {
					return err
				}
			}
			if device {
				var err error
				p, err = a.employeeDevicePrincipal(tx, r, pattern, employeeDeviceBearerPrefix+deviceBearer)
				if err != nil {
					return err
				}
			}
			if err := checkPrincipalEmployee(tx, p); err != nil {
				return err
			}
			var err error
			out, err = h(tx, r, p)
			return err
		})
		if e != nil {
			a.error(w, e)
			return
		}
		a.respond(w, out)
	})
}
func checkModule(s string) bool { return s == "P1" || s == "P2" || s == "P3" || s == "P4" }
func checkName(s string) bool   { return strings.TrimSpace(s) != "" && len([]rune(s)) <= 200 }
