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

// An AF/HCO archive has one original and one distinct output. The stored
// workspace status alone is insufficient evidence of verified Core files.
func verifyAFReviewArchive(db *gorm.DB, scope workspaceScope, row serviceTaskWorkspace, result map[string]any) error {
	archive, ok := result["file_archive"].(map[string]any)
	if !ok {
		return nil
	}
	var data struct {
		Archive reviewCollectionArchive `json:"file_archive"`
	}
	if json.Unmarshal([]byte(row.Summary), &data) != nil {
		delete(result, "file_archive")
		return nil
	}
	item := reviewCollectionItem{TaskID: row.TaskID, EmployeeID: row.EmployeeID, BindingState: "BOUND", SourceState: "AVAILABLE", FileArchive: &data.Archive}
	if err := verifyReviewArchive(db, scope, &item); err != nil {
		return err
	}
	for name, phase := range map[string]reviewCollectionArchivePhase{"inputs": data.Archive.Inputs, "output": data.Archive.Output} {
		if value, _ := archive[name].(map[string]any); value["state"] == "VERIFIED" && (phase.State != "VERIFIED" || len(phase.Files) != 1) {
			value["state"] = "PENDING"
			value["files"] = []map[string]string{}
		}
	}
	if archive["state"] == "VERIFIED" && (data.Archive.State != "VERIFIED" || len(data.Archive.Inputs.Files) != 1 || len(data.Archive.Output.Files) != 1 || data.Archive.Inputs.Files[0].FileID == data.Archive.Output.Files[0].FileID) {
		archive["state"] = "PENDING"
	}
	return nil
}
func (a *App) readReviewCollections(admin bool) func(*gorm.DB, *http.Request, Principal) (any, error) {
	return a.afCollectionView(admin, false)
}

