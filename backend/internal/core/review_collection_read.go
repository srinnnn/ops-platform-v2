package core

import (
	"errors"
	"net/http"
	"net/url"
	"sort"
	"time"

	"gorm.io/gorm"
)

type reviewCollectionQuery struct {
	values                                         url.Values
	limit                                          int
	brand, app, employee, state, operation, cursor string
	from, until                                    *time.Time
}

func parseReviewCollectionQuery(r *http.Request, paged bool) (reviewCollectionQuery, error) {
	out := reviewCollectionQuery{}
	allowed := []string{"brand_id", "application_id", "employee_id", "state", "operation", "from", "to"}
	if paged {
		allowed = append(allowed, "limit", "cursor")
	}
	q, err := managementQuery(r, allowed...)
	if err != nil {
		return out, err
	}
	v, _ := url.ParseQuery(r.URL.RawQuery)
	out = reviewCollectionQuery{values: v, limit: q.Limit, brand: v.Get("brand_id"), app: v.Get("application_id"), employee: v.Get("employee_id"), state: v.Get("state"), operation: v.Get("operation"), cursor: q.Cursor}
	if !validID(out.brand) || !validID(out.app) {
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
	registered := q.app == reviewProfiles["document"].ApplicationID && a.registeredPilotScope(q.brand, q.app)
	if c != nil {
		if contains([]string{reviewProfiles["export"].ApplicationID, reviewProfiles["coupon"].ApplicationID, reviewProfiles["workbook"].ApplicationID}, q.app) {
			for _, s := range c.ReviewPilots {
				registered = registered || s == (ReviewPilotScope{q.brand, q.app})
			}
		}
		for _, s := range c.WorkspaceScopes {
			registered = registered || q.app == reviewProfiles["workbook"].ApplicationID && s.ModuleID == "P4" && s.BrandID == q.brand && s.ApplicationID == q.app
		}
		registered = registered || c.CouponCollection != nil && *c.CouponCollection == (ReviewPilotScope{q.brand, q.app})
	}
	if !ok || !registered || registeredPilotPair(q.brand, q.app) && a.registeredPilot(q.brand, q.app) == nil {
		return empty, false, nil
	}
	service, _, err := a.sharedTrust()
	if err != nil {
		return empty, false, err
	}
	return workspaceScope{service: service.ServiceID, module: "P4", app: q.app, brand: q.brand, report: grant.report}, true, nil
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
	var rows []serviceTaskWorkspace
	// Never load private payload, requests, nonces or credentials for monitoring.
	if err := db.Select("task_id, employee_id, task_key, employee_scope, revision, summary").Find(&rows).Error; err != nil {
		return nil, "", fail("DEPENDENCY_UNAVAILABLE", 503)
	}
	for _, row := range rows {
		if !validID(row.TaskID) || !validID(row.EmployeeID) || row.TaskKey != scope.key("task", row.TaskID) || row.EmployeeScope != scope.key("employee", row.EmployeeID) || q.employee != "" && q.employee != row.EmployeeID {
			continue
		}
		var binding serviceTaskBinding
		err := db.Take(&binding, "id = ?", bindingID(scope.service, row.TaskID)).Error
		var bound *serviceTaskBinding
		if err == nil {
			bound = &binding
		} else if !errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, "", fail("DEPENDENCY_UNAVAILABLE", 503)
		}
		item := a.projectReviewCollection(row, scope, bound)
		if registeredPilotPair(scope.brand, scope.app) && item.SourceState != "AVAILABLE" {
			continue
		}
		var ex Execution
		if item.BindingState == "BOUND" && binding.ExecutionID != "" {
			err := db.Take(&ex, "id = ?", binding.ExecutionID).Error
			if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
				return nil, "", fail("DEPENDENCY_UNAVAILABLE", 503)
			}
			if err == nil && scope.requiresShop() && !a.registeredExecutionAccount(ex) {
				continue
			}
			if err != nil || !binding.matchesExecution(ex) {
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
		if err := verifyReviewArchive(db, scope, &item); err != nil {
			return nil, "", fail("DEPENDENCY_UNAVAILABLE", 503)
		}
		if (scope.app == reviewProfiles["document"].ApplicationID || item.chromeExport || item.chromeCoupon) && item.executionID != "" {
			if item.chromeExport {
				if err := projectExportPickupExpiry(db, &ex); err != nil {
					return nil, "", fail("DEPENDENCY_UNAVAILABLE", 503)
				}
			}
			if _, err := a.reconcileDocumentReview(db, ex, &item); err != nil {
				return nil, "", fail("DEPENDENCY_UNAVAILABLE", 503)
			}
		}
		if q.state != "" && item.State != q.state || q.operation != "" && item.Operation != q.operation {
			continue
		}
		if q.from != nil || q.until != nil {
			if item.CreatedAt == nil || q.from != nil && item.CreatedAt.Before(*q.from) || q.until != nil && !item.CreatedAt.Before(*q.until) {
				continue
			}
		}
		items = append(items, item)
	}
	if err := requireAdmin(db, p); err != nil {
		return nil, "", err
	}
	if err := authorize(db, p, q.brand, "P4", q.app, "view"); err != nil {
		return nil, "", err
	}
	sort.Slice(items, func(i, j int) bool { return items[i].TaskID > items[j].TaskID })
	state := "AVAILABLE"
	if len(items) == 0 {
		state = "NO_DATA"
	}
	return items, state, nil
}
func reviewCollectionResponse(body any) Result {
	return Result{Status: http.StatusOK, Headers: map[string]string{"Cache-Control": "no-store"}, Body: body}
}
func (a *App) reviewCollections(db *gorm.DB, r *http.Request, p Principal) (any, error) {
	if r.URL.Query().Get("application_id") == reviewProfiles["primary"].ApplicationID {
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
	return reviewCollectionResponse(map[string]any{"source_state": state, "items": items, "next_cursor": next}), nil
}
func (a *App) reviewCollectionDetail(db *gorm.DB, r *http.Request, p Principal) (any, error) {
	if r.URL.Query().Get("application_id") == reviewProfiles["primary"].ApplicationID {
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
	states := map[string]int{}
	outcomes := map[string]int{"PASS": 0, "FAIL": 0, "UNKNOWN": 0}
	if q.app == reviewProfiles["document"].ApplicationID {
		outcomes["INCOMPLETE"] = 0
	}
	complete, incomplete, unknown, results, exceptions := 0, 0, 0, 0, 0
	archiveVerified, archivePending, archiveUnknown := 0, 0, 0
	for _, row := range rows {
		if row.FileArchive == nil {
			archiveUnknown++
		} else if row.FileArchive.State == "VERIFIED" {
			archiveVerified++
		} else {
			archivePending++
		}
		states[row.State]++
		outcomes[row.Outcome]++
		if row.ReviewResult != nil {
			results++
		}
		if row.Collection == nil || row.Collection.Complete == nil {
			unknown++
		} else if *row.Collection.Complete {
			complete++
		} else {
			incomplete++
		}
		if row.chromeExport && row.State == "EXPIRED" || row.Outcome == "FAIL" || row.Outcome == "INCOMPLETE" || row.ReviewResult != nil && row.Outcome == "UNKNOWN" || contains([]string{"FAILED", "INCOMPLETE", "AUTH_EXPIRED"}, row.State) || row.Collection != nil && contains([]string{"FAILED", "INCOMPLETE", "AUTH_EXPIRED"}, row.Collection.State) {
			exceptions++
		}
	}
	body := map[string]any{"source_state": state, "total": len(rows), "states": states, "outcomes": outcomes, "result_count": results, "collection_complete": complete, "collection_incomplete": incomplete, "collection_unknown": unknown, "exception_count": exceptions, "archive_verified": archiveVerified, "archive_pending": archivePending, "archive_unknown": archiveUnknown}
	if state == "NOT_CONNECTED" {
		for _, k := range []string{"total", "states", "outcomes", "result_count", "collection_complete", "collection_incomplete", "collection_unknown", "exception_count", "archive_verified", "archive_pending", "archive_unknown"} {
			body[k] = nil
		}
	}
	return reviewCollectionResponse(body), nil
}
