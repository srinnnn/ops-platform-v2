package core

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strconv"
	"time"

	"gorm.io/gorm"
)

func (a *App) registerReviewCollectionReads() {
	a.managementReadAuth("GET /api/core/v1/me/review-collections", a.readReviewCollections(false))
	a.managementReadAuth("GET /api/core/v1/me/review-collections/{task_id}", a.readReviewCollections(false))
}

func reviewCollectionProjection(row serviceTaskWorkspace, scope workspaceScope) (map[string]any, bool) {
	if reviewPreparationDraft(row.Summary) {
		return nil, false
	}
	var stored map[string]any
	decoder := json.NewDecoder(bytes.NewBufferString(string(row.Summary)))
	decoder.UseNumber()
	if len(row.Summary) > workspaceSummaryLimit || !json.Valid([]byte(row.Summary)) || decoder.Decode(&stored) != nil {
		return nil, false
	}
	for key, expected := range map[string]string{"task_id": row.TaskID, "employee_id": row.EmployeeID, "brand_id": scope.brand, "application_id": scope.app} {
		if value, ok := stored[key].(string); !ok || value != expected {
			return nil, false
		}
	}
	out := map[string]any{"task_id": row.TaskID, "employee_id": row.EmployeeID, "brand_id": scope.brand,
		"application_id": scope.app, "module_id": "P4", "revision": row.Revision,
		"state": "UNKNOWN", "review_outcome": "UNKNOWN"}
	collection, present := stored["collection"]
	out["collection"] = publicReviewCollection(collection, present)
	if value, _ := stored["state"].(string); contains([]string{"AWAITING_ORIGINAL", "PREPARED", "SCHEDULED", "BLOCKED", "QUEUED", "CLAIMED", "RUNNING", "WAITING_FOR_USER", "AUTH_EXPIRED", "UPLOAD_PENDING", "VALIDATING", "ARCHIVE_PENDING", "COMPLETED", "INCOMPLETE", "FAILED", "UNKNOWN", "CANCELLED"}, value) {
		out["state"] = value
	}
	if value, _ := stored["review_outcome"].(string); contains([]string{"PASS", "FAIL", "UNKNOWN"}, value) {
		out["review_outcome"] = value
	}
	result, hasResult := stored["review_result"]
	out["review_result"] = publicReviewResult(result, hasResult, out["review_outcome"])
	out["review_outcome"] = out["review_result"].(map[string]any)["outcome"]
	if value, _ := stored["shop_id"].(string); validID(value) {
		out["shop_id"] = value
	}
	if value, _ := stored["standard_sha256"].(string); validSHA256(value) {
		out["standard_sha256"] = value
	}
	input, hasInput := stored["review_input"]
	out["review_input"] = publicReviewInput(input, hasInput, scope, out["standard_sha256"], stored["execution_contract"])
	if n, ok := stored["progress_revision"].(json.Number); ok {
		if value, err := n.Int64(); err == nil && value >= 0 && value <= 9007199254740991 {
			out["progress_revision"] = value
		}
	}
	if archive, ok := stored["file_archive"].(map[string]any); ok {
		filtered := map[string]any{}
		if state, _ := archive["state"].(string); contains([]string{"VERIFIED", "PENDING"}, state) {
			filtered["state"] = state
		}
		for _, phase := range []string{"inputs", "output"} {
			item, ok := archive[phase].(map[string]any)
			if !ok {
				continue
			}
			state, _ := item["state"].(string)
			if !contains([]string{"NOT_STAGED", "PENDING", "VERIFIED"}, state) {
				continue
			}
			files := []map[string]string{}
			if rows, ok := item["files"].([]any); ok {
				for _, file := range rows {
					if values, ok := file.(map[string]any); ok {
						if id, _ := values["file_id"].(string); validID(id) {
							files = append(files, map[string]string{"file_id": id})
						}
					}
				}
			}
			filtered[phase] = map[string]any{"state": state, "files": files}
		}
		out["file_archive"] = filtered
	}
	return out, true
}