func (a *App) afCollectionView(admin, summary bool) func(*gorm.DB, *http.Request, Principal) (any, error) {
	return func(db *gorm.DB, r *http.Request, p Principal) (any, error) {
		if p.Kind != "employee" || p.EmployeeID == "" {
			return nil, fail("PERMISSION_DENIED", 403)
		}
		if admin {
			if err := requireAdmin(db, p); err != nil {
				return nil, err
			}
		}
		q, err := parseAFReviewCollectionQuery(r, p, admin)
		if err != nil {
			return nil, err
		}
		if summary && (q.cursor != "" || r.URL.Query().Has("limit")) {
			return nil, fail("VALIDATION_ERROR", 422)
		}
		scope, err := a.afReviewCollectionScope(db, p, q, admin)
		if err != nil {
			var api *APIError
			if admin && r.PathValue("task_id") == "" && (summary || q.basis != "") && errors.As(err, &api) && api.Code == "REVIEW_COLLECTION_UNAVAILABLE" {
				if _, ok := a.taskWorkspaceGrants[taskWorkspaceScopeKey{"P4", q.application, q.brand}]; !ok || a.Config.SharedWorkload == nil {
					if summary {
						return reviewCollectionResponse(newReviewTotals().body("NOT_CONNECTED", q.basis)), nil
					}
					body := map[string]any{"source_state": "NOT_CONNECTED", "items": []any{}, "next_cursor": nil}
					reviewProjectionBasis(body, q.basis)
					return body, nil
				}
			}
			return nil, err
		}
		ctx, cancel := auditQueryContext(r)
		defer cancel()
		db = db.WithContext(ctx)
		// Never select payload: only the existing P4 public summary may leave storage.
		columns := "sequence_id,task_key,employee_scope,task_id,employee_id,revision,summary"
		sourceState := "AVAILABLE"
		project := func(row serviceTaskWorkspace) (map[string]any, error) {
			if reviewPreparationDraft(row.Summary) {
				return nil, nil
			}
			if q.employee != "" && row.EmployeeID != q.employee {
				return nil, nil
			}
			binding, executionState, trusted, err := trustedReviewBinding(db, scope, row)
			if err != nil || !trusted {
				return nil, err
			}
			result, valid := reviewCollectionProjection(row, scope)
			if !valid {
				return nil, nil
			}
			if q.from != "" && q.basis == "" {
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
			// An execution reference is read from the trusted binding, not arbitrary JSON.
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
					return nil, nil
				}
				return nil, err
			}
			if !admin && r.PathValue("task_id") != "" && (result["state"] == "QUEUED" || result["state"] == "SCHEDULED") {
				a.projectReviewStart(db, p, binding, result)
			}
			if admin && q.basis == "task_created" && result["execution_device"] != "browser" {
				state := reviewManagementState(mapString(result, "state"), executionState)
				// Activity states use the existing AF/HCO vocabulary. Only a verified
				// schedule distinguishes a blocked dispatch from a cancellation.
				switch {
				case result["schedule_status"] == "BLOCKED":
					state = "BLOCKED"
				case state == "EXPIRED":
					state = "FAILED"
				case state == "CANCEL_REQUESTED" || state == "CLEANUP_PENDING":
					state = "UNKNOWN"
				case (state == "SCHEDULED" || state == "BLOCKED") && result["schedule_status"] != state:
					state = "UNKNOWN"
				}
				result["state"] = state
			}
			if q.state != "" && result["state"] != q.state {
				return nil, nil
			}
			if q.exception != "" && !afFacts(result).matches(q.exception) {
				return nil, nil
			}
			if q.basis != "" {
				stamp, err := time.Parse(time.RFC3339Nano, mapString(stored, "created_at"))
				if err != nil || stamp.IsZero() {
					sourceState = "PARTIAL"
					if r.PathValue("task_id") == "" {
						return nil, nil
					}
				} else {
					day := stamp.In(auditShanghai).Format(time.DateOnly)
					if q.from != "" && (day < q.from || day > q.to) {
						return nil, nil
					}
					result["task_created_at"] = stamp.UTC()
				}
			}
			if admin {
				if err := verifyAFReviewArchive(db, scope, row, result); err != nil {
					return nil, err
				}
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
				result["trace"] = afReviewCollectionTrace(db, scope, row)
				if q.basis != "" {
					reviewProjectionBasis(result, q.basis)
					result["source_state"] = sourceState
				}
				name, err := reviewCollectionEmployeeName(db, row.EmployeeID)
				if err != nil {
					return nil, err
				}
				if name != "" {
					result["employee_name"] = name
				}
			}
			if _, err := a.afReviewCollectionScope(db, p, q, admin); err != nil {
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
		filters := []any{"review-collections-v1", p.EmployeeID, admin, scope.service, q.brand, q.application, q.employee, q.limit, q.from, q.to, q.state}
		if q.basis != "" || q.exception != "" {
			filters = append(filters, q.basis, q.exception)
		}
		context := digest(filters)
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
		// A missing date anywhere in the authorized selection makes the whole
		// date range partial, even when that row is outside this page.
		boundary := after
		if q.basis != "" {
			after = 0
		}
		totals := newReviewTotals()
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
				if item == nil || boundary > 0 && row.SequenceID >= boundary {
					continue
				}
				if summary {
					totals.add(afSummaryFacts(item, row.Summary))
					continue
				}
				if len(items) == q.limit {
					more = true
					if q.basis != "" && sourceState == "AVAILABLE" {
						continue
					}
					break
				}
				items = append(items, item)
				last = row.SequenceID
			}
			if more && (q.basis == "" || sourceState == "PARTIAL") || len(rows) < 128 {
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
		if _, err := a.afReviewCollectionScope(db, p, q, admin); err != nil {
			return nil, err
		}
		if summary {
			return reviewCollectionResponse(totals.body(sourceState, q.basis)), nil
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
		if q.basis != "" {
			reviewProjectionBasis(body, q.basis)
			body["source_state"] = sourceState
		}
		return body, nil
	}
}

// This projection reads an explicitly configured P4 workspace. It never admits
// execution or interprets business results in the stored payload.
type afReviewCollectionQuery struct {
	brand, application, employee, cursor string
	from, to, state, basis, exception    string
	limit                                int
}

func parseAFReviewCollectionQuery(r *http.Request, p Principal, admin bool) (afReviewCollectionQuery, error) {
	q := afReviewCollectionQuery{limit: 20}
	values, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil {
		return q, fail("VALIDATION_ERROR", 422)
	}
	q.basis, q.exception = values.Get("date_basis"), values.Get("exception")
	if !validReviewFilters(q.basis, q.exception) || !admin && (q.basis != "" || q.exception != "") {
		return q, fail("VALIDATION_ERROR", 422)
	}
	for key, items := range values {
		if len(items) != 1 || items[0] == "" || !contains([]string{"brand_id", "application_id", "employee_id", "limit", "cursor", "from", "to", "state", "date_basis", "exception"}, key) {
			return q, fail("VALIDATION_ERROR", 422)
		}
	}
	q.brand, q.application, q.employee, q.cursor = values.Get("brand_id"), values.Get("application_id"), values.Get("employee_id"), values.Get("cursor")
	q.from, q.to, q.state = values.Get("from"), values.Get("to"), values.Get("state")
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
	if (q.brand != anfToolkitBrand && q.brand != hcoToolkitBrand) || q.application != anfHcoToolkitApp || (q.employee != "" && !validID(q.employee)) {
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
	if r.PathValue("task_id") != "" && (values.Has("cursor") || values.Has("limit") || values.Has("from") || values.Has("to") || values.Has("state") || values.Has("exception") || !validID(r.PathValue("task_id"))) {
		return q, fail("VALIDATION_ERROR", 422)
	}
	return q, nil
}

func (a *App) afReviewCollectionScope(db *gorm.DB, p Principal, q afReviewCollectionQuery, admin bool) (workspaceScope, error) {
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
	_, _, trusted, err := trustedReviewBinding(db, scope, row)
	return trusted, err
}

func trustedReviewBinding(db *gorm.DB, scope workspaceScope, row serviceTaskWorkspace) (serviceTaskBinding, string, bool, error) {
	var binding serviceTaskBinding
	var state string

	if !validID(row.TaskID) || !validID(row.EmployeeID) || row.Revision < 1 ||
		row.TaskKey != scope.key("task", row.TaskID) || row.EmployeeScope != scope.key("employee", row.EmployeeID) {
		return binding, "", false, nil
	}

	err := db.Take(&binding, "id = ?", bindingID(scope.service, row.TaskID)).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return binding, "", false, nil
	}
	if err != nil {
		return binding, "", false, err
	}
	if binding.ServiceID != scope.service || binding.ModuleID != scope.module || binding.BrandID != scope.brand ||
		binding.ApplicationID != scope.app || binding.Report != "" || binding.TaskID != row.TaskID ||
		binding.EmployeeID != row.EmployeeID || binding.Revision < 1 || binding.Revoked {
		return binding, "", false, nil
	}
	// Expiry prevents new execution. It does not erase authorized historical reads.
	if binding.ExecutionID != "" {
		var ex Execution
		err := db.Take(&ex, "id = ?", binding.ExecutionID).Error
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return binding, "", false, nil
		}
		if err != nil {
			return binding, "", false, err
		}
		state = ex.State
		if !binding.matchesExecution(ex) {
			return binding, "", false, nil
		}
	}
	return binding, state, true, nil
}
