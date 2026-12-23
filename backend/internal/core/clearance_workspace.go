package core

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"reflect"
	"regexp"
	"sort"
	"strings"
	"time"

	"gorm.io/gorm"
)

const clearanceWorkspaceApplication = "p3-anf-hco-clearance-config"
const clearanceRuleVersion = "afhco-m48-clearance-v1"

// An expired lease is a read-time warning, not a persisted state transition.
// Reconciliation remains responsible for fencing and recording UNKNOWN.
func clearanceExecutionView(ex Execution) map[string]any {
	view := armReceipt(ex)
	if ex.ResourceID != "" && ex.LeaseExpiresAt != nil && !ex.LeaseExpiresAt.After(now()) &&
		!armTerminal(ex.State) && ex.State != "OUTCOME_UNKNOWN" {
		view["lease_expired"] = true
	}
	return view
}

// Binding readback is deliberately independent of current device availability:
// a revoked device must not prevent the owner from resolving an unknown write.
func (a *App) readClearanceBinding(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	if a.Config.SharedWorkload == nil || p.Kind != "employee" {
		return nil, fail("RESOURCE_NOT_FOUND", 404)
	}
	values := r.URL.Query()
	brand, task := values.Get("brand_id"), r.PathValue("task_id")
	if len(values) != 1 || len(values["brand_id"]) != 1 || !validID(task) || (brand != anfToolkitBrand && brand != hcoToolkitBrand) {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	grant, ok := a.taskWorkspaceGrants[taskWorkspaceScopeKey{"P3", clearanceWorkspaceApplication, brand}]
	if !ok || grant.verifier == "" || grant.report != "" {
		return nil, fail("RESOURCE_NOT_FOUND", 404)
	}
	if err := authorize(tx, p, brand, "P3", clearanceWorkspaceApplication, "view"); err != nil {
		return nil, err
	}
	ws := workspaceScope{service: a.Config.SharedWorkload.ServiceID, module: "P3", app: clearanceWorkspaceApplication, brand: brand}
	row, err := findWorkspace(tx, ws, task)
	if err != nil {
		return nil, err
	}
	if row.EmployeeID != p.EmployeeID || row.EmployeeScope != ws.key("employee", p.EmployeeID) {
		return nil, fail("RESOURCE_NOT_FOUND", 404)
	}
	var binding serviceTaskBinding
	err = tx.Take(&binding, "id = ?", bindingID(ws.service, task)).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return map[string]any{"task_id": task, "state": "NOT_FOUND"}, nil
	}
	if err != nil {
		return nil, err
	}
	if binding.EmployeeID != p.EmployeeID || binding.SharedTaskScope != (SharedTaskScope{ModuleID: "P3", BrandID: brand, ApplicationID: clearanceWorkspaceApplication, TaskID: task}) {
		return nil, fail("RESOURCE_NOT_FOUND", 404)
	}
	result := bindingView(binding)
	result["execution_enabled"] = a.clearanceSessionEnabled()
	if binding.ExecutionID != "" {
		var execution Execution
		if err := authorizationLookup(tx.Take(&execution, "id = ?", binding.ExecutionID).Error, "RESOURCE_NOT_FOUND", 404); err != nil {
			return nil, err
		}
		if !binding.matchesExecution(execution) || execution.Kind != "EMPLOYEE_AGENT" {
			return nil, fail("RESOURCE_NOT_FOUND", 404)
		}
		view := clearanceExecutionView(execution)
		if execution.ClosureState == "RECEIVED" && execution.State == "EXECUTION_COMPLETED" {
			view["result_ref"] = execution.ResultRef
			view["sync"] = "人工确认，非程序验证"
			if a.clearanceSessionEnabled() {
				result["rollback_enabled"] = authorize(tx, p, brand, "P3", clearanceWorkspaceApplication, "rollback") == nil
			}
			var rollback Execution
			err := tx.Take(&rollback, "id = ?", clearanceRollbackID(execution.ID)).Error
			if err == nil {
				if !binding.matchesExecution(rollback) || mapString(rollback.Envelope, "task_type") != clearanceRollbackType ||
					rollback.AccountRef != execution.AccountRef || rollback.Kind != "EMPLOYEE_AGENT" {
					return nil, fail("TASK_BINDING_CONFLICT", 409)
				}
				rollbackView := clearanceExecutionView(rollback)
				if rollback.ClosureState == "RECEIVED" && rollback.State == "EXECUTION_COMPLETED" {
					rollbackView["result_ref"] = rollback.ResultRef
					rollbackView["sync"] = "分类已回滚"
				}
				result["rollback"] = rollbackView
			} else if !errors.Is(err, gorm.ErrRecordNotFound) {
				return nil, err
			}
		}
		result["execution"] = view
	}
	result["task_id"] = task
	return result, nil
}