// Browser execution has no employee-machine lease. Its Core state is authoritative
// for dispatch and expiry; a returned comparison is not a business approval.
func projectBrowserReviewState(out, stored map[string]any, binding serviceTaskBinding, ex Execution) bool {
	if ex.Kind != browserReviewKind || !binding.matchesExecution(ex) || ex.ID != binding.ExecutionID ||
		mapString(ex.Envelope, "task_type") != browserReviewType || stored["execution_device"] != "browser" {
		return false
	}
	out["execution_device"] = "browser"
	out["execution_id"] = ex.ID
	out["review_outcome"] = "UNKNOWN"
	state := platformExecutionState(ex, now())
	switch state {
	case "QUEUED", "SCHEDULED", "FAILED", "CANCELLED":
	case "RUNNING":
		if ex.LeaseExpiresAt == nil || !ex.LeaseExpiresAt.After(now()) {
			state = "FAILED"
		} else if stored["state"] == "WAITING_FOR_USER" {
			state = "WAITING_FOR_USER"
		}
	case "EXPIRED":
		state = "FAILED"
	case "EXECUTION_COMPLETED":
		state = "INCOMPLETE"
	default:
		state = "UNKNOWN"
	}
	out["state"] = state
	return true
}

func (a *App) readReviewCollections(admin bool) func(*gorm.DB, *http.Request, Principal) (any, error) {
	return func(db *gorm.DB, r *http.Request, p Principal) (any, error) {
		if p.Kind != "employee" || p.EmployeeID == "" {
			return nil, fail("PERMISSION_DENIED", 403)
		}
		if admin {
			if err := requireAdmin(db, p); err != nil {
				return nil, err
			}
		}
		q, err := parsePairedReviewCollectionQuery(r, p, admin)
		if err != nil {
			return nil, err
		}
		scope, err := a.pairedReviewCollectionScope(db, p, q, admin)
		if err != nil {
			return nil, err
		}
		ctx, cancel := auditQueryContext(r)
		defer cancel()
		db = db.WithContext(ctx)
		// Never select payload: only the existing P4 public summary may leave storage.
		columns := "sequence_id,task_key,employee_scope,task_id,employee_id,revision,summary"
		project := func(row serviceTaskWorkspace) (map[string]any, error) {
			if reviewPreparationDraft(row.Summary) {
				return nil, nil
			}
			if q.employee != "" && row.EmployeeID != q.employee {
				return nil, nil
			}
			if q.dateBasis != "" {
				fact, err := a.projectReviewManagementTask(db, scope, row)
				if err != nil || fact == nil {
					return nil, err
				}
				if q.from != "" {
					start, _ := time.ParseInLocation(time.DateOnly, q.from, auditShanghai)
					end, _ := time.ParseInLocation(time.DateOnly, q.to, auditShanghai)
					if !reviewManagementInWindow(*fact, q.dateBasis, start, end.AddDate(0, 0, 1)) {
						return nil, nil
					}
				}
				if q.state != "" && fact.Public["state"] != q.state {
					return nil, nil
				}
				return fact.Public, nil
			}
			trusted, err := trustedReviewCollectionRow(db, scope, row)
			if err != nil || !trusted {
				return nil, err
			}
			result, valid := reviewCollectionProjection(row, scope)
			if !valid {
				fact, err := a.projectReviewManagementTask(db, scope, row)
				if err != nil || fact == nil {
					return nil, err
				}
				result = fact.Public
			}
			if q.from != "" {
				collection := result["collection"].(map[string]any)
				stamp, _ := collection["updated_at"].(string)
				updated, err := time.Parse(time.RFC3339Nano, stamp)
				if err != nil {
					return nil, nil
				}
				day := updated.In(time.FixedZone("Asia/Shanghai", 8*60*60)).Format("2006-01-02")
				if day < q.from || day > q.to {
					return nil, nil
				}
			}
			if !valid {
				// The fallback already checked Core identity, binding, source and
				// current state. Requiring the damaged JSON to parse again would
				// make the same trusted task disappear only in legacy reads.
				if q.state != "" && result["state"] != q.state {
					return nil, nil
				}
				return result, nil
			}
			// An execution reference is read from the trusted binding, not arbitrary JSON.
			var binding serviceTaskBinding
			if err := db.Take(&binding, "id = ?", bindingID(scope.service, row.TaskID)).Error; err != nil {
				return nil, err
			}
			var stored map[string]any
			if json.Unmarshal([]byte(row.Summary), &stored) != nil {
				return nil, nil
			}
			if id, _ := stored["execution_id"].(string); id != "" {
				if !validID(id) || id != binding.ExecutionID {
					return nil, nil
				}
				result["execution_id"] = id
			}
			if valid, err := projectReviewSchedule(db, result, stored, row, binding, scope); err != nil || !valid {
				return nil, err
			}
			if stored["execution_device"] == "browser" && binding.ExecutionID != "" && result["schedule_id"] == nil {
				var ex Execution
				if err := db.Take(&ex, "id = ?", binding.ExecutionID).Error; err != nil {
					return nil, err
				}
				if !projectBrowserReviewState(result, stored, binding, ex) {
					return nil, nil
				}
			}
			source, err := reviewExecutionSource(db, binding, row, scope)
			if err != nil {
				return nil, err
			}
			result["execution_source"] = source
			if err := projectReviewSourceMode(db, result, binding, row, scope); err != nil {
				var damaged *APIError
				if errors.As(err, &damaged) && damaged.Code == "REVIEW_SESSION_SOURCE_UNCONFIRMED" {
					// Match the existing invalid-record convention: omit from a
					// list; detail resolves to RESOURCE_NOT_FOUND, never real data.
					return nil, nil
				}
				return nil, err
			}
			if binding.ExecutionID != "" {
				var execution Execution
				if err := db.Take(&execution, "id = ?", binding.ExecutionID).Error; err != nil {
					return nil, err
				}
				if !binding.matchesExecution(execution) {
					return nil, nil
				}
				result["execution_id"] = execution.ID
				if execution.Kind != browserReviewKind {
					projectReviewExecutionState(result, execution)
				}
				if execution.Kind != browserReviewKind && !admin && r.PathValue("task_id") != "" && (result["state"] == "QUEUED" || result["state"] == "SCHEDULED") {
					a.projectReviewStart(db, p, binding, result)
				}
			}
			if q.state != "" && result["state"] != q.state {
				return nil, nil
			}
			return result, nil
		}
		if id := r.PathValue("task_id"); id != "" {
			var row serviceTaskWorkspace
			err := db.Select(columns).Take(&row, "task_key = ?", scope.key("task", id)).Error
			if err != nil {
				return nil, authorizationLookup(err, "RESOURCE_NOT_FOUND", 404)
			}
			result, err := project(row)
			if err != nil {
				return nil, err
			}
			if result == nil {
				return nil, fail("RESOURCE_NOT_FOUND", 404)
			}
			if admin {
				result["trace"] = pairedReviewCollectionTrace(db, scope, row)
				name, err := reviewCollectionEmployeeName(db, row.EmployeeID)
				if err != nil {
					return nil, err
				}
				if name != "" {
					result["employee_name"] = name
				}
			}
			if _, err := a.pairedReviewCollectionScope(db, p, q, admin); err != nil {
				return nil, err
			}
			return result, nil
		}
		owners := []string{q.employee}
		if q.employee == "" {
			if err := db.Model(&Employee{}).Order("id").Pluck("id", &owners).Error; err != nil {
				return nil, err
			}
		}
		scopes := make([]string, 0, len(owners))
		for _, owner := range owners {
			scopes = append(scopes, scope.key("employee", owner))
		}
		pages := &managementReadPages{a}
		cursorScope := []any{"review-collections-v1", p.EmployeeID, admin, scope.service, q.brand, q.application, q.employee, q.limit, q.from, q.to, q.state}
		if q.dateBasis != "" {
			cursorScope = append(cursorScope, q.dateBasis)
		}
		context := digest(cursorScope)
		anchor, err := pages.after(ctx, q.cursor, context)
		if err != nil {
			return nil, err
		}
		after := int64(0)
		if anchor != "" {
			after, err = strconv.ParseInt(anchor, 10, 64)
			if err != nil || after <= 0 {
				return nil, fail("CURSOR_INVALID", 422)
			}
		}
		items := []map[string]any{}
		last := int64(0)
		more := false
		for len(scopes) > 0 {
			query := db.Select(columns).Where("employee_scope IN ?", scopes)
			if after > 0 {
				query = query.Where("sequence_id < ?", after)
			}
			var rows []serviceTaskWorkspace
			if err := query.Order("sequence_id DESC").Limit(128).Find(&rows).Error; err != nil {
				return nil, err
			}
			for _, row := range rows {
				after = row.SequenceID
				item, err := project(row)
				if err != nil {
					return nil, err
				}
				if item == nil {
					continue
				}
				if len(items) == q.limit {
					more = true
					break
				}
				items = append(items, item)
				last = row.SequenceID
			}
			if more || len(rows) < 128 {
				break
			}
		}
		var next *string
		if more {
			value, err := pages.next(context, strconv.FormatInt(last, 10))
			if err != nil {
				return nil, err
			}
			next = &value
		}
		if _, err := a.pairedReviewCollectionScope(db, p, q, admin); err != nil {
			return nil, err
		}
		if admin {
			tasks := map[string]string{}
			for _, item := range items {
				tasks[mapString(item, "execution_id")] = mapString(item, "task_id")
			}
			recovery, err := a.reviewRecoveryPage(db, scope.brand, scope.app, tasks)
			if err != nil {
				return nil, err
			}
			for _, item := range items {
				if v, ok := recovery[mapString(item, "execution_id")]; ok {
					item["recovery"] = v
				}
			}
		}
		body := map[string]any{"source": "core_service_task_workspaces", "items": items, "next_cursor": next}
		if q.dateBasis != "" {
			body["source"], body["date_basis"] = reviewManagementSource, q.dateBasis
		}
		return body, nil
	}
}

