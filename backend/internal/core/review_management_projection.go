package core

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"sort"
	"time"

	"gorm.io/gorm"
)

const reviewManagementSource = "CORE_REVIEW_TASK_PROJECTION"

type reviewManagementScope struct {
	BrandID       string `json:"brand_id"`
	ModuleID      string `json:"module_id"`
	ApplicationID string `json:"application_id"`
}

type reviewManagementCoverage struct {
	State         string                  `json:"state"`
	CoveredScopes []reviewManagementScope `json:"covered_scopes"`
	MissingScope  bool                    `json:"missing_scope"`
	DateBasis     string                  `json:"date_basis"`
}

type reviewManagementCounts struct {
	businessOutcomeCounts
	Coverage reviewManagementCoverage `json:"coverage"`
}

type reviewManagementDomain struct {
	ModuleID string `json:"module_id"`
	reviewManagementCounts
	domainObservation
}

type reviewManagementBrand struct {
	BrandID string `json:"brand_id"`
	reviewManagementCounts
}

type reviewManagementFact struct {
	Scope      workspaceScope
	TaskID     string
	CreatedAt  time.Time
	FinishedAt *time.Time
	DurationMS *int64
	Outcome    string
	Pending    bool
	Public     map[string]any
}

func reviewManagementWindow(q url.Values) (time.Time, time.Time, error) {
	end, ee := time.ParseInLocation(time.DateOnly, q.Get("to"), auditShanghai)
	if ee != nil || end.Format(time.DateOnly) != q.Get("to") {
		return time.Time{}, time.Time{}, fail("VALIDATION_ERROR", 422)
	}
	// Execution timing has an existing all-time mode. Its optional lower bound
	// must not be replaced with a guessed start or a new ninety-day restriction.
	if !q.Has("from") {
		return time.Time{}, end.AddDate(0, 0, 1), nil
	}
	start, se := time.ParseInLocation(time.DateOnly, q.Get("from"), auditShanghai)
	if se != nil || start.Format(time.DateOnly) != q.Get("from") || end.Before(start) {
		return time.Time{}, time.Time{}, fail("VALIDATION_ERROR", 422)
	}
	return start, end.AddDate(0, 0, 1), nil
}

// Core's current dispatch facts override stale cached workspace states. This
// projection is shared by legacy and explicit-date reads; it changes no history.
func projectReviewExecutionState(out map[string]any, execution Execution) {
	// The scheduler cancels the execution when it blocks an unauthorized or expired plan.
	// Keep the reason already verified against the bound schedule in both read paths.
	if execution.State == "CANCELLED" && mapString(out, "schedule_status") == "BLOCKED" && mapString(out, "state") == "BLOCKED" {
		return
	}
	if mapString(execution.Envelope, "application_id") == reviewProfiles["primary"].ApplicationID {
		if execution.State == "CANCEL_REQUESTED" {
			out["state"] = "UNKNOWN"
			return
		}
		if execution.State == "FAILED" && execution.ClosureState == "RECEIVED" && execution.ErrorCode == recoveryIncomplete && validSHA256(execution.RecoveryRef) {
			out["state"] = "INCOMPLETE"
			return
		}
	}
	switch execution.State {
	case "OUTCOME_UNKNOWN":
		out["state"] = "UNKNOWN"
	case "EXECUTION_COMPLETED":
		if !contains([]string{"COMPLETED", "INCOMPLETE", "FAILED", "CANCELLED"}, mapString(out, "state")) {
			out["state"] = "UNKNOWN" // Execution completion alone proves no business result.
		}
	case "QUEUED", "CLAIMED", "RUNNING", "WAITING_FOR_USER", "AUTH_EXPIRED", "UPLOAD_PENDING", "VALIDATING", "FAILED", "CANCELLED":
		out["state"] = execution.State
	}
}

