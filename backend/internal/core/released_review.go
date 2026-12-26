package core

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"regexp"
	"slices"
	"strings"

	"gorm.io/gorm"
)

const releasedReviewContract = "paired-review-v1"

var documentTaskID = regexp.MustCompile("^[0-9a-f]{32}$")

// Legacy closure-only sessions and independent archive readers do not opt in
// to task dispatch. An enrolled workspace must never fall back to that path.
func (a *App) needsPilotRegistration(brand, app string) bool {
	if !registeredPilotPair(brand, app) {
		return false
	}
	key := taskWorkspaceScopeKey{"P4", app, brand}
	if basePlatformDelivery || a.taskWorkspaceGrants[key].registration != nil {
		return true
	}
	c := a.Config.SharedWorkload
	return c != nil && a.Config.PortableReviewSessions && slices.ContainsFunc(c.WorkspaceScopes, func(s TaskWorkspaceScope) bool {
		return s.scopeKey() == key
	})
}

func (a *App) registeredPilot(brand, app string) *ReviewPilotRegistration {
	pair := ReviewPilotScope{brand, app}
	c := a.Config.SharedWorkload
	if c == nil || c.VerifierRef == "" || !a.portableReviewScope(brand, app) || !slices.Contains(c.ReviewPilots, pair) {
		return nil
	}
	grant := a.taskWorkspaceGrants[taskWorkspaceScopeKey{"P4", app, brand}]
	entry := grant.registration
	if entry == nil || entry.ReviewPilotScope != pair || grant.verifier == "" || grant.report != "" || !c.retainsRegistration(entry) {
		return nil
	}
	if _, _, err := a.sharedTrust(); err != nil {
		return nil
	}
	return &entry.ReviewPilotRegistration
}

func (a *App) registeredPilotShop(brand, app string) (string, string) {
	if entry := a.registeredPilot(brand, app); entry != nil {
		return entry.ShopID, entry.Tool
	}
	return "", ""
}

func (a *App) registeredExecutionAccount(ex Execution) bool {
	app := mapString(ex.Envelope, "application_id")
	entry := a.registeredPilot(ex.BrandID, app)
	return entry != nil && mapString(ex.Envelope, "brand_id") == ex.BrandID &&
		ex.AccountRef == digest([]string{ex.BrandID, entry.ShopID}) &&
		mapString(ex.Envelope, "target_account_ref") == ex.AccountRef
}

func (a *App) registeredPilotScope(brand, app string) bool {
	return basePlatformDelivery && a.registeredPilot(brand, app) != nil
}

func (a *App) hasRegisteredPilotScope() bool {
	if c := a.Config.SharedWorkload; c != nil {
		for _, scope := range c.ReviewPilots {
			if a.registeredPilotScope(scope.BrandID, scope.ApplicationID) {
				return true
			}
		}
	}
	return false
}

type registeredPilotTask struct {
	ExportConfirmed bool   `json:"export_confirmed,omitempty"`
	TaskID          string `json:"task_id"`
	EmployeeID      string `json:"employee_id"`
	BrandID         string `json:"brand_id"`
	ApplicationID   string `json:"application_id"`
	ShopID          string `json:"shop_id"`
	Tool            string `json:"tool"`
	Operation       string `json:"operation"`
	StandardSHA256  string `json:"standard_sha256"`
	Contract        string `json:"execution_contract"`
	Pilot           int    `json:"pilot"`
	State           string `json:"state"`
}

// Go matches struct fields without regard to case. External consumers use
// exact JSON keys, so never accept a second spelling for an authority field.
func exactPilotKeys(raw []byte, child string) bool {
	if !strictReceiptJSON(raw) {
		return false
	}
	keys := []string{"task", "identity", "task_id", "employee_id", "brand_id", "application_id", "shop_id", "tool", "operation",
		"execution_contract", "pilot", "state", "standard_sha256", "export_confirmed", "summary_version", "review_result", "_chrome_coupon_binding", "chrome_coupon"}
	exact := func(fields map[string]json.RawMessage) bool {
		for key := range fields {
			for _, name := range keys {
				if key != name && strings.EqualFold(key, name) {
					return false
				}
			}
		}
		return fields != nil
	}
	var outer, inner map[string]json.RawMessage
	return json.Unmarshal(raw, &outer) == nil && exact(outer) &&
		json.Unmarshal(outer[child], &inner) == nil && exact(inner)
}