// This projection reads an explicitly configured P4 workspace. It never admits
// execution or interprets business results in the stored payload.
type pairedReviewCollectionQuery struct {
	brand, application, employee, cursor string
	from, to, state, dateBasis           string
	limit                                int
}

func parsePairedReviewCollectionQuery(r *http.Request, p Principal, admin bool) (pairedReviewCollectionQuery, error) {
	q := pairedReviewCollectionQuery{limit: 20}
	values, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil {
		return q, fail("VALIDATION_ERROR", 422)
	}
	for key, items := range values {
		if len(items) != 1 || items[0] == "" || !contains([]string{"brand_id", "application_id", "employee_id", "limit", "cursor", "from", "to", "state", "date_basis"}, key) {
			return q, fail("VALIDATION_ERROR", 422)
		}
	}
	q.brand, q.application, q.employee, q.cursor = values.Get("brand_id"), values.Get("application_id"), values.Get("employee_id"), values.Get("cursor")
	q.from, q.to, q.state = values.Get("from"), values.Get("to"), values.Get("state")
	q.dateBasis = values.Get("date_basis")
	if q.dateBasis != "" && !contains([]string{"task_created", "business_completed"}, q.dateBasis) {
		return q, fail("VALIDATION_ERROR", 422)
	}
	if q.from != "" || q.to != "" {
		for _, day := range []string{q.from, q.to} {
			parsed, err := time.Parse("2006-01-02", day)
			if err != nil || parsed.Format("2006-01-02") != day {
				return q, fail("VALIDATION_ERROR", 422)
			}
		}
		if q.from > q.to {
			return q, fail("VALIDATION_ERROR", 422)
		}
	}
	if q.state != "" && !contains([]string{"AWAITING_ORIGINAL", "PREPARED", "SCHEDULED", "BLOCKED", "QUEUED", "CLAIMED", "RUNNING", "WAITING_FOR_USER", "AUTH_EXPIRED", "UPLOAD_PENDING", "VALIDATING", "ARCHIVE_PENDING", "COMPLETED", "INCOMPLETE", "FAILED", "UNKNOWN", "CANCELLED"}, q.state) {
		return q, fail("VALIDATION_ERROR", 422)
	}
	if (q.brand != reviewProfiles["primary"].BrandID && q.brand != reviewProfiles["partner"].BrandID) || q.application != reviewProfiles["primary"].ApplicationID || (q.employee != "" && !validID(q.employee)) {
		return q, fail("VALIDATION_ERROR", 422)
	}
	if raw := values.Get("limit"); raw != "" {
		q.limit, err = strconv.Atoi(raw)
		if err != nil || q.limit < 1 || q.limit > 100 || strconv.Itoa(q.limit) != raw {
			return q, fail("VALIDATION_ERROR", 422)
		}
	}
	if !admin {
		if q.employee != "" && q.employee != p.EmployeeID {
			return q, fail("PERMISSION_DENIED", 403)
		}
		q.employee = p.EmployeeID
	}
	if r.PathValue("task_id") != "" && (values.Has("cursor") || values.Has("limit") || values.Has("from") || values.Has("to") || values.Has("state") || !validID(r.PathValue("task_id"))) {
		return q, fail("VALIDATION_ERROR", 422)
	}
	return q, nil
}

