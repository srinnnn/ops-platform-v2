package core

import (
	"net/http"
	"net/url"
	"slices"
	"sort"
	"time"

	"gorm.io/gorm"
)

type reviewCollectionQuery struct {
	values                                         url.Values
	limit                                          int
	task                                           string
	brand, app, employee, state, operation, cursor string
	from, until                                    *time.Time
}

func parseReviewCollectionQuery(r *http.Request, paged bool) (reviewCollectionQuery, error) {
	out := reviewCollectionQuery{}
	allowed := []string{"brand_id", "application_id", "employee_id", "state", "operation", "from", "to", "date_basis", "exception"}
	if paged {
		allowed = append(allowed, "limit", "cursor")
	}
	q, err := managementQuery(r, allowed...)
	if err != nil {
		return out, err
	}
	v, _ := url.ParseQuery(r.URL.RawQuery)
	out = reviewCollectionQuery{values: v, limit: q.Limit, brand: v.Get("brand_id"), app: v.Get("application_id"), employee: v.Get("employee_id"), state: v.Get("state"), operation: v.Get("operation"), cursor: q.Cursor}
	if !validID(out.brand) || !validID(out.app) || !validReviewFilters(v.Get("date_basis"), v.Get("exception")) {
		return out, fail("VALIDATION_ERROR", 422)
	}
	for _, s := range []string{out.employee, out.state, out.operation} {
		if s != "" && !validID(s) {
			return out, fail("VALIDATION_ERROR", 422)
		}
	}
	for _, key := range []string{"from", "to"} {
		if s := v.Get(key); s != "" {
			d, e := time.ParseInLocation(time.DateOnly, s, auditShanghai)
			if e != nil {
				return out, fail("VALIDATION_ERROR", 422)
			}
			if key == "from" {
				out.from = &d
			} else {
				d = d.AddDate(0, 0, 1)
				out.until = &d
			}
		}
	}
	if out.from != nil && out.until != nil && !out.from.Before(*out.until) {
		return out, fail("VALIDATION_ERROR", 422)
	}
	return out, nil
}
func (a *App) reviewCollectionScope(db *gorm.DB, p Principal, q reviewCollectionQuery) (workspaceScope, bool, error) {
	var empty workspaceScope
	if err := requireAdmin(db, p); err != nil {
		return empty, false, err
	}
	if err := authorize(db, p, q.brand, "P4", q.app, "view"); err != nil {
		return empty, false, err
	}
	key := taskWorkspaceScopeKey{"P4", q.app, q.brand}
	grant, ok := a.taskWorkspaceGrants[key]
	c := a.Config.SharedWorkload
	registered := requiresArchivedReceipt(q.app) && a.registeredPilotScope(q.brand, q.app)
	if c != nil {
		if contains([]string{"p4-bape-price-verification", "p4-rapido-review", "p4-columbia-review"}, q.app) {
			for _, s := range c.ReviewPilots {
				registered = registered || s == (ReviewPilotScope{q.brand, q.app})
			}
		}
		for _, s := range c.WorkspaceScopes {
			registered = registered || q.app == "p4-columbia-review" && s.ModuleID == "P4" && s.BrandID == q.brand && s.ApplicationID == q.app
		}
		registered = registered || c.RapidoCollection != nil && *c.RapidoCollection == (ReviewPilotScope{q.brand, q.app})
	}
	if !ok || !registered {
		return empty, false, nil
	}
	service, _, err := a.sharedTrust()
	if err != nil {
		return empty, false, err
	}
	return workspaceScope{service.ServiceID, "P4", q.app, q.brand, grant.report}, true, nil
}

const reviewCollectionBatchSize = 256