func (a *App) registeredPilotMatches(summary, payload workspaceJSON, scope workspaceScope, task, owner string) bool {
	var doc struct {
		Task struct {
			registeredPilotTask
			CouponBinding *chromeBinding `json:"_chrome_coupon_binding"`
		} `json:"task"`
	}
	var view struct {
		registeredPilotTask
		ChromeCoupon bool                     `json:"chrome_coupon"`
		Version      string                   `json:"summary_version"`
		Identity     reviewCollectionIdentity `json:"identity"`
		Result       *reviewCollectionResult  `json:"review_result"`
	}
	if !exactPilotKeys([]byte(payload), "task") || !exactPilotKeys([]byte(summary), "identity") ||
		json.Unmarshal([]byte(payload), &doc) != nil || json.Unmarshal([]byte(summary), &view) != nil {
		return false
	}
	t := doc.Task.registeredPilotTask
	if view.ChromeCoupon != (doc.Task.CouponBinding != nil) || view.ChromeCoupon && (!couponScope(scope.brand, scope.app) || t.Operation != "coupon") {
		return false
	}
	// Public state may advance from immutable archive facts before payload state.
	view.registeredPilotTask.State = t.State
	entry := a.registeredPilot(scope.brand, scope.app)
	if !entry.matches(t.ShopID, t.Tool, t.Operation) || scope.module != "P4" ||
		scope.report != "" || scope.service != a.Config.SharedWorkload.ServiceID {
		return false
	}
	if view.Result == nil {
		return false
	}
	if t.ExportConfirmed && (!exportScope(scope.brand, scope.app) || !documentTaskID.MatchString(task) || t.Operation != "price_review") {
		return false
	}
	outcome := view.Result.Outcome
	validOutcome := contains([]string{"PASS", "FAIL", "UNKNOWN"}, outcome)
	if scope.app == reviewProfiles["document"].ApplicationID {
		if !documentTaskID.MatchString(task) || t.Operation != "price" {
			return false
		}
		validOutcome = view.Result.documentConclusion() || !view.Result.Complete && outcome == "UNKNOWN"
	}
	return t == view.registeredPilotTask && t.Pilot == 1 && t.Contract == "" && validID(task) && validID(owner) &&
		t.TaskID == task && t.EmployeeID == owner && t.BrandID == scope.brand && t.ApplicationID == scope.app &&
		validID(t.State) && validSHA256(t.StandardSHA256) &&
		view.Version == reviewCollectionVersion && view.Identity == (reviewCollectionIdentity{task, owner, scope.brand, scope.app, t.ShopID, t.Tool, t.Operation}) &&
		validOutcome && view.Result.Producer == "FUNCTIONS" && view.Result.StandardSHA256 == t.StandardSHA256 &&
		(!view.Result.Complete && view.Result.ResultSHA256 == "" && view.Result.Outcome == "UNKNOWN" || validSHA256(view.Result.ResultSHA256))
}

func (a *App) registeredPilotWorkspace(db *gorm.DB, brand, app, task, owner string) (serviceTaskWorkspace, bool) {
	if !basePlatformDelivery {
		return serviceTaskWorkspace{}, false
	}
	return a.registeredTaskOwner(db, brand, app, task, owner)
}