// This reads only the already approved public task projection. It does not
// execute a comparison, read a workbook or interpret merchant payloads.
func (a *App) projectReviewManagementTask(db *gorm.DB, scope workspaceScope, row serviceTaskWorkspace) (*reviewManagementFact, error) {
	trusted, err := trustedReviewCollectionRow(db, scope, row)
	if err != nil || !trusted {
		return nil, err
	}
	var binding serviceTaskBinding
	if err := db.Take(&binding, "id = ?", bindingID(scope.service, row.TaskID)).Error; err != nil {
		return nil, err
	}
	if binding.ExecutionID == "" {
		return nil, nil // No authoritative submission time, never guess one from JSON.
	}
	var execution Execution
	if err := db.Take(&execution, "id = ?", binding.ExecutionID).Error; err != nil {
		return nil, err
	}
	if execution.CreatedAt.IsZero() || execution.CreatedAt.After(now()) || !binding.matchesExecution(execution) || (execution.Kind != "EMPLOYEE_AGENT" && !(scope.app == reviewProfiles["primary"].ApplicationID && execution.Kind == browserReviewKind)) {
		return nil, nil
	}
	// Core105's registered acceptance tasks predate frozen source receipts.
	// Exact historical tuples remain synthetic after their execution approval
	// expires; this classification neither renews nor changes that approval.
	for _, approved := range a.Config.ReviewAcceptanceTasks {
		if scope.app == reviewProfiles["primary"].ApplicationID && approved.TaskID == row.TaskID && approved.ExecutionID == execution.ID &&
			approved.EmployeeID == row.EmployeeID && approved.BrandID == scope.brand {
			return nil, nil
		}
	}
	// Frozen source receipts survive the synthetic approval deadline. Inspect
	// both records: a submitted-but-not-started synthetic task must not become real.
	for _, source := range []struct{ key, scope string }{{execution.ID, reviewSourceApprovalScope}, {execution.ResourceID, reviewSourceReceiptScope}} {
		if source.key == "" {
			continue
		}
		proof, found, err := readReviewSourceRecord(db, source.scope, source.key)
		if err != nil {
			var damaged *APIError
			if errors.As(err, &damaged) && damaged.Code == "REVIEW_SESSION_SOURCE_UNCONFIRMED" {
				return nil, nil
			}
			return nil, err
		}
		if found {
			resource := execution.ResourceID
			if source.scope == reviewSourceApprovalScope {
				resource = ""
			}
			grant := reviewSessionGrant{EmployeeID: row.EmployeeID, BrandID: scope.brand, ApplicationID: scope.app,
				TaskID: row.TaskID, ExecutionID: execution.ID, ResourceID: resource}
			if !proof.matches(grant) || proof.Mode == reviewAcceptanceMode {
				return nil, nil
			}
		}
	}
	public, valid := reviewCollectionProjection(row, scope)
	if !valid {
		// A missing report does not erase a Core task, but an explicit foreign
		// identity in its summary is a scope contradiction, never another task.
		var stored map[string]any
		if len(row.Summary) <= workspaceSummaryLimit && json.Unmarshal([]byte(row.Summary), &stored) == nil {
			for key, expected := range map[string]string{"task_id": row.TaskID, "employee_id": row.EmployeeID, "brand_id": scope.brand, "application_id": scope.app} {
				if value, present := stored[key]; present && value != expected {
					return nil, nil
				}
			}
		}
		// An admitted, bound execution with a missing/damaged report is still a
		// task with an unknown result. Omitting it would manufacture success.
		public = map[string]any{"task_id": row.TaskID, "employee_id": row.EmployeeID, "brand_id": scope.brand,
			"application_id": scope.app, "module_id": "P4", "revision": row.Revision, "state": "UNKNOWN",
			"review_outcome": "UNKNOWN", "collection": publicReviewCollection(nil, false),
			"review_result": publicReviewResult(nil, false, "UNKNOWN")}
	}
	if valid {
		var stored map[string]any
		if json.Unmarshal([]byte(row.Summary), &stored) == nil {
			validSchedule, err := projectReviewSchedule(db, public, stored, row, binding, scope)
			if err != nil {
				return nil, err
			}
			if !validSchedule {
				public["state"] = "UNKNOWN"
			}
		}
	}
	source, err := reviewExecutionSource(db, binding, row, scope)
	if err != nil {
		return nil, err
	}
	public["execution_source"] = source
	if execution.Kind == browserReviewKind {
		var stored map[string]any
		if !valid || json.Unmarshal([]byte(row.Summary), &stored) != nil || stored["execution_device"] != "browser" || mapString(execution.Envelope, "task_type") != browserReviewType {
			return nil, nil
		}
		if public["schedule_id"] == nil && !projectBrowserReviewState(public, stored, binding, execution) {
			return nil, nil
		}
	} else {
		projectReviewExecutionState(public, execution)
	}
	fact := &reviewManagementFact{Scope: scope, TaskID: row.TaskID, CreatedAt: execution.CreatedAt, Outcome: "UNKNOWN", Public: public}
	collection, _ := public["collection"].(map[string]any)
	if collection["source_state"] == "AVAILABLE" && contains([]string{"COMPLETED", "INCOMPLETE", "FAILED", "UNKNOWN"}, mapString(collection, "state")) {
		finish, finishErr := time.Parse(time.RFC3339Nano, mapString(collection, "finished_at"))
		if finishErr == nil && !finish.Before(execution.CreatedAt) && !finish.After(now()) {
			fact.FinishedAt = &finish
			start, startErr := time.Parse(time.RFC3339Nano, mapString(collection, "started_at"))
			if startErr == nil && !start.Before(execution.CreatedAt) && !finish.Before(start) {
				elapsed := finish.Sub(start).Milliseconds()
				if elapsed >= 0 && elapsed <= maxTimingMilliseconds {
					fact.DurationMS = &elapsed
				}
			}
		}
	}
	result, _ := public["review_result"].(map[string]any)
	if result["source_state"] == "AVAILABLE" && result["complete"] == true && contains([]string{"PASS", "FAIL"}, mapString(result, "outcome")) {
		fact.Outcome = mapString(result, "outcome")
	}
	if fact.Outcome == "UNKNOWN" {
		// Use the current Core lifecycle, including scheduled, upload/validation
		// and cancellation cleanup phases. A stale P4 state cannot turn these
		// into terminal uncertainty, or turn OUTCOME_UNKNOWN back into pending.
		fact.Pending = contains([]string{"SCHEDULED", "QUEUED", "DISPATCHED", "CLAIMED", "RUNNING", "WAITING_FOR_USER", "AUTH_EXPIRED", "UPLOAD_PENDING", "VALIDATING", "CANCEL_REQUESTED", "CLEANUP_PENDING"}, execution.State)
	}
	public["review_outcome"] = fact.Outcome
	public["execution_id"] = execution.ID
	public["task_created_at"] = execution.CreatedAt.UTC().Format(time.RFC3339Nano)
	return fact, nil
}

