package core

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"net/http"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

const sortExecutionPath = "/api/core/v1/p3-sort-collections/{brand}/{ticket}/execution"

type sortExecutionState struct {
	State     string `json:"state"`
	ClaimHash string `json:"claim_hash,omitempty"`
	PlanSHA   string `json:"plan_sha256"`
}

func (a *App) shanghaiSIT() bool {
	ha := a.Config.HA
	return ha != nil && ha.DeploymentEnvironment == "sit" && ha.ClusterID == sitWorkspaceCluster
}

func (a *App) sortExecution(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	brand, ticket := r.PathValue("brand"), r.PathValue("ticket")
	if !a.shanghaiSIT() || brand != anfToolkitBrand || !validSHA256(ticket) || r.URL.RawQuery != "" {
		return nil, fail("RESOURCE_NOT_FOUND", 404)
	}
	if p.Kind != "employee" || p.EmployeeID == "" {
		return nil, fail("PERMISSION_DENIED", 403)
	}
	scope := workspaceScope{service: "employee-sort-collections", module: "P3", app: sortCollectApp, brand: brand}
	action := "execute"
	if r.Method == http.MethodGet {
		action = "view"
	}
	if err := authorize(tx, p, brand, "P3", sortCollectApp, action); err != nil {
		return nil, err
	}
	key := scope.key("sort-save", p.EmployeeID, ticket)
	var offeredSHA string
	if r.Pattern == "PUT "+sortExecutionPath {
		bearer, err := sharedBearer(r, 8192)
		if err != nil {
			return nil, err
		}
		cfg, trust, err := a.sharedTrust()
		if err != nil {
			return nil, err
		}
		if err = trust.AuthenticateWorkload(r.Context(), cfg.ServiceID, bearer); err != nil {
			return nil, sharedTrustError(err)
		}
		obj, err := readSortObject(r)
		if err != nil {
			return nil, err
		}
		if err = validateSortExecutionPlan(tx, scope, p.EmployeeID, ticket, obj); err != nil {
			return nil, err
		}
		proposed, err := json.Marshal(obj)
		if err != nil {
			return nil, err
		}
		offeredSHA = sortString(obj["plan_sha256"])
		state := sortExecutionState{State: "READY", PlanSHA: offeredSHA}
		summary, _ := json.Marshal(state)
		row := serviceTaskWorkspace{TaskKey: key, OwnerKey: key, EmployeeScope: scope.key("sort-save-employee", p.EmployeeID), CreationNonce: newID(), TaskID: ticket, EmployeeID: p.EmployeeID, IdempotencyKey: "sort-save", RequestSHA256: textHash(string(proposed)), Revision: 1, Payload: workspaceJSON(proposed), Summary: workspaceJSON(summary)}
		written := tx.Clauses(clause.OnConflict{DoNothing: true}).Create(&row)
		if written.Error != nil {
			return nil, written.Error
		}
		if written.RowsAffected == 1 {
			if err = audit(tx, p, "p3.sort.queue", brand, sortCollectApp, "success", map[string]any{"task_id": ticket}); err != nil {
				return nil, err
			}
		}
	}
	var row serviceTaskWorkspace
	if err := authorizationLookup(tx.Take(&row, "task_key = ? AND employee_id = ?", key, p.EmployeeID).Error, "RESOURCE_NOT_FOUND", 404); err != nil {
		return nil, err
	}
	var state sortExecutionState
	if textHash(string(row.Payload)) != row.RequestSHA256 || json.Unmarshal([]byte(row.Summary), &state) != nil || !validSHA256(state.PlanSHA) {
		return nil, fail("SORT_EXECUTION_INTEGRITY", 503)
	}
	if offeredSHA != "" && offeredSHA != state.PlanSHA {
		return nil, fail("SORT_EXECUTION_ALREADY_PLANNED", 409)
	}
	out := map[string]any{"task_id": ticket, "brand_id": brand, "plan_sha256": state.PlanSHA}
	previous := state.State
	switch r.Pattern {
	case "POST " + sortExecutionPath + "/claim", "POST " + sortExecutionPath + "/check":
		obj, err := readSortObject(r)
		if err != nil {
			return nil, err
		}
		claim := sortString(obj["claim_id"])
		rawClaim, err := hex.DecodeString(claim)
		if err != nil || len(rawClaim) != 16 || hex.EncodeToString(rawClaim) != claim {
			return nil, fail("VALIDATION_ERROR", 422)
		}
		check := r.Pattern == "POST "+sortExecutionPath+"/check"
		if check {
			if !sortHasFields(obj, "claim_id", "plan_sha256") {
				return nil, fail("VALIDATION_ERROR", 422)
			}
			if state.State != "CLAIMED" || textHash(claim) != state.ClaimHash || sortString(obj["plan_sha256"]) != state.PlanSHA {
				return nil, fail("SORT_EXECUTION_CLAIM_INVALID", 409)
			}
		} else {
			if !sortHasFields(obj, "claim_id", "plan_sha256") {
				return nil, fail("VALIDATION_ERROR", 422)
			}
			if state.PlanSHA != sortString(obj["plan_sha256"]) {
				return nil, fail("SORT_EXECUTION_STALE", 409)
			}
			if state.State != "READY" {
				return nil, fail("SORT_EXECUTION_ALREADY_CLAIMED", 409)
			}
		}
		var plan map[string]json.RawMessage
		if err = json.Unmarshal([]byte(row.Payload), &plan); err != nil {
			return nil, err
		}
		if err = validateSortExecutionPlan(tx, scope, p.EmployeeID, ticket, plan); err != nil {
			return nil, err
		}
		if check {
			break
		}
		state.State, state.ClaimHash = "CLAIMED", textHash(claim)
		out["claim_id"], out["plan"] = claim, json.RawMessage(row.Payload)
	case "PUT " + sortExecutionPath + "/result":
		obj, err := readSortObject(r)
		if err != nil {
			return nil, err
		}
		if !sortHasFields(obj, "claim_id", "plan_sha256", "state") {
			return nil, fail("VALIDATION_ERROR", 422)
		}
		result := sortString(obj["state"])
		if result != "VERIFIED" && result != "UNKNOWN" && result != "STALE" {
			return nil, fail("VALIDATION_ERROR", 422)
		}
		if sortString(obj["plan_sha256"]) != state.PlanSHA || textHash(sortString(obj["claim_id"])) != state.ClaimHash || (state.State != "CLAIMED" && state.State != result) {
			return nil, fail("SORT_EXECUTION_RECEIPT_CONFLICT", 409)
		}
		state.State = result
	}
	if previous != state.State {
		summary, _ := json.Marshal(state)
		changed := tx.Model(&serviceTaskWorkspace{}).Where("task_key = ? AND revision = ?", key, row.Revision).Updates(map[string]any{"summary": string(summary), "revision": gorm.Expr("revision + 1")})
		if changed.Error != nil {
			return nil, changed.Error
		}
		if changed.RowsAffected != 1 {
			return nil, fail("SORT_EXECUTION_RACE", 409)
		}
		if err := audit(tx, p, "p3.sort.execution", brand, sortCollectApp, "success", map[string]any{"task_id": ticket, "state": state.State}); err != nil {
			return nil, err
		}
	}
	out["state"] = state.State
	return out, nil
}