func (a *App) registeredTaskOwner(db *gorm.DB, brand, app, task, owner string) (serviceTaskWorkspace, bool) {
	var row serviceTaskWorkspace
	if a.registeredPilot(brand, app) == nil || !validID(task) {
		return row, false
	}
	scope := workspaceScope{service: a.Config.SharedWorkload.ServiceID, module: "P4", app: app, brand: brand}
	if db.Take(&row, "task_key = ?", scope.key("task", task)).Error != nil || row.TaskID != task ||
		row.EmployeeScope != scope.key("employee", row.EmployeeID) || row.OwnerKey != scope.key("request", row.EmployeeID, row.IdempotencyKey) ||
		owner != "" && owner != row.EmployeeID || !a.workspaceMatchesShop(scope, row, row.EmployeeID) ||
		releasedReviewOwner(db, scope, row.EmployeeID) != nil {
		return row, false
	}
	return row, true
}

// Execution admission requires an actual immutable original receipt, not an
// already calculated result. Collectors must receive their grant before capture.
func registeredPilotOriginal(db *gorm.DB, scope workspaceScope, row serviceTaskWorkspace) bool {
	var doc struct {
		Task    registeredPilotTask `json:"task"`
		Archive struct {
			Inputs struct {
				State string
				Files []struct {
					FileID       string `json:"file_id"`
					OperationID  string `json:"operation_id"`
					SHA256, Name string
					Size         int64
				}
			}
		} `json:"archive"`
	}
	if json.Unmarshal([]byte(row.Payload), &doc) != nil || doc.Archive.Inputs.State != "VERIFIED" || len(doc.Archive.Inputs.Files) != 1 {
		return false
	}
	f := doc.Archive.Inputs.Files[0]
	if scope.app == reviewProfiles["document"].ApplicationID && f.Name != "confirmed-standard.json" {
		return false
	}
	if !validID(f.FileID) || !validID(f.OperationID) || f.SHA256 != doc.Task.StandardSHA256 || f.Size <= 0 {
		return false
	}
	access := serviceArchiveAccess{scope: SharedTaskScope{ModuleID: "P4", BrandID: scope.brand, ApplicationID: scope.app, TaskID: row.TaskID},
		principal: Principal{Kind: "service", Subject: scope.service, EmployeeID: row.EmployeeID}, receiptScope: serviceArchiveScope}
	r, err := lookupServiceArchive(db, access, f.OperationID)
	if err != nil || r == nil || r.Scope != access.scope || r.Role != "original" || r.FileID != f.FileID || r.SHA256 != f.SHA256 || r.Filename != f.Name || r.Size != f.Size {
		return false
	}
	var count int64
	return db.Model(&FileRecord{}).Where("id = ? AND task_id = ? AND created_by = ? AND brand_id = ? AND module_id = ? AND application_id = ? AND sha256 = ? AND size = ?",
		f.FileID, row.TaskID, row.EmployeeID, scope.brand, scope.module, scope.app, f.SHA256, f.Size).Count(&count).Error == nil && count == 1
}

func (a *App) admittedReviewWorkspace(db *gorm.DB, brand, app, task, owner string) (serviceTaskWorkspace, bool) {
	if a.releasedReviewScope(brand, app) {
		return a.releasedReviewWorkspace(db, brand, app, task, owner)
	}
	return a.registeredPilotWorkspace(db, brand, app, task, owner)
}

func (a *App) admittedReviewRequest(db *gorm.DB, body map[string]any, owner string) bool {
	brand, app, task := mapString(body, "brand_id"), mapString(body, "application_id"), mapString(body, "task_id")
	if a.releasedReviewScope(brand, app) {
		return a.releasedReviewRequest(db, body, owner)
	}
	shop, _ := a.registeredPilotShop(brand, app)
	if !a.registeredPilotScope(brand, app) || mapString(body, "source_application") != "ops-p4-review" || mapString(body, "task_type") != "review" ||
		!reviewDispatchEnvelope(body) || mapString(body, "target_account_ref") != digest([]string{brand, shop}) {
		return false
	}
	row, ok := a.registeredPilotWorkspace(db, brand, app, task, owner)
	if ok && app == reviewProfiles["document"].ApplicationID {
		if authorizeAccess(db, Principal{Kind: "employee", EmployeeID: row.EmployeeID}, brand, "P4", app, "file.upload", false) != nil {
			return false
		}
		// The employee token alone cannot initiate collection before Functions
		// has confirmed the standard and reserved this immediate dispatch.
		var doc struct {
			Task struct {
				IssuedAt     string `json:"dispatch_issued_at"`
				Confirmation string `json:"pdf_confirmation_sha256"`
			} `json:"task"`
		}
		if json.Unmarshal([]byte(row.Payload), &doc) != nil || !validSHA256(doc.Task.Confirmation) ||
			doc.Task.IssuedAt == "" || doc.Task.IssuedAt != mapString(body, "issued_at") {
			return false
		}
	}
	return ok && registeredPilotOriginal(db, workspaceScope{service: a.Config.SharedWorkload.ServiceID, module: "P4", brand: brand, app: app}, row)
}