func reviewWorkspaces(db *gorm.DB, scope workspaceScope, q reviewCollectionQuery) ([]serviceTaskWorkspace, error) {
	const columns = "task_id, employee_id, task_key, employee_scope, revision, summary"
	var rows []serviceTaskWorkspace
	if q.task != "" {
		query := db.Select(columns).Where("task_key = ? AND task_id = ?", scope.key("task", q.task), q.task)
		if q.employee != "" {
			query = query.Where("employee_id = ?", q.employee)
		}
		if err := query.Find(&rows).Error; err != nil {
			return nil, err
		}
	} else {
		// Derive the indexed brand/application scopes from workspace owners.
		// A join to current employees or bindings would drop historical rows.
		owners := []string{q.employee}
		if q.employee == "" {
			column := "employee_id"
			if db.Dialector.Name() == "mysql" {
				// Distinct IDs must preserve case even under a case-insensitive collation.
				column = "CAST(employee_id AS BINARY)"
			}
			if err := db.Model(&serviceTaskWorkspace{}).Distinct().Pluck(column, &owners).Error; err != nil {
				return nil, err
			}
		}
		for batch := range slices.Chunk(owners, reviewCollectionBatchSize) {
			keys := make([]string, 0, len(batch))
			for _, owner := range batch {
				keys = append(keys, scope.key("employee", owner))
			}
			var part []serviceTaskWorkspace
			if err := db.Select(columns).Where("employee_scope IN ?", keys).Find(&part).Error; err != nil {
				return nil, err
			}
			rows = append(rows, part...)
		}
	}
	return slices.DeleteFunc(rows, func(row serviceTaskWorkspace) bool {
		return !validID(row.TaskID) || !validID(row.EmployeeID) || row.TaskKey != scope.key("task", row.TaskID) ||
			row.EmployeeScope != scope.key("employee", row.EmployeeID) || q.employee != "" && q.employee != row.EmployeeID ||
			q.task != "" && q.task != row.TaskID
	}), nil
}

func (a *App) projectReviewBatch(db *gorm.DB, scope workspaceScope, rows []serviceTaskWorkspace) ([]reviewCollectionItem, error) {
	keys := make([]string, len(rows))
	for i, row := range rows {
		keys[i] = bindingID(scope.service, row.TaskID)
	}
	var bindings []serviceTaskBinding
	if err := db.Where("id IN ?", keys).Find(&bindings).Error; err != nil {
		return nil, err
	}
	byID := make(map[string]*serviceTaskBinding, len(bindings))
	for i := range bindings {
		byID[bindings[i].ID] = &bindings[i]
	}
	items := make([]reviewCollectionItem, len(rows))
	var ids []string
	for i, row := range rows {
		b := byID[keys[i]]
		items[i] = projectReviewCollection(row, scope, b)
		if items[i].BindingState == "BOUND" && b.ExecutionID != "" {
			ids = append(ids, b.ExecutionID)
		}
	}
	executions := make(map[string]Execution, len(ids))
	var cancelled []string
	if len(ids) > 0 {
		var found []Execution
		if err := db.Where("id IN ?", ids).Find(&found).Error; err != nil {
			return nil, err
		}
		at := now()
		expired, err := expiredCouponPickups(db, found, at)
		if err != nil {
			return nil, err
		}
		for _, ex := range found {
			if expired[ex.ID] {
				ex.State = "EXPIRED"
			}
			executions[ex.ID] = ex
			if ex.State == "CANCELLED" {
				cancelled = append(cancelled, ex.ID)
			}
		}
	}
	// The scheduler cancels an execution both when an employee cancels the
	// plan and when dispatch is blocked. Only the latter is a technical failure.
	if len(cancelled) > 0 && db.Migrator().HasTable(&reviewSchedule{}) {
		var blocked []reviewSchedule
		if err := db.Select("execution_id, employee_id, task_id, brand_id, application_id").Where("execution_id IN ? AND status = ?", cancelled, "BLOCKED").Find(&blocked).Error; err != nil {
			return nil, err
		}
		for _, plan := range blocked {
			ex, ok := executions[plan.ExecutionID]
			if ok && ex.State == "CANCELLED" && plan.EmployeeID == ex.EmployeeID && plan.BrandID == ex.BrandID && plan.ApplicationID == mapString(ex.Envelope, "application_id") && plan.TaskID == mapString(ex.Envelope, "task_id") {
				ex.State = "BLOCKED"
				executions[ex.ID] = ex
			}
		}
	}
	for i := range items {
		item, binding := &items[i], byID[keys[i]]
		var ex Execution
		if item.BindingState == "BOUND" && binding.ExecutionID != "" {
			var ok bool
			ex, ok = executions[binding.ExecutionID]
			if !ok || !binding.matchesExecution(ex) {
				item.BindingState = "CONFLICT"
				item.Outcome = "UNKNOWN"
				item.ReviewResult = nil
				item.Timing = reviewCollectionTiming{}
				item.ExecutionFinishedAt = nil
				item.DeliveryFinishedAt = nil
			} else {
				item.executionID = binding.ExecutionID
			}
		}
		if err := verifyReviewArchive(db, scope, item); err != nil {
			return nil, err
		}
		if item.executionID == "" {
			continue
		}
		if requiresArchivedReceipt(scope.app) {
			if _, err := a.reconcileRitualsReview(db, ex, item); err != nil {
				return nil, err
			}
		} else if item.SourceState == "AVAILABLE" {
			item.State = reviewManagementState(item.State, ex.State)
		}
	}
	return items, nil
}