func reviewManagementInWindow(fact reviewManagementFact, basis string, start, until time.Time) bool {
	stamp := &fact.CreatedAt
	if basis == "business_completed" {
		stamp = fact.FinishedAt
	}
	return stamp != nil && !stamp.Before(start) && stamp.Before(until)
}

func (a *App) readReviewManagementFacts(db *gorm.DB, p Principal, q url.Values, basis string) ([]reviewManagementFact, reviewManagementCoverage, error) {
	coverage := reviewManagementCoverage{State: "NOT_CONNECTED", CoveredScopes: []reviewManagementScope{}, MissingScope: true, DateBasis: basis}
	start, until, err := reviewManagementWindow(q)
	if err != nil {
		return nil, coverage, err
	}
	if module := q.Get("module_id"); module != "" && module != "P4" {
		return nil, coverage, nil
	}
	if app := q.Get("application_id"); app != "" && app != reviewProfiles["primary"].ApplicationID {
		return nil, coverage, nil
	}
	brands := q["brand_id"]
	if len(brands) == 0 {
		brands = []string{reviewProfiles["primary"].BrandID, reviewProfiles["partner"].BrandID}
	}
	facts := []reviewManagementFact{}
	seen := map[string]bool{}
	unattributedCompletion := false
	for _, brand := range brands {
		if brand != reviewProfiles["primary"].BrandID && brand != reviewProfiles["partner"].BrandID {
			continue
		}
		key := taskWorkspaceScopeKey{"P4", reviewProfiles["primary"].ApplicationID, brand}
		if _, ok := a.taskWorkspaceGrants[key]; !ok || a.Config.SharedWorkload == nil {
			continue
		}
		scope, err := a.pairedReviewCollectionScope(db, p, pairedReviewCollectionQuery{brand: brand, application: reviewProfiles["primary"].ApplicationID}, true)
		if err != nil {
			return nil, coverage, err
		}
		coverage.CoveredScopes = append(coverage.CoveredScopes, reviewManagementScope{brand, "P4", reviewProfiles["primary"].ApplicationID})
		bindings := db.Model(&serviceTaskBinding{}).Select("task_id").Where("service_id = ? AND brand_id = ? AND module_id = ? AND application_id = ? AND revoked = ?", scope.service, brand, "P4", scope.app, false)
		after := int64(0)
		for {
			var rows []serviceTaskWorkspace
			if err := db.Select("sequence_id,task_key,employee_scope,task_id,employee_id,revision,summary").Where("task_id IN (?) AND sequence_id > ?", bindings, after).Order("sequence_id ASC").Limit(128).Find(&rows).Error; err != nil {
				return nil, coverage, err
			}
			for _, row := range rows {
				after = row.SequenceID
				fact, err := a.projectReviewManagementTask(db, scope, row)
				if err != nil {
					return nil, coverage, err
				}
				if fact != nil && basis == "business_completed" && fact.FinishedAt == nil && !fact.Pending {
					unattributedCompletion = true
				}
				if fact == nil || !reviewManagementInWindow(*fact, basis, start, until) || seen[row.TaskKey] {
					continue
				}
				seen[row.TaskKey] = true
				facts = append(facts, *fact)
			}
			if len(rows) < 128 {
				break
			}
		}
	}
	if len(coverage.CoveredScopes) > 0 {
		coverage.State = "PARTIAL"
		// An explicit app identifies this provider's entire business domain. An
		// omitted app still means all apps, including unconnected domains.
		if q.Get("application_id") == reviewProfiles["primary"].ApplicationID && len(coverage.CoveredScopes) == len(brands) && !unattributedCompletion {
			coverage.State, coverage.MissingScope = "FULL", false
		}
	}
	if err := requireAdmin(db, p); err != nil {
		return nil, coverage, err
	}
	return facts, coverage, nil
}