func (a *App) admittedReviewExecution(db *gorm.DB, ex Execution) bool {
	app, task := mapString(ex.Envelope, "application_id"), mapString(ex.Envelope, "task_id")
	if a.releasedReviewScope(ex.BrandID, app) {
		return a.releasedReviewExecution(db, ex)
	}
	if ex.SourceApplication != "ops-p4-review" || ex.Kind != "EMPLOYEE_AGENT" || mapString(ex.Envelope, "brand_id") != ex.BrandID ||
		ex.AccountRef != mapString(ex.Envelope, "target_account_ref") || !a.admittedReviewRequest(db, ex.Envelope, ex.EmployeeID) {
		return false
	}
	var b serviceTaskBinding
	if db.Take(&b, "id = ?", bindingID(a.Config.SharedWorkload.ServiceID, task)).Error != nil {
		return false
	}
	return b.ServiceID == a.Config.SharedWorkload.ServiceID && b.SharedTaskScope == (SharedTaskScope{ModuleID: "P4", BrandID: ex.BrandID, ApplicationID: app, TaskID: task}) &&
		b.Report == "" && b.EmployeeID == ex.EmployeeID && b.ExecutionID == ex.ID && b.matchesExecution(ex) && !b.Revoked && b.ExpiresAt != nil && b.ExpiresAt.After(now())
}

func (c Config) validateReleasedReviews() error {
	if err := c.validateReviewAcceptance(); err != nil {
		return err
	}
	if len(c.ReleasedReviewScopes) == 0 {
		return nil
	}
	invalid := errors.New("INVALID_RELEASED_REVIEW_SCOPES")
	if !basePlatformDelivery || c.SharedWorkload == nil || c.SharedWorkload.VerifierRef == "" || !c.PortableReviewSessions {
		return invalid
	}
	seen := map[ReviewPilotScope]bool{}
	for _, s := range c.ReleasedReviewScopes {
		if !primaryActivityScope(s.BrandID, s.ApplicationID) || seen[s] ||
			!slices.Contains(c.SharedWorkload.ReviewPilots, s) || !slices.Contains(c.PortableReviewClosureScopes, s) {
			return invalid
		}
		found := false
		for _, w := range c.SharedWorkload.WorkspaceScopes {
			if w.ModuleID == "P4" && w.BrandID == s.BrandID && w.ApplicationID == s.ApplicationID && w.VerifierRef != "" && w.Report == "" {
				found = true
			}
		}
		if !found {
			return invalid
		}
		seen[s] = true
	}
	return nil
}

func (a *App) releasedReviewScope(brand, app string) bool {
	return basePlatformDelivery && a.Config.validateReleasedReviews() == nil &&
		slices.Contains(a.Config.ReleasedReviewScopes, ReviewPilotScope{BrandID: brand, ApplicationID: app})
}

func releasedReviewShop(brand string) string {
	if brand == reviewProfiles["primary"].BrandID {
		return reviewProfiles["primary"].ShopID
	}
	if brand == reviewProfiles["partner"].BrandID {
		return reviewProfiles["partner"].ShopID
	}
	return ""
}