func (a *App) pairedReviewCollectionScope(db *gorm.DB, p Principal, q pairedReviewCollectionQuery, admin bool) (workspaceScope, error) {
	var scope workspaceScope
	if p.Kind != "employee" || p.EmployeeID == "" {
		return scope, fail("PERMISSION_DENIED", 403)
	}
	if admin {
		if err := requireAdmin(db, p); err != nil {
			return scope, err
		}
	}
	if err := authorize(db, p, q.brand, "P4", q.application, "view"); err != nil {
		return scope, err
	}
	c := a.Config.SharedWorkload
	key := taskWorkspaceScopeKey{"P4", q.application, q.brand}
	grant, present := a.taskWorkspaceGrants[key]
	if c == nil || !validID(c.ServiceID) || !present || !validSHA256(grant.verifier) || grant.report != "" {
		return scope, fail("REVIEW_COLLECTION_UNAVAILABLE", 503)
	}
	configured := false
	for _, s := range c.WorkspaceScopes {
		if s.scopeKey() == key && s.Report == "" && s.VerifierRef != "" {
			configured = true
		}
	}
	if !configured || !db.Migrator().HasTable(&serviceTaskWorkspace{}) || !db.Migrator().HasTable(&serviceTaskBinding{}) {
		return scope, fail("REVIEW_COLLECTION_UNAVAILABLE", 503)
	}
	return workspaceScope{service: c.ServiceID, module: "P4", app: q.application, brand: q.brand}, nil
}

func trustedReviewCollectionRow(db *gorm.DB, scope workspaceScope, row serviceTaskWorkspace) (bool, error) {
	if !validID(row.TaskID) || !validID(row.EmployeeID) || row.Revision < 1 ||
		row.TaskKey != scope.key("task", row.TaskID) || row.EmployeeScope != scope.key("employee", row.EmployeeID) {
		return false, nil
	}
	var binding serviceTaskBinding
	err := db.Take(&binding, "id = ?", bindingID(scope.service, row.TaskID)).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if binding.ServiceID != scope.service || binding.ModuleID != scope.module || binding.BrandID != scope.brand ||
		binding.ApplicationID != scope.app || binding.Report != "" || binding.TaskID != row.TaskID ||
		binding.EmployeeID != row.EmployeeID || binding.Revision < 1 || binding.Revoked {
		return false, nil
	}
	// Expiry prevents new execution. It does not erase authorized historical reads.
	if binding.ExecutionID != "" {
		var ex Execution
		err := db.Take(&ex, "id = ?", binding.ExecutionID).Error
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return false, nil
		}
		if err != nil {
			return false, err
		}
		if !binding.matchesExecution(ex) {
			return false, nil
		}
	}
	return true, nil
}