func reviewManagementCount(facts []reviewManagementFact, coverage reviewManagementCoverage) reviewManagementCounts {
	out := reviewManagementCounts{businessOutcomeCounts: businessOutcomeCounts{State: "NOT_CONNECTED"}, Coverage: coverage}
	if coverage.State == "NOT_CONNECTED" {
		return out
	}
	total, passed, failed, pending, unknown := int64(len(facts)), int64(0), int64(0), int64(0), int64(0)
	for _, fact := range facts {
		switch {
		case fact.Outcome == "PASS":
			passed++
		case fact.Outcome == "FAIL":
			failed++
		case fact.Pending:
			pending++
		default:
			unknown++
		}
	}
	terminal := passed + failed
	state := "AVAILABLE"
	if coverage.MissingScope {
		state = "PARTIAL"
	}
	out.businessOutcomeCounts = businessOutcomeCounts{State: state, Total: &total, Completed: &passed, Pending: &pending, Failed: &failed, Unknown: &unknown, ConfirmedTerminalCount: &terminal}
	return out
}

func nativeReviewBody(q url.Values, coverage reviewManagementCoverage) map[string]any {
	return map[string]any{"source": reviewManagementSource, "from": q.Get("from"), "to": q.Get("to"), "brand_id": q.Get("brand_id"),
		"application_id": q.Get("application_id"), "module_id": q.Get("module_id"), "date_basis": coverage.DateBasis, "coverage": coverage}
}

func nativeReviewResult(body any) Result {
	return Result{Status: http.StatusOK, Headers: map[string]string{"Cache-Control": "no-store"}, Body: body}
}

func (a *App) nativeBusinessOutcomes(db *gorm.DB, p Principal, q url.Values) (any, error) {
	facts, coverage, err := a.readReviewManagementFacts(db, p, q, "task_created")
	if err != nil {
		return nil, err
	}
	body := nativeReviewBody(q, coverage)
	body["totals"] = reviewManagementCount(facts, coverage)
	domains := []reviewManagementDomain{}
	for _, module := range []string{"P1", "P2", "P3", "P4"} {
		c := coverage
		if module != "P4" {
			c = reviewManagementCoverage{State: "NOT_CONNECTED", CoveredScopes: []reviewManagementScope{}, MissingScope: true, DateBasis: "task_created"}
		}
		domains = append(domains, reviewManagementDomain{module, reviewManagementCount(facts, c), emptyDomainObservation("NOT_CONNECTED")})
	}
	body["domains"] = domains
	return nativeReviewResult(body), nil
}

func (a *App) nativeBrandBusinessOutcomes(db *gorm.DB, p Principal, q url.Values, brands []string) (any, error) {
	items := []reviewManagementBrand{}
	for _, brand := range brands {
		selected := url.Values{}
		for key, values := range q {
			selected[key] = append([]string(nil), values...)
		}
		selected.Set("brand_id", brand)
		facts, coverage, err := a.readReviewManagementFacts(db, p, selected, "task_created")
		if err != nil {
			return nil, err
		}
		items = append(items, reviewManagementBrand{brand, reviewManagementCount(facts, coverage)})
	}
	return nativeReviewResult(map[string]any{"source": reviewManagementSource, "from": q.Get("from"), "to": q.Get("to"), "application_id": q.Get("application_id"), "date_basis": "task_created", "items": items}), nil
}