func releasedSummaryMatches(raw workspaceJSON, scope workspaceScope, task, owner string) bool {
	var body map[string]any
	if !json.Valid([]byte(raw)) || json.Unmarshal([]byte(raw), &body) != nil {
		return false
	}
	if kind, present := body["task_type"]; present && kind != "review" {
		return false
	}
	for key, expected := range map[string]string{"execution_contract": releasedReviewContract, "task_id": task, "employee_id": owner,
		"brand_id": scope.brand, "application_id": scope.app, "shop_id": releasedReviewShop(scope.brand)} {
		if value, ok := body[key].(string); !ok || value != expected {
			return false
		}
	}
	return validID(task) && validID(owner) && releasedReviewShop(scope.brand) != ""
}

func releasedPayloadMatches(raw workspaceJSON, scope workspaceScope, task, owner string) bool {
	var payload struct {
		Task json.RawMessage `json:"task"`
	}
	return json.Unmarshal([]byte(raw), &payload) == nil && releasedSummaryMatches(workspaceJSON(payload.Task), scope, task, owner)
}

func releasedReviewOwner(db *gorm.DB, scope workspaceScope, owner string) error {
	actor := Principal{Kind: "employee", EmployeeID: owner}
	for _, action := range []string{"view", "execute"} {
		if err := authorizeAccess(db, actor, scope.brand, "P4", scope.app, action, false); err != nil {
			return err
		}
	}
	return nil
}

// Preparation keeps its original binding while draft. Each stored state must
// independently be absent (legacy) or exactly FROZEN before execution admission.
// An explicitly present null is not a legacy absent field.
func releasedPreparationReady(row serviceTaskWorkspace) bool {
	var summary map[string]any
	var payload struct {
		Task map[string]any `json:"task"`
	}
	if json.Unmarshal([]byte(row.Summary), &summary) != nil || json.Unmarshal([]byte(row.Payload), &payload) != nil {
		return false
	}
	for _, body := range []map[string]any{summary, payload.Task} {
		if value, exists := body["preparation_state"]; exists && value != "FROZEN" {
			return false
		}
	}
	return true
}

func reviewPreparationDraft(raw workspaceJSON) bool {
	var body map[string]any
	return json.Unmarshal([]byte(raw), &body) == nil && body["preparation_state"] == "DRAFT"
}

func (a *App) releasedReviewRequest(db *gorm.DB, body map[string]any, owner string) bool {
	brand, app, task := mapString(body, "brand_id"), mapString(body, "application_id"), mapString(body, "task_id")
	if mapString(body, "source_application") != "ops-p4-review" || !contains([]string{"review", browserReviewType}, mapString(body, "task_type")) ||
		!reviewDispatchEnvelope(body) || mapString(body, "target_account_ref") != digest([]string{brand, releasedReviewShop(brand)}) {
		return false
	}
	row, ok := a.releasedReviewWorkspace(db, brand, app, task, owner)
	if !ok || !releasedPreparationReady(row) {
		return false
	}
	frozen, err := browserSnapshot(row.Payload, row.Summary)
	if err != nil || (frozen.Device == "browser") != (mapString(body, "task_type") == browserReviewType) {
		return false
	}
	return frozen.Device == "" || frozen.Issued != "" && frozen.Issued == mapString(body, "issued_at")
}

func (a *App) releasedReviewWorkspace(db *gorm.DB, brand, app, task, owner string) (serviceTaskWorkspace, bool) {
	var row serviceTaskWorkspace
	c := a.Config.SharedWorkload
	if !a.releasedReviewScope(brand, app) || c == nil || !validID(c.ServiceID) || !validID(task) {
		return row, false
	}
	scope := workspaceScope{service: c.ServiceID, module: "P4", app: app, brand: brand}
	if grant, ok := a.taskWorkspaceGrants[taskWorkspaceScopeKey{"P4", app, brand}]; !ok || grant.verifier == "" {
		return row, false
	}
	if db.Take(&row, "task_key = ?", scope.key("task", task)).Error != nil ||
		row.TaskID != task || row.EmployeeScope != scope.key("employee", row.EmployeeID) ||
		row.OwnerKey != scope.key("request", row.EmployeeID, row.IdempotencyKey) ||
		(owner != "" && row.EmployeeID != owner) || !releasedSummaryMatches(row.Summary, scope, task, row.EmployeeID) ||
		!releasedPayloadMatches(row.Payload, scope, task, row.EmployeeID) {
		return row, false
	}
	if releasedReviewOwner(db, scope, row.EmployeeID) != nil {
		return row, false
	}
	return row, true
}