var clearanceCode = regexp.MustCompile(`^KIC_[0-9]+-[0-9]+-[0-9]+-[0-9]+$`)
var clearanceDay = regexp.MustCompile(`^[0-9]{4} `)

// The underlying handlers still authenticate their employee or workload identity.
func (a *App) admitClearanceRequest(r *http.Request) bool {
	if !a.clearanceTaskEnabled() || a.Config.SharedWorkload == nil || r.URL.RawQuery != "" {
		return false
	}
	parts := strings.Split(r.URL.Path, "/")
	var brand, app, module, task string
	if len(parts) >= 9 && len(parts) <= 10 && parts[1] == "api" && parts[2] == "core" && parts[3] == "v1" &&
		parts[4] == "service-task-workspaces" && parts[8] == "tasks" {
		if !(r.Method == http.MethodPost && len(parts) == 9 || r.Method == http.MethodPut && len(parts) == 10 && validID(parts[9])) {
			return false
		}
		module, app, brand = parts[5], parts[6], parts[7]
	} else {
		isIntent := r.Method == http.MethodPost && (r.URL.Path == "/api/core/v1/service-task-intents" || r.URL.Path == "/api/core/v1/service-credentials")
		isBinding := r.Method == http.MethodPut && len(parts) == 6 && parts[1] == "api" && parts[2] == "core" && parts[3] == "v1" && parts[4] == "service-task-bindings" && validID(parts[5])
		if !isIntent && !isBinding {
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
		module, app, brand, task = mapString(body, "module_id"), mapString(body, "application_id"), mapString(body, "brand_id"), mapString(body, "task_id")
		if isBinding {
			task = parts[5]
		}
		if !validID(task) || mapString(body, "report") != "" {
			return false
		}
	}
	if module != "P3" || app != clearanceWorkspaceApplication || (brand != anfToolkitBrand && brand != hcoToolkitBrand) {
		return false
	}
	grant, ok := a.taskWorkspaceGrants[taskWorkspaceScopeKey{module, app, brand}]
	return ok && grant.verifier != "" && grant.report == ""
}

type clearanceDeclaredScope struct {
	ShopID             string `json:"shop_id"`
	ResourceID         string `json:"resource_id"`
	ResourceGeneration int64  `json:"resource_generation"`
}

type clearanceFrozenScope struct {
	State        string                  `json:"state"`
	BrandID      string                  `json:"brand_id"`
	EmployeeID   string                  `json:"employee_id"`
	RuleVersion  string                  `json:"rule_version"`
	Mode         string                  `json:"mode"`
	CategoryDate string                  `json:"category_date"`
	Gender       string                  `json:"gender"`
	Channel      string                  `json:"channel"`
	Target       string                  `json:"target_category"`
	Preview      string                  `json:"preview_sha256"`
	Members      string                  `json:"members_sha256"`
	MemberCount  int                     `json:"member_count"`
	Batches      [][]string              `json:"batches"`
	Scope        *clearanceDeclaredScope `json:"execution_scope"`
}

// This is a precondition for a future P3 dispatch, not a dispatch endpoint.
// Core re-reads the task and current permissions; caller-supplied fields alone
// cannot authorize a device or shop. P4 review grants are never consulted.
func (a *App) clearanceTaskExecutionScope(tx *gorm.DB, p Principal, brand, task string) (*isolatedExecutionScope, error) {
	return a.clearanceTaskScope(tx, p, brand, task, false)
}

// readOnly permits the existing frozen scope to be checked after the new
// execution switch is disabled. All identity and execute grants still apply.
func (a *App) clearanceTaskScope(tx *gorm.DB, p Principal, brand, task string, readOnly bool) (*isolatedExecutionScope, error) {
	denied := fail("CLEARANCE_SCOPE_INVALID", 403)
	if p.Kind != "employee" || !validID(p.EmployeeID) || !validID(task) ||
		(brand != anfToolkitBrand && brand != hcoToolkitBrand) || a.Config.SharedWorkload == nil {
		return nil, denied
	}
	key := taskWorkspaceScopeKey{"P3", clearanceWorkspaceApplication, brand}
	if grant, ok := a.taskWorkspaceGrants[key]; !ok || grant.verifier == "" || grant.report != "" {
		return nil, denied
	}
	if err := authorize(tx, p, brand, "P3", clearanceWorkspaceApplication, "execute"); err != nil {
		return nil, err
	}
	ws := workspaceScope{service: a.Config.SharedWorkload.ServiceID, module: "P3", app: clearanceWorkspaceApplication, brand: brand}
	row, err := findWorkspace(lock(tx), ws, task)
	if err != nil {
		return nil, err
	}
	if row.TaskID != task || row.EmployeeID != p.EmployeeID || row.IdempotencyKey != task || row.Revision != 1 ||
		row.EmployeeScope != ws.key("employee", p.EmployeeID) || row.OwnerKey != ws.key("request", p.EmployeeID, task) {
		return nil, denied
	}
	if err := ws.checkBinding(tx, row, true); err != nil {
		return nil, err
	}
	var payload, summary map[string]any
	var frozen clearanceFrozenScope
	if json.Unmarshal([]byte(row.Payload), &payload) != nil || json.Unmarshal([]byte(row.Summary), &summary) != nil ||
		json.Unmarshal([]byte(row.Payload), &frozen) != nil || payload == nil || summary == nil {
		return nil, denied
	}
	for key, value := range summary {
		if !reflect.DeepEqual(payload[key], value) {
			return nil, denied
		}
	}
	for _, key := range []string{"state", "brand_id", "employee_id", "rule_version", "mode", "gender", "category_date", "channel", "target_category", "preview_sha256", "members_sha256", "member_count", "execution_scope", "writes_performed", "synthetic"} {
		if _, ok := summary[key]; !ok {
			return nil, denied
		}
	}
	declared, scopeOK := payload["execution_scope"].(map[string]any)
	synthetic, syntheticOK := payload["synthetic"].(bool)
	testIdentity := a.Config.Mode == "test" && a.Identity != nil && a.Identity.Synthetic()
	if !scopeOK || len(declared) != 3 || !syntheticOK ||
		(synthetic != testIdentity && !(synthetic && a.Config.Mode == "test" && !a.clearanceSessionEnabled())) ||
		(!synthetic && !a.clearanceSessionEnabled() && !readOnly) || payload["writes_performed"] != float64(0) ||
		frozen.State != "FROZEN" || frozen.BrandID != brand || frozen.EmployeeID != p.EmployeeID || frozen.RuleVersion != clearanceRuleVersion ||
		frozen.Preview != row.RequestSHA256 || !validSHA256(frozen.Preview) || !validSHA256(frozen.Members) || frozen.Scope == nil ||
		!validID(frozen.Scope.ShopID) || !validID(frozen.Scope.ResourceID) || frozen.Scope.ResourceGeneration < 1 || frozen.Scope.ResourceGeneration > 9007199254740991 ||
		!contains([]string{"new", "merge", "rebuild"}, frozen.Mode) || !contains([]string{"男", "女"}, frozen.Gender) ||
		!clearanceDay.MatchString(frozen.Target) {
		return nil, denied
	}
	date, err := time.Parse("2006-01-02", frozen.CategoryDate)
	if err != nil || date.Format("2006-01-02") != frozen.CategoryDate || date.Format("0102") != frozen.Target[:4] {
		return nil, denied
	}
	brandName := "ANF"
	channel := "unex2"
	shop := "ANF0S01"
	if brand == hcoToolkitBrand {
		brandName, channel, shop = "HCO", "hco", "HCO0S01"
	}
	if frozen.Channel != channel || (!synthetic && frozen.Scope.ShopID != shop) {
		return nil, denied
	}
	suffix := "全部整合 " + frozen.Gender
	if frozen.Mode == "new" {
		suffix = "新增 " + brandName + " " + frozen.Gender + "装"
	}
	if frozen.Target[5:] != suffix || len(frozen.Batches) == 0 {
		return nil, denied
	}
	if frozen.Mode == "new" || frozen.Mode == "rebuild" {
		file, ok := summary["input_file"].(map[string]any)
		if !ok || len(file) != 2 || !validID(mapString(file, "file_id")) || !validSHA256(mapString(file, "sha256")) {
			return nil, denied
		}
	}
	if frozen.Mode == "merge" {
		if !synthetic {
			collectionID := mapString(summary, "source_collection_id")
			if !validID(collectionID) {
				return nil, denied
			}
			_, source, err := clearanceSourceRead(tx, brand, collectionID, p.EmployeeID, false)
			if err != nil || source.State != "COMPLETED" || source.ShopID != frozen.Scope.ShopID ||
				source.ResourceID != frozen.Scope.ResourceID || source.Generation != frozen.Scope.ResourceGeneration ||
				source.Gender != frozen.Gender || source.CategoryDate != frozen.CategoryDate {
				return nil, denied
			}
		}
		sources, ok := summary["source_categories"].([]any)
		if !ok || len(sources) == 0 {
			return nil, denied
		}
		ids := map[string]bool{}
		for _, value := range sources {
			source, ok := value.(map[string]any)
			if !ok {
				return nil, denied
			}
			id, _ := source["id"].(string)
			name, _ := source["name"].(string)
			sha, _ := source["members_sha256"].(string)
			count, countOK := source["member_count"].(float64)
			if !validID(id) || ids[id] || name == "" || !validSHA256(sha) || !countOK || count < 0 || count != float64(int(count)) {
				return nil, denied
			}
			ids[id] = true
		}
	}
	var members []string
	seen := map[string]bool{}
	for _, batch := range frozen.Batches {
		if len(batch) == 0 || len(batch) > 2000 {
			return nil, denied
		}
		for _, code := range batch {
			if len(code) > 64 || !clearanceCode.MatchString(code) || seen[code] {
				return nil, denied
			}
			seen[code] = true
			members = append(members, code)
		}
	}
	if len(members) != frozen.MemberCount || len(members) > 15000 {
		return nil, denied
	}
	sort.Strings(members)
	hash := sha256.Sum256([]byte(strings.Join(members, "\n")))
	if hex.EncodeToString(hash[:]) != frozen.Members {
		return nil, denied
	}
	var device employeeDeviceBinding
	if err := authorizationLookup(tx.Take(&device, "resource_id = ? AND employee_id = ? AND generation = ?", frozen.Scope.ResourceID, p.EmployeeID, frozen.Scope.ResourceGeneration).Error, "PERMISSION_DENIED", 403); err != nil {
		return nil, err
	}
	if _, err := a.activeReviewDevice(tx, device, false); err != nil {
		return nil, err
	}
	return &isolatedExecutionScope{EmployeeID: p.EmployeeID, BrandID: brand, ApplicationID: clearanceWorkspaceApplication,
		SourceApplication: "ops-p3-config", AccountRef: digest([]string{brand, frozen.Scope.ShopID}), ResourceID: device.ResourceID, TaskID: task}, nil
}

func (s TaskWorkspaceScope) validClearanceWorkspace() bool {
	return s.ModuleID == "P3" && s.ApplicationID == clearanceWorkspaceApplication &&
		(s.BrandID == anfToolkitBrand || s.BrandID == hcoToolkitBrand) && s.Report == ""
}