func (a *App) nativeBusinessOutcomeTrend(db *gorm.DB, p Principal, q url.Values) (any, error) {
	facts, coverage, err := a.readReviewManagementFacts(db, p, q, "business_completed")
	if err != nil {
		return nil, err
	}
	start, until, _ := reviewManagementWindow(q)
	items := []dailyOutcome{}
	for day := start; day.Before(until); day = day.AddDate(0, 0, 1) {
		date := day.Format(time.DateOnly)
		selected := []reviewManagementFact{}
		for _, fact := range facts {
			if fact.FinishedAt.In(auditShanghai).Format(time.DateOnly) == date {
				selected = append(selected, fact)
			}
		}
		counts := reviewManagementCount(selected, coverage)
		state := "NOT_CONNECTED"
		if coverage.State != "NOT_CONNECTED" {
			state = "AVAILABLE"
		}
		items = append(items, dailyOutcome{Date: date, State: state, Completed: counts.Completed, Failed: counts.Failed, Unknown: counts.Unknown})
	}
	body := nativeReviewBody(q, coverage)
	body["items"] = items
	return nativeReviewResult(body), nil
}

func (a *App) nativeBusinessExceptions(db *gorm.DB, p Principal, q url.Values) (any, error) {
	facts, coverage, err := a.readReviewManagementFacts(db, p, q, "task_created")
	if err != nil {
		return nil, err
	}
	items := []map[string]string{}
	for _, fact := range facts {
		if fact.Outcome == "PASS" || fact.Pending {
			continue
		}
		kind := "UNKNOWN"
		if fact.Outcome == "FAIL" {
			kind = "FAILED"
		}
		observed := now() // Current unknown facts have no invented historical failure timestamp.
		if fact.FinishedAt != nil {
			observed = *fact.FinishedAt
		}
		items = append(items, map[string]string{"exception_id": digest([]string{reviewManagementSource, fact.Scope.brand, fact.Scope.app, fact.TaskID}),
			"brand_id": fact.Scope.brand, "application_id": fact.Scope.app, "module_id": "P4", "task_ref": fact.TaskID,
			"kind": kind, "status": "OPEN", "observed_at": observed.UTC().Format(time.RFC3339Nano)})
	}
	sort.Slice(items, func(i, j int) bool {
		if items[i]["observed_at"] != items[j]["observed_at"] {
			return items[i]["observed_at"] > items[j]["observed_at"]
		}
		return items[i]["exception_id"] < items[j]["exception_id"]
	})
	counts := reviewManagementCount(facts, coverage)
	snapshot := emptyExceptionSnapshot("NOT_CONNECTED")
	if coverage.State != "NOT_CONNECTED" {
		total := int64(len(items))
		if len(items) > maxExceptionItems {
			items = items[:maxExceptionItems]
		}
		snapshot = exceptionSnapshot{State: "AVAILABLE", Total: &total, Items: items, Attention: exceptionAttention{UnknownResults: counts.Unknown}}
	}
	body := nativeReviewBody(q, coverage)
	body["state"], body["total"], body["items"], body["attention_counts"] = snapshot.State, snapshot.Total, snapshot.Items, snapshot.Attention
	return nativeReviewResult(body), nil
}

func (a *App) nativeExecutionTiming(db *gorm.DB, p Principal, q url.Values) (any, error) {
	facts, coverage, err := a.readReviewManagementFacts(db, p, q, "task_created")
	if err != nil {
		return nil, err
	}
	var measured measuredAverage
	for _, fact := range facts {
		if fact.DurationMS == nil || fact.FinishedAt == nil {
			continue
		}
		value, _ := json.Marshal(fact.DurationMS)
		finish, _ := json.Marshal(fact.FinishedAt)
		measured.add(value, finish, nil, now().Add(time.Nanosecond))
	}
	state := "NOT_CONNECTED"
	if coverage.State != "NOT_CONNECTED" {
		state = "NO_DATA"
		if measured.count > 0 {
			state = "AVAILABLE"
		}
	}
	start, until, _ := reviewManagementWindow(q)
	var humanFrom *time.Time
	if q.Has("from") {
		humanFrom = &start
	}
	body := nativeReviewBody(q, coverage)
	body["timing_state"], body["execution_count"], body["execution_avg_ms"], body["execution_total_ms"] = state, measured.count, measured.average(), measured.total()
	body["delivery_count"], body["delivery_avg_ms"] = int64(0), nil
	body["human_effort"] = emptyHumanEffort("NOT_CONNECTED")
	if q.Get("application_id") == "" {
		// The existing manual-effort source has no application dimension. Do not
		// relabel an all-application baseline as an exact review-app measurement.
		body["human_effort"] = a.humanEffort(db, humanFrom, until.AddDate(0, 0, -1), q.Get("brand_id"), q.Get("module_id"))
	}
	return nativeReviewResult(body), nil
}