func validateSortExecutionPlan(tx *gorm.DB, scope workspaceScope, employee, ticket string, obj map[string]json.RawMessage) error {
	invalid := fail("SORT_EXECUTION_INVALID_PLAN", 422)
	if !sortHasFields(obj, "plan_sha256", "brand_id", "application_id", "store_code", "task_id", "source_sha256", "capture_sha256", "image_review_batch_id", "image_review_revision", "groups") || sortString(obj["task_id"]) != ticket || sortString(obj["brand_id"]) != anfToolkitBrand || sortString(obj["application_id"]) != sortCollectApp || sortString(obj["store_code"]) != "ANF0S01" {
		return invalid
	}
	var groups []map[string]json.RawMessage
	var revision int64
	if json.Unmarshal(obj["groups"], &groups) != nil || len(groups) == 0 || len(groups) > 5 || json.Unmarshal(obj["image_review_revision"], &revision) != nil || revision < 1 {
		return invalid
	}
	categories := map[string]string{}
	for _, group := range groups {
		if !sortHasFields(group, "category", "rule_code", "rule_name", "before_order", "proposed_order", "scope_sha256", "protected_sha256") {
			return invalid
		}
		category, code := sortString(group["category"]), sortString(group["rule_code"])
		if category == "" || code == "" || categories[category] != "" || sortString(group["rule_name"]) == "" || !validSHA256(sortString(group["scope_sha256"])) || !validSHA256(sortString(group["protected_sha256"])) {
			return invalid
		}
		categories[category] = code
		for _, field := range []string{"before_order", "proposed_order"} {
			var products []string
			if json.Unmarshal(group[field], &products) != nil || products == nil || (field == "proposed_order" && len(products) == 0) {
				return invalid
			}
			seen := map[string]bool{}
			for _, product := range products {
				if product == "" || seen[product] {
					return invalid
				}
				seen[product] = true
			}
		}
	}
	for _, key := range []string{"plan_sha256", "source_sha256", "capture_sha256", "image_review_batch_id"} {
		if !validSHA256(sortString(obj[key])) {
			return invalid
		}
	}
	raw, err := json.Marshal(obj)
	if err != nil {
		return err
	}
	var canonical map[string]any
	d := json.NewDecoder(bytes.NewReader(raw))
	d.UseNumber()
	if d.Decode(&canonical) != nil {
		return invalid
	}
	delete(canonical, "plan_sha256")
	var compact bytes.Buffer
	enc := json.NewEncoder(&compact)
	enc.SetEscapeHTML(false)
	if enc.Encode(canonical) != nil || textHash(string(bytes.TrimSuffix(compact.Bytes(), []byte("\n")))) != sortString(obj["plan_sha256"]) {
		return invalid
	}
	for _, stage := range []string{"request", "capture", "image-review"} {
		id := ticket
		if stage == "image-review" {
			id = sortString(obj["image_review_batch_id"])
		}
		var row serviceTaskWorkspace
		if err := authorizationLookup(tx.Take(&row, "task_key = ? AND employee_id = ?", scope.key(stage, employee, id), employee).Error, "RESOURCE_NOT_FOUND", 404); err != nil {
			return err
		}
		switch stage {
		case "request":
			var body struct {
				Source string          `json:"source_sha256"`
				Rules  []sortRuleQuery `json:"rule_queries"`
			}
			if textHash(string(row.Payload)) != row.RequestSHA256 || json.Unmarshal([]byte(row.Payload), &body) != nil || body.Source != sortString(obj["source_sha256"]) {
				return fail("SORT_EXECUTION_STALE", 409)
			}
			for group, code := range categories {
				matched := false
				for _, query := range body.Rules {
					if query.Category == group && "TOP_"+query.Code == code {
						matched = true
						break
					}
				}
				if !matched {
					return fail("SORT_EXECUTION_RULE_SCOPE", 409)
				}
			}
		case "capture":
			if row.RequestSHA256 != sortString(obj["capture_sha256"]) || row.RequestSHA256 != textHash(string(row.Payload)) {
				return fail("SORT_EXECUTION_STALE", 409)
			}
		case "image-review":
			if row.Revision != revision {
				return fail("SORT_EXECUTION_STALE", 409)
			}
		}
	}
	return nil
}