func (a *App) reviewCollectionRows(db *gorm.DB, p Principal, q reviewCollectionQuery) ([]reviewCollectionItem, string, error) {
	scope, connected, err := a.reviewCollectionScope(db, p, q)
	if err != nil {
		return nil, "", err
	}
	items := []reviewCollectionItem{}
	if !connected {
		return items, "NOT_CONNECTED", nil
	}
	rows, err := reviewWorkspaces(db, scope, q)
	if err != nil {
		return nil, "", fail("DEPENDENCY_UNAVAILABLE", 503)
	}
	partial := false
	for batch := range slices.Chunk(rows, reviewCollectionBatchSize) {
		projected, err := a.projectReviewBatch(db, scope, batch)
		if err != nil {
			return nil, "", fail("DEPENDENCY_UNAVAILABLE", 503)
		}
		for _, item := range projected {
			if q.state != "" && item.State != q.state || q.operation != "" && item.Operation != q.operation {
				continue
			}
			if !registeredFacts(item).matches(q.values.Get("exception")) {
				continue
			}
			if (q.values.Get("date_basis") != "" || q.from != nil || q.until != nil) && (item.CreatedAt == nil || item.CreatedAt.IsZero()) {
				partial = true
				if q.from != nil || q.until != nil {
					continue
				}
			}
			if q.from != nil || q.until != nil {
				if item.CreatedAt == nil || q.from != nil && item.CreatedAt.Before(*q.from) || q.until != nil && !item.CreatedAt.Before(*q.until) {
					continue
				}
			}
			items = append(items, item)
		}
	}
	if err := requireAdmin(db, p); err != nil {
		return nil, "", err
	}
	if err := authorize(db, p, q.brand, "P4", q.app, "view"); err != nil {
		return nil, "", err
	}
	sort.Slice(items, func(i, j int) bool { return items[i].TaskID > items[j].TaskID })
	state := "AVAILABLE"
	if partial {
		state = "PARTIAL"
	} else if len(items) == 0 && q.values.Get("date_basis") == "" && q.from == nil && q.until == nil {
		state = "NO_DATA"
	}
	return items, state, nil
}
func reviewCollectionResponse(body any) Result {
	return Result{Status: http.StatusOK, Headers: map[string]string{"Cache-Control": "no-store"}, Body: body}
}
func (a *App) reviewCollections(db *gorm.DB, r *http.Request, p Principal) (any, error) {
	if r.URL.Query().Get("application_id") == anfHcoToolkitApp {
		return a.readReviewCollections(true)(db, r, p)
	}
	ctx, cancel := auditQueryContext(r)
	defer cancel()
	db = db.WithContext(ctx)
	q, err := parseReviewCollectionQuery(r, true)
	if err != nil {
		return nil, err
	}
	// Authorize before consuming a signed management cursor.
	if _, _, err = a.reviewCollectionScope(db, p, q); err != nil {
		return nil, err
	}
	values := q.values
	values.Del("cursor")
	values.Del("limit")
	context := "review-collections:" + p.EmployeeID + ":" + values.Encode()
	after, err := a.managementPages.after(ctx, q.cursor, context)
	if err != nil {
		return nil, err
	}
	rows, state, err := a.reviewCollectionRows(db, p, q)
	if err != nil {
		return nil, err
	}
	items := []reviewCollectionItem{}
	for _, row := range rows {
		if after == "" || row.TaskID < after {
			items = append(items, row)
		}
	}
	var next any
	if len(items) > q.limit {
		items = items[:q.limit]
		next, err = a.managementPages.next(context, items[len(items)-1].TaskID)
		if err != nil {
			return nil, err
		}
	}
	tasks := map[string]string{}
	for _, item := range items {
		tasks[item.executionID] = item.TaskID
	}
	recovery, err := a.reviewRecoveryPage(db, q.brand, q.app, tasks)
	if err != nil {
		return nil, err
	}
	for i, item := range items {
		if v, ok := recovery[item.executionID]; ok {
			items[i].Recovery = &v
		}
	}
	body := map[string]any{"source_state": state, "items": items, "next_cursor": next}
	reviewProjectionBasis(body, q.values.Get("date_basis"))
	return reviewCollectionResponse(body), nil
}
func (a *App) reviewCollectionDetail(db *gorm.DB, r *http.Request, p Principal) (any, error) {
	if r.URL.Query().Get("application_id") == anfHcoToolkitApp {
		return a.readReviewCollections(true)(db, r, p)
	}
	ctx, cancel := auditQueryContext(r)
	defer cancel()
	q, err := parseReviewCollectionQuery(r, false)
	if err != nil {
		return nil, err
	}
	id := r.PathValue("task_id")
	if !validID(id) {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	q.task = id
	rows, _, err := a.reviewCollectionRows(db.WithContext(ctx), p, q)
	if err != nil {
		return nil, err
	}
	for _, row := range rows {
		if row.TaskID == id {
			scope, _, err := a.reviewCollectionScope(db, p, q)
			if err != nil {
				return nil, err
			}
			row.DetailExecutionID = row.executionID
			row.Trace = reviewCollectionTrace(db.WithContext(ctx), scope, row, row.executionID)
			for _, part := range []string{"operation_receipts", "audit_events"} {
				state := row.Trace[part].(map[string]any)["source_state"]
				if state == "UNAVAILABLE" {
					row.TraceState = "UNAVAILABLE"
					break
				}
				if state == "AVAILABLE" {
					row.TraceState = "AVAILABLE"
				}
			}
			if err := requireAdmin(db, p); err != nil {
				return nil, err
			}
			if err := authorize(db.WithContext(ctx), p, q.brand, "P4", q.app, "view"); err != nil {
				return nil, err
			}
			return reviewCollectionResponse(row), nil
		}
	}
	return nil, fail("RESOURCE_NOT_FOUND", 404)
}
func (a *App) reviewCollectionSummary(db *gorm.DB, r *http.Request, p Principal) (any, error) {
	if r.URL.Query().Get("application_id") == anfHcoToolkitApp {
		return a.afCollectionView(true, true)(db, r, p)
	}
	ctx, cancel := auditQueryContext(r)
	defer cancel()
	q, err := parseReviewCollectionQuery(r, false)
	if err != nil {
		return nil, err
	}
	rows, state, err := a.reviewCollectionRows(db.WithContext(ctx), p, q)
	if err != nil {
		return nil, err
	}
	totals := newReviewTotals()
	if requiresArchivedReceipt(q.app) {
		totals.outcomes["INCOMPLETE"] = 0
	}
	for _, row := range rows {
		totals.add(registeredFacts(row))
	}
	return reviewCollectionResponse(totals.body(state, q.values.Get("date_basis"))), nil
}