func (a *App) releasedReviewExecution(db *gorm.DB, ex Execution) bool {
	app, task := mapString(ex.Envelope, "application_id"), mapString(ex.Envelope, "task_id")
	if ex.SourceApplication != "ops-p4-review" || ex.Kind != "EMPLOYEE_AGENT" || mapString(ex.Envelope, "brand_id") != ex.BrandID ||
		ex.AccountRef != mapString(ex.Envelope, "target_account_ref") ||
		!a.releasedReviewRequest(db, ex.Envelope, ex.EmployeeID) {
		return false
	}
	row, ok := a.releasedReviewWorkspace(db, ex.BrandID, app, task, ex.EmployeeID)
	if !ok {
		return false
	}
	var binding serviceTaskBinding
	if db.Take(&binding, "id = ?", bindingID(a.Config.SharedWorkload.ServiceID, task)).Error != nil {
		return false
	}
	return binding.ServiceID == a.Config.SharedWorkload.ServiceID && binding.ModuleID == "P4" && binding.TaskID == row.TaskID &&
		binding.BrandID == ex.BrandID && binding.ApplicationID == app && binding.Report == "" && binding.matchesExecution(ex) &&
		binding.ExecutionID == ex.ID && !binding.Revoked && binding.ExpiresAt != nil && binding.ExpiresAt.After(now())
}

func (a *App) hasGenericWorkspaceScope() bool {
	for _, grant := range a.taskWorkspaceGrants {
		if grant.generic {
			return true
		}
	}
	return false
}

func (a *App) genericWorkspaceScope(module, brand, app string) bool {
	return a.taskWorkspaceGrants[taskWorkspaceScopeKey{module, app, brand}].generic
}

// Admission only narrows a request. Original handlers still authenticate the
// actual employee, workload or resource and validate permissions and leases.
func (a *App) admitReleasedReviewRequest(r *http.Request) bool {
	path := r.URL.Path
	workspace := strings.HasPrefix(path, "/api/core/v1/service-task-workspaces/")
	if (len(a.Config.ReleasedReviewScopes) == 0 || a.Config.validateReleasedReviews() != nil) &&
		!a.hasRegisteredPilotScope() && !(workspace && a.hasGenericWorkspaceScope()) {
		return false
	}
	parts := strings.Split(path, "/")
	if workspace {
		if len(parts) < 9 || parts[8] != "tasks" {
			return false
		}
		if a.genericWorkspaceScope(parts[5], parts[7], parts[6]) {
			if len(parts) == 9 {
				return r.Method == http.MethodPost
			}
			return r.Method == http.MethodPut && validID(parts[9]) &&
				(len(parts) == 10 || len(parts) == 12 && parts[10] == "files" && validID(parts[11]))
		}
		if (len(parts) != 9 && len(parts) != 10) || parts[5] != "P4" || !(a.releasedReviewScope(parts[7], parts[6]) || a.registeredPilotScope(parts[7], parts[6])) {
			return false
		}
		if r.Method == http.MethodPost && len(parts) == 9 {
			return true
		}
		if r.Method == http.MethodPut && len(parts) == 10 {
			_, ok := a.admittedReviewWorkspace(a.DB.WithContext(r.Context()), parts[7], parts[6], parts[9], "")
			return ok
		}
		return false
	}
	if r.Method == http.MethodPost && strings.HasPrefix(path, "/api/core/v1/automation/resources/") && strings.HasSuffix(path, "/claims") {
		if len(parts) != 8 || !validID(parts[6]) {
			return false
		}
		var grant reviewSessionGrant
		if a.DB.WithContext(r.Context()).Take(&grant, "resource_id = ?", parts[6]).Error != nil || grant.CredentialHash == nil {
			return false
		}
		var ex Execution
		return a.DB.WithContext(r.Context()).Take(&ex, "id = ?", grant.ExecutionID).Error == nil && a.admittedReviewExecution(a.DB.WithContext(r.Context()), ex)
	}
	allowed := path == "/api/core/v1/service-task-intents" || path == "/api/core/v1/service-credentials" ||
		path == "/api/core/v1/automation/my-review-executions" || path == "/api/core/v1/automation/my-review-schedules" || path == "/api/core/v1/automation/my-review-session-grants" ||
		path == "/api/core/v1/automation/review-session-grants/redeem" || (r.Method == http.MethodPut && strings.HasPrefix(path, "/api/core/v1/service-task-bindings/") && len(parts) == 6)
	if !allowed || (r.Method != http.MethodPost && r.Method != http.MethodPut) {
		return false
	}
	raw, err := io.ReadAll(io.LimitReader(r.Body, 18001))
	r.Body = io.NopCloser(bytes.NewReader(raw))
	if err != nil || len(raw) > 18000 {
		return false
	}
	var body map[string]any
	if json.Unmarshal(raw, &body) != nil {
		return false
	}
	db := a.DB.WithContext(r.Context())
	if path == "/api/core/v1/automation/my-review-schedules" {
		envelope, ok := body["envelope"].(map[string]any)
		return ok && mapString(envelope, "application_id") != reviewProfiles["document"].ApplicationID && a.admittedReviewRequest(db, envelope, "")
	}
	if path == "/api/core/v1/automation/review-session-grants/redeem" {
		verifier := mapString(body, "code_verifier")
		if !validReviewSessionProof(verifier) {
			return false
		}
		var grant reviewSessionGrant
		err := db.Take(&grant, "challenge = ?", reviewProofDigest(verifier)).Error
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return true
		}
		if err != nil {
			return false
		}
		var ex Execution
		return db.Take(&ex, "id = ?", grant.ExecutionID).Error == nil && a.admittedReviewExecution(db, ex)
	}
	brand, app, task := mapString(body, "brand_id"), mapString(body, "application_id"), mapString(body, "task_id")
	if r.Method == http.MethodPut {
		task = parts[5]
	}
	if path == "/api/core/v1/automation/my-review-executions" && !a.admittedReviewRequest(db, body, "") {
		return false
	}
	if module := mapString(body, "module_id"); module != "" && module != "P4" {
		return false
	}
	if mapString(body, "report") != "" {
		return false
	}
	_, ok := a.admittedReviewWorkspace(db, brand, app, task, mapString(body, "employee_id"))
	return ok
}

func (a *App) checkReleasedWorkspaceCreate(db *gorm.DB, scope workspaceScope, in createWorkspaceRequest) error {
	if scope.module == "P4" && a.needsPilotRegistration(scope.brand, scope.app) {
		if releasedReviewOwner(db, scope, in.EmployeeID) != nil || !a.registeredPilotMatches(workspaceJSON(in.Summary), workspaceJSON(in.Payload), scope, in.TaskID, in.EmployeeID) {
			return fail("BUSINESS_FUNCTION_NOT_RELEASED", 503)
		}
		var previous serviceTaskWorkspace
		err := db.Take(&previous, "task_key = ?", scope.key("task", in.TaskID)).Error
		if err == nil && !a.registeredPilotMatches(previous.Summary, previous.Payload, scope, in.TaskID, in.EmployeeID) {
			return fail("BUSINESS_FUNCTION_NOT_RELEASED", 503)
		}
		if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}
		if errors.Is(err, gorm.ErrRecordNotFound) {
			var bindings int64
			if err := db.Model(&serviceTaskBinding{}).Where("id = ?", bindingID(scope.service, in.TaskID)).Count(&bindings).Error; err != nil {
				return err
			}
			if bindings != 0 {
				return fail("BUSINESS_FUNCTION_NOT_RELEASED", 503)
			}
		}
		return nil
	}
	if !a.releasedReviewScope(scope.brand, scope.app) {
		return nil
	}
	if err := releasedReviewOwner(db, scope, in.EmployeeID); err != nil {
		return err
	}
	blocked := fail("BUSINESS_FUNCTION_NOT_RELEASED", http.StatusServiceUnavailable)
	if !releasedSummaryMatches(workspaceJSON(in.Summary), scope, in.TaskID, in.EmployeeID) ||
		!releasedPayloadMatches(workspaceJSON(in.Payload), scope, in.TaskID, in.EmployeeID) {
		return blocked
	}
	if snap, err := browserSnapshot(workspaceJSON(in.Payload), workspaceJSON(in.Summary)); err != nil || snap.Device != "" {
		return blocked
	}
	var existing serviceTaskWorkspace
	err := db.Take(&existing, "task_key = ?", scope.key("task", in.TaskID)).Error
	if err == nil {
		if !releasedSummaryMatches(existing.Summary, scope, existing.TaskID, existing.EmployeeID) ||
			!releasedPayloadMatches(existing.Payload, scope, existing.TaskID, existing.EmployeeID) {
			return blocked
		}
		return nil
	}
	if !errors.Is(err, gorm.ErrRecordNotFound) {
		return err
	}
	var count int64
	if err := db.Model(&serviceTaskBinding{}).Where("id = ?", bindingID(scope.service, in.TaskID)).Count(&count).Error; err != nil {
		return err
	}
	if count != 0 {
		return blocked
	}
	return nil
}

func (a *App) checkReleasedWorkspaceReplace(db *gorm.DB, scope workspaceScope, row serviceTaskWorkspace, in replaceWorkspaceRequest) error {
	if scope.module == "P4" && a.needsPilotRegistration(scope.brand, scope.app) {
		if releasedReviewOwner(db, scope, row.EmployeeID) != nil || !a.registeredPilotMatches(row.Summary, row.Payload, scope, row.TaskID, row.EmployeeID) || !a.registeredPilotMatches(workspaceJSON(in.Summary), workspaceJSON(in.Payload), scope, row.TaskID, row.EmployeeID) {
			return fail("BUSINESS_FUNCTION_NOT_RELEASED", 503)
		}
		var before, after struct {
			Task registeredPilotTask `json:"task"`
		}
		if json.Unmarshal([]byte(row.Payload), &before) != nil || json.Unmarshal(in.Payload, &after) != nil {
			return fail("VALIDATION_ERROR", 422)
		}
		before.Task.State = after.Task.State
		if before.Task != after.Task {
			return fail("BUSINESS_FUNCTION_NOT_RELEASED", 503)
		}
		if couponScope(scope.brand, scope.app) && after.Task.Operation == "coupon" {
			if err := a.guardChromeWrite(db, scope, row, workspaceJSON(in.Payload)); err != nil {
				return err
			}
		}
		if exportScope(scope.brand, scope.app) {
			if err := guardExportConfirmation(row.Payload, workspaceJSON(in.Payload)); err != nil {
				return err
			}
			if after.Task.ExportConfirmed {
				if err := a.guardChromeWrite(db, scope, row, workspaceJSON(in.Payload)); err != nil {
					return err
				}
			}
		}
		return a.checkReleasedScheduleReplace(db, scope, row, in)
	}
	if !a.releasedReviewScope(scope.brand, scope.app) {
		return nil
	}
	if err := releasedReviewOwner(db, scope, row.EmployeeID); err != nil {
		return err
	}
	if !releasedSummaryMatches(row.Summary, scope, row.TaskID, row.EmployeeID) || !releasedSummaryMatches(workspaceJSON(in.Summary), scope, row.TaskID, row.EmployeeID) ||
		!releasedPayloadMatches(row.Payload, scope, row.TaskID, row.EmployeeID) || !releasedPayloadMatches(workspaceJSON(in.Payload), scope, row.TaskID, row.EmployeeID) {
		return fail("BUSINESS_FUNCTION_NOT_RELEASED", http.StatusServiceUnavailable)
	}
	if err := a.checkReleasedScheduleReplace(db, scope, row, in); err != nil {
		return err
	}
	return a.syncBrowserExecution(db, scope, row, in)
}
