package core

import (
	"encoding/json"
	"fmt"
	"net/url"
	"strings"
	"testing"
	"time"
)

func managementReviewFact(t *testing.T, a *App, brand, task, outcome, executionState string, created, finished time.Time) serviceTaskWorkspace {
	t.Helper()
	row := reviewCollectionRow(t, a, brand, task, "user")
	ex := Execution{ID: "ex-" + task, EmployeeID: "user", BrandID: brand, SourceApplication: "ops-p4-review", Kind: "EMPLOYEE_AGENT",
		State: executionState, CreatedAt: created, Envelope: map[string]any{"task_id": task, "application_id": "p4-paired-review"}}
	if err := a.DB.Create(&ex).Error; err != nil {
		t.Fatal(err)
	}
	if err := a.DB.Model(&serviceTaskBinding{}).Where("task_id = ?", task).Update("execution_id", ex.ID).Error; err != nil {
		t.Fatal(err)
	}
	summary := map[string]any{"task_id": task, "employee_id": "user", "brand_id": brand, "application_id": "p4-paired-review",
		"state": "QUEUED", "review_outcome": "UNKNOWN", "raw_token": "must-stay-private"}
	if outcome != "" {
		collection := collectionSchemaValue(t, collectionSchemaFixture)
		collection["state"], collection["phase"] = "COMPLETED", "ARCHIVE"
		collection["started_at"], collection["finished_at"], collection["updated_at"] = finished.Add(-33*time.Second).Format(time.RFC3339Nano), finished.Format(time.RFC3339Nano), finished.Format(time.RFC3339Nano)
		collection["products"] = map[string]any{"records": 350, "total": 350, "pages": 2, "complete": true}
		collection["activities"] = map[string]any{"records": 0, "total": 0, "details_read": 0, "details_total": 0, "complete": true}
		summary["collection"], summary["state"], summary["review_outcome"] = collection, "COMPLETED", outcome
		name := "public_review_result_v1.json"
		if outcome == "PASS" {
			name = "public_review_result_pass_v1.json"
		}
		summary["review_result"] = resultFixtureFile(t, name)
	}
	encoded, _ := json.Marshal(summary)
	row.Summary = workspaceJSON(encoded)
	if err := a.DB.Model(&serviceTaskWorkspace{}).Where("task_key = ?", row.TaskKey).Update("summary", row.Summary).Error; err != nil {
		t.Fatal(err)
	}
	return row
}

func nativeReviewQuery(day, brand, basis string) string {
	q := url.Values{"from": {day}, "to": {day}, "date_basis": {basis}}
	if brand != "" {
		q.Set("brand_id", brand)
		q.Set("application_id", "p4-paired-review")
	}
	return q.Encode()
}

func TestNativeReviewManagementIncludesInterruptedUnknownAndMatchesList(t *testing.T) {
	a := reviewCollectionFixture(t)
	created := now().Add(-5 * time.Minute)
	finished := created.Add(time.Minute)
	managementReviewFact(t, a, "22222222222222222222222222222222", "passed", "PASS", "EXECUTION_COMPLETED", created, finished)
	managementReviewFact(t, a, "22222222222222222222222222222222", "mismatch", "FAIL", "EXECUTION_COMPLETED", created, finished)
	managementReviewFact(t, a, "22222222222222222222222222222222", "interrupted", "", "OUTCOME_UNKNOWN", created, time.Time{})
	day := created.In(auditShanghai).Format(time.DateOnly)
	query := nativeReviewQuery(day, "22222222222222222222222222222222", "task_created")
	result := mgRequest(t, a, "GET", "/admin/business-outcomes?"+query, "admin", "", nil, 200)
	counts := result["totals"].(map[string]any)
	for key, want := range map[string]float64{"total": 3, "completed": 1, "failed": 1, "unknown": 1, "pending": 0, "confirmed_terminal_count": 2} {
		if counts[key] != want {
			t.Fatalf("%s: %v", key, result)
		}
	}
	if counts["state"] != "AVAILABLE" || counts["coverage"].(map[string]any)["state"] != "FULL" || result["source"] != reviewManagementSource {
		t.Fatal(result)
	}
	list := mgRequest(t, a, "GET", "/admin/review-collections?"+query, "admin", "", nil, 200)
	items := mrItems(t, list)
	if len(items) != 3 {
		t.Fatal(list)
	}
	for _, item := range items {
		if item["task_id"] == "interrupted" && (item["state"] != "UNKNOWN" || item["review_outcome"] != "UNKNOWN") {
			t.Fatal(item)
		}
	}
	encoded, _ := json.Marshal(result)
	if strings.Contains(string(encoded), "must-stay-private") || strings.Contains(string(encoded), "raw_token") {
		t.Fatal(string(encoded))
	}
	brand := mgRequest(t, a, "GET", "/admin/brand-business-outcomes?"+query, "admin", "", nil, 200)
	if row := mrItems(t, brand)[0]; row["total"] != counts["total"] || row["unknown"] != counts["unknown"] {
		t.Fatal(brand)
	}
	exceptions := mgRequest(t, a, "GET", "/admin/business-exceptions?"+query, "admin", "", nil, 200)
	if exceptions["total"] != float64(2) || exceptions["attention_counts"].(map[string]any)["unknown_results"] != float64(1) {
		t.Fatal(exceptions)
	}
	for _, item := range mrItems(t, exceptions) {
		if _, ok := item["task_ref"].(string); !ok || item["task_id"] != nil {
			t.Fatal(item)
		}
	}
	// Date basis changes filtering, never the current state of the same task.
	for _, basis := range []string{"", "task_created", "business_completed"} {
		path := reviewCollectionPath(true, "22222222222222222222222222222222", "interrupted")
		if basis != "" {
			path += "&date_basis=" + basis
		}
		item := mgRequest(t, a, "GET", path, "admin", "", nil, 200)
		if item["state"] != "UNKNOWN" || item["review_outcome"] != "UNKNOWN" {
			t.Fatal(item)
		}
	}
	trendQuery := nativeReviewQuery(day, "22222222222222222222222222222222", "business_completed")
	trend := mgRequest(t, a, "GET", "/admin/business-outcome-trend?"+trendQuery, "admin", "", nil, 200)
	if trend["coverage"].(map[string]any)["state"] != "PARTIAL" || mrItems(t, trend)[0]["unknown"] != float64(0) {
		t.Fatal("未完成时间不能猜成今天", trend)
	}
	mgRequest(t, a, "GET", "/admin/business-outcomes?"+query, "user", "", nil, 403)
	mgRequest(t, a, "GET", "/admin/business-outcomes?"+query, "", "", nil, 401)
}

func TestNativeReviewManagementCoverageIsolationAndNoViewDoubleCount(t *testing.T) {
	a := reviewCollectionFixture(t)
	at := now().Add(-time.Hour)
	managementReviewFact(t, a, "11111111111111111111111111111111", "primary", "PASS", "EXECUTION_COMPLETED", at, at.Add(time.Minute))
	managementReviewFact(t, a, "22222222222222222222222222222222", "partner", "FAIL", "EXECUTION_COMPLETED", at, at.Add(time.Minute))
	day := at.In(auditShanghai).Format(time.DateOnly)
	// SQLite has no production views. Native requests must never touch them.
	a.Config.BusinessOutcomesView, a.Config.BusinessOutcomeTrendView, a.Config.BusinessExceptionsView = true, true, true
	query := nativeReviewQuery(day, "", "task_created")
	out := mgRequest(t, a, "GET", "/admin/business-outcomes?"+query, "admin", "", nil, 200)
	if c := out["totals"].(map[string]any); c["state"] != "PARTIAL" || c["total"] != float64(2) || c["coverage"].(map[string]any)["missing_scope"] != true {
		t.Fatal(out)
	}
	for _, value := range out["domains"].([]any) {
		domain := value.(map[string]any)
		if domain["module_id"] != "P4" && (domain["state"] != "NOT_CONNECTED" || domain["total"] != nil) {
			t.Fatal(domain)
		}
	}
	for _, suffix := range []string{"&brand_id=other&application_id=" + "p4-paired-review", "&application_id=other"} {
		out := mgRequest(t, a, "GET", "/admin/business-outcomes?"+query+suffix, "admin", "", nil, 200)
		if c := out["totals"].(map[string]any); c["state"] != "NOT_CONNECTED" || c["total"] != nil {
			t.Fatal(out)
		}
	}
	// Old requests keep their old view path and default date meaning.
	a.Config.BusinessOutcomesView = false
	legacy := mgRequest(t, a, "GET", "/admin/business-outcomes?from="+day+"&to="+day, "admin", "", nil, 200)
	if legacy["totals"].(map[string]any)["state"] != "NOT_CONNECTED" {
		t.Fatal(legacy)
	}
}

func TestNativeReviewManagementCompletionDayTimingAndDrilldown(t *testing.T) {
	a := reviewCollectionFixture(t)
	today := now().In(auditShanghai)
	finish := time.Date(today.Year(), today.Month(), today.Day(), 0, 1, 0, 0, auditShanghai)
	created := finish.Add(-2 * time.Minute)
	managementReviewFact(t, a, "11111111111111111111111111111111", "cross-midnight", "PASS", "EXECUTION_COMPLETED", created, finish)
	day := finish.Format(time.DateOnly)
	completedQuery := nativeReviewQuery(day, "11111111111111111111111111111111", "business_completed")
	trend := mgRequest(t, a, "GET", "/admin/business-outcome-trend?"+completedQuery, "admin", "", nil, 200)
	if row := mrItems(t, trend)[0]; row["completed"] != float64(1) || row["state"] != "AVAILABLE" || trend["date_basis"] != "business_completed" {
		t.Fatal(trend)
	}
	list := mgRequest(t, a, "GET", "/admin/review-collections?"+completedQuery, "admin", "", nil, 200)
	if len(mrItems(t, list)) != 1 {
		t.Fatal(list)
	}
	createdQuery := nativeReviewQuery(day, "11111111111111111111111111111111", "task_created")
	out := mgRequest(t, a, "GET", "/admin/business-outcomes?"+createdQuery, "admin", "", nil, 200)
	if out["totals"].(map[string]any)["total"] != float64(0) {
		t.Fatal(out)
	}
	timing := mgRequest(t, a, "GET", "/admin/execution-timing?"+nativeReviewQuery(created.In(auditShanghai).Format(time.DateOnly), "11111111111111111111111111111111", "task_created"), "admin", "", nil, 200)
	if timing["execution_count"] != float64(1) || timing["execution_avg_ms"] != float64(33000) || timing["execution_total_ms"] != float64(33000) || timing["delivery_avg_ms"] != nil || timing["human_effort"].(map[string]any)["state"] != "NOT_CONNECTED" {
		t.Fatal(timing)
	}
	for _, path := range []string{"/admin/business-outcomes?" + completedQuery, "/admin/business-exceptions?" + completedQuery, "/admin/execution-timing?" + completedQuery, "/admin/business-outcome-trend?" + createdQuery} {
		mgRequest(t, a, "GET", path, "admin", "", nil, 422)
	}
}

func TestNativeReviewManagementExcludesSyntheticAndUntrustedBindings(t *testing.T) {
	a := reviewCollectionFixture(t)
	at := now().Add(-time.Hour)
	managementReviewFact(t, a, "11111111111111111111111111111111", "real", "PASS", "EXECUTION_COMPLETED", at, at.Add(time.Minute))
	managementReviewFact(t, a, "11111111111111111111111111111111", "synthetic", "PASS", "EXECUTION_COMPLETED", at, at.Add(time.Minute))
	managementReviewFact(t, a, "11111111111111111111111111111111", "revoked", "PASS", "EXECUTION_COMPLETED", at, at.Add(time.Minute))
	managementReviewFact(t, a, "11111111111111111111111111111111", "forged", "PASS", "EXECUTION_COMPLETED", at, at.Add(time.Minute))
	if err := a.DB.Model(&serviceTaskBinding{}).Where("task_id = ?", "revoked").Update("revoked", true).Error; err != nil {
		t.Fatal(err)
	}
	if err := a.DB.Model(&serviceTaskBinding{}).Where("task_id = ?", "forged").Update("employee_id", "admin").Error; err != nil {
		t.Fatal(err)
	}
	grant := reviewSessionGrant{EmployeeID: "user", BrandID: "11111111111111111111111111111111", ApplicationID: "p4-paired-review", TaskID: "synthetic", ExecutionID: "ex-synthetic"}
	proof := reviewSourceReceipt{Version: 1, EmployeeID: grant.EmployeeID, BrandID: grant.BrandID,
		ApplicationID: grant.ApplicationID, TaskID: grant.TaskID, ExecutionID: grant.ExecutionID,
		ResourceID: grant.ResourceID, Mode: reviewAcceptanceMode, DatasetID: reviewAcceptanceDataset, StandardSHA256: strings.Repeat("a", 64)}
	encoded, _ := json.Marshal(proof)
	if err := a.DB.Create(&IdempotencyRecord{KeyHash: reviewSourceKeyFor(reviewSourceApprovalScope, grant.ExecutionID), RequestHash: digest(proof), Response: string(encoded)}).Error; err != nil {
		t.Fatal(err)
	}
	query := nativeReviewQuery(at.In(auditShanghai).Format(time.DateOnly), "11111111111111111111111111111111", "task_created")
	out := mgRequest(t, a, "GET", "/admin/business-outcomes?"+query, "admin", "", nil, 200)
	if out["totals"].(map[string]any)["total"] != float64(1) {
		t.Fatal(out)
	}
	if list := mgRequest(t, a, "GET", "/admin/review-collections?"+query, "admin", "", nil, 200); len(mrItems(t, list)) != 1 {
		t.Fatal(list)
	}
}

func TestNativeReviewManagementScansBeyondOnePageAndBindsDateBasis(t *testing.T) {
	a := reviewCollectionFixture(t)
	at := now().Add(-time.Hour)
	for index := range 130 {
		managementReviewFact(t, a, "22222222222222222222222222222222", fmt.Sprintf("task-%03d", index), "", "OUTCOME_UNKNOWN", at, time.Time{})
	}
	query := nativeReviewQuery(at.In(auditShanghai).Format(time.DateOnly), "22222222222222222222222222222222", "task_created")
	out := mgRequest(t, a, "GET", "/admin/business-outcomes?"+query, "admin", "", nil, 200)
	if counts := out["totals"].(map[string]any); counts["total"] != float64(130) || counts["unknown"] != float64(130) || counts["pending"] != float64(0) {
		t.Fatal(out)
	}
	path := "/admin/review-collections?" + query + "&limit=1"
	first := mgRequest(t, a, "GET", path, "admin", "", nil, 200)
	cursor := first["next_cursor"].(string)
	changed := strings.Replace(path, "task_created", "business_completed", 1) + "&cursor=" + url.QueryEscape(cursor)
	mgRequest(t, a, "GET", changed, "admin", "", nil, 422)
	second := mgRequest(t, a, "GET", path+"&cursor="+url.QueryEscape(cursor), "admin", "", nil, 200)
	if mrItems(t, first)[0]["task_id"] == mrItems(t, second)[0]["task_id"] {
		t.Fatal(second)
	}
}

func TestNativeReviewManagementAllTimeAndDamagedResultsStayHonest(t *testing.T) {
	a := reviewCollectionFixture(t)
	at := now().AddDate(0, 0, -120)
	managementReviewFact(t, a, "11111111111111111111111111111111", "old-pass", "PASS", "EXECUTION_COMPLETED", at, at.Add(time.Minute))
	broken := managementReviewFact(t, a, "11111111111111111111111111111111", "broken", "PASS", "EXECUTION_COMPLETED", at, at.Add(time.Minute))
	if err := a.DB.Model(&serviceTaskWorkspace{}).Where("task_key = ?", broken.TaskKey).Update("summary", "{}").Error; err != nil {
		t.Fatal(err)
	}
	to := now().In(auditShanghai).Format(time.DateOnly)
	query := "to=" + to + "&brand_id=" + "11111111111111111111111111111111" + "&application_id=" + "p4-paired-review" + "&date_basis=task_created"
	timing := mgRequest(t, a, "GET", "/admin/execution-timing?"+query, "admin", "", nil, 200)
	if timing["from"] != "" || timing["execution_count"] != float64(1) || timing["execution_avg_ms"] != float64(33000) {
		t.Fatal(timing)
	}
	query += "&from=" + at.In(auditShanghai).Format(time.DateOnly)
	out := mgRequest(t, a, "GET", "/admin/business-outcomes?"+query, "admin", "", nil, 200)
	if counts := out["totals"].(map[string]any); counts["total"] != float64(2) || counts["completed"] != float64(1) || counts["unknown"] != float64(1) {
		t.Fatal(out)
	}
	list := mgRequest(t, a, "GET", "/admin/review-collections?"+query, "admin", "", nil, 200)
	if len(mrItems(t, list)) != 2 {
		t.Fatal(list)
	}
	// A complete business report and a measured machine interval are independent:
	// a future timestamp must never become an apparently fast valid sample.
	managementReviewFact(t, a, "11111111111111111111111111111111", "future-clock", "PASS", "EXECUTION_COMPLETED", at, now().Add(time.Hour))
	timing = mgRequest(t, a, "GET", "/admin/execution-timing?"+query, "admin", "", nil, 200)
	if timing["execution_count"] != float64(1) || timing["execution_avg_ms"] != float64(33000) {
		t.Fatal(timing)
	}
}

func TestReviewProjectionPreservesBlockedSchedule(t *testing.T) {
	for _, tc := range []struct{ plan, projected, want string }{
		{"BLOCKED", "BLOCKED", "BLOCKED"},
		{"CANCELLED", "CANCELLED", "CANCELLED"},
		{"DISPATCHED", "QUEUED", "CANCELLED"},
		{"", "BLOCKED", "CANCELLED"},
	} {
		out := map[string]any{"schedule_status": tc.plan, "state": tc.projected}
		projectReviewExecutionState(out, Execution{State: "CANCELLED"})
		if out["state"] != tc.want {
			t.Fatalf("plan %q, projected %q: got %q, want %q", tc.plan, tc.projected, out["state"], tc.want)
		}
	}
}

func TestNativeReviewManagementCurrentLifecyclePendingAndTerminalUnknown(t *testing.T) {
	for _, state := range []string{"SCHEDULED", "QUEUED", "CLAIMED", "RUNNING", "WAITING_FOR_USER", "AUTH_EXPIRED", "UPLOAD_PENDING", "VALIDATING", "CANCEL_REQUESTED", "CLEANUP_PENDING", "OUTCOME_UNKNOWN", "EXECUTION_COMPLETED", "FAILED", "CANCELLED"} {
		t.Run(state, func(t *testing.T) {
			a := reviewCollectionFixture(t)
			at := now().Add(-time.Hour)
			managementReviewFact(t, a, "11111111111111111111111111111111", "lifecycle", "", state, at, time.Time{})
			query := nativeReviewQuery(at.In(auditShanghai).Format(time.DateOnly), "11111111111111111111111111111111", "task_created")
			out := mgRequest(t, a, "GET", "/admin/business-outcomes?"+query, "admin", "", nil, 200)
			counts := out["totals"].(map[string]any)
			pending, unknown := float64(1), float64(0)
			if contains([]string{"OUTCOME_UNKNOWN", "EXECUTION_COMPLETED", "FAILED", "CANCELLED"}, state) {
				pending, unknown = 0, 1
			}
			if counts["pending"] != pending || counts["unknown"] != unknown || counts["total"] != float64(1) {
				t.Fatal(counts)
			}
			exceptions := mgRequest(t, a, "GET", "/admin/business-exceptions?"+query, "admin", "", nil, 200)
			if exceptions["total"] != unknown {
				t.Fatal(exceptions)
			}
		})
	}
	t.Run("complete-business-result-is-not-pending", func(t *testing.T) {
		a := reviewCollectionFixture(t)
		at := now().Add(-time.Hour)
		managementReviewFact(t, a, "11111111111111111111111111111111", "complete-result", "PASS", "UPLOAD_PENDING", at, at.Add(time.Minute))
		query := nativeReviewQuery(at.In(auditShanghai).Format(time.DateOnly), "11111111111111111111111111111111", "task_created")
		out := mgRequest(t, a, "GET", "/admin/business-outcomes?"+query, "admin", "", nil, 200)
		counts := out["totals"].(map[string]any)
		if counts["completed"] != float64(1) || counts["pending"] != float64(0) || counts["unknown"] != float64(0) {
			t.Fatal(counts)
		}
	})
}

func TestNativeReviewManagementDamagedSummaryAllDetailBasesAndLegacyDate(t *testing.T) {
	for _, summary := range []string{"[]", "null", "not-json"} {
		t.Run(summary, func(t *testing.T) {
			a := reviewCollectionFixture(t)
			at := now().Add(-time.Hour)
			row := managementReviewFact(t, a, "11111111111111111111111111111111", "damaged-shape", "", "OUTCOME_UNKNOWN", at, time.Time{})
			if err := a.DB.Model(&serviceTaskWorkspace{}).Where("task_key = ?", row.TaskKey).Update("summary", summary).Error; err != nil {
				t.Fatal(err)
			}
			for _, admin := range []bool{true, false} {
				actor := "user"
				if admin {
					actor = "admin"
				}
				for _, basis := range []string{"", "task_created", "business_completed"} {
					path := reviewCollectionPath(admin, "11111111111111111111111111111111", row.TaskID)
					if basis != "" {
						path += "&date_basis=" + basis
					}
					item := mgRequest(t, a, "GET", path, actor, "", nil, 200)
					if item["state"] != "UNKNOWN" || item["review_outcome"] != "UNKNOWN" {
						t.Fatal(item)
					}
				}
			}
			day := at.In(auditShanghai).Format(time.DateOnly)
			legacy := reviewCollectionPath(true, "11111111111111111111111111111111", "")
			if items := mrItems(t, mgRequest(t, a, "GET", legacy, "admin", "", nil, 200)); len(items) != 1 {
				t.Fatal(items)
			}
			// Missing collection.updated_at remains unplaceable in the legacy
			// date window; task_created is the explicit, different date contract.
			if items := mrItems(t, mgRequest(t, a, "GET", legacy+"&from="+day+"&to="+day, "admin", "", nil, 200)); len(items) != 0 {
				t.Fatal(items)
			}
			if items := mrItems(t, mgRequest(t, a, "GET", legacy+"&from="+day+"&to="+day+"&date_basis=task_created", "admin", "", nil, 200)); len(items) != 1 {
				t.Fatal(items)
			}
		})
	}
}

func TestNativeReviewManagementExcludesExpiredLegacyAcceptanceWithoutReceipts(t *testing.T) {
	a := reviewCollectionFixture(t)
	at := now().Add(-time.Hour)
	managementReviewFact(t, a, "11111111111111111111111111111111", "legacy-acceptance", "PASS", "EXECUTION_COMPLETED", at, at.Add(time.Minute))
	managementReviewFact(t, a, "11111111111111111111111111111111", "actual-review", "PASS", "EXECUTION_COMPLETED", at, at.Add(time.Minute))
	a.Config.ReviewAcceptanceTasks = []ReviewAcceptanceTask{{TaskID: "legacy-acceptance", ExecutionID: "ex-legacy-acceptance", EmployeeID: "user", BrandID: "11111111111111111111111111111111", StandardSHA256: textHash("original"), ExpiresAt: at.Add(-time.Hour)}}
	query := nativeReviewQuery(at.In(auditShanghai).Format(time.DateOnly), "11111111111111111111111111111111", "task_created")
	read := func() map[string]any {
		return mgRequest(t, a, "GET", "/admin/business-outcomes?"+query, "admin", "", nil, 200)["totals"].(map[string]any)
	}
	if counts := read(); counts["total"] != float64(1) || counts["completed"] != float64(1) {
		t.Fatal(counts)
	}
	list := mgRequest(t, a, "GET", "/admin/review-collections?"+query, "admin", "", nil, 200)
	if items := mrItems(t, list); len(items) != 1 || items[0]["task_id"] != "actual-review" {
		t.Fatal(list)
	}
	// Every identity component is required; merely reusing a task ID in a
	// foreign approval must not erase a real task from the business population.
	for _, field := range []string{"execution", "employee", "brand"} {
		original := a.Config.ReviewAcceptanceTasks[0]
		switch field {
		case "execution":
			a.Config.ReviewAcceptanceTasks[0].ExecutionID = "other"
		case "employee":
			a.Config.ReviewAcceptanceTasks[0].EmployeeID = "other"
		case "brand":
			a.Config.ReviewAcceptanceTasks[0].BrandID = "22222222222222222222222222222222"
		}
		if counts := read(); counts["total"] != float64(2) {
			t.Fatal(field, counts)
		}
		a.Config.ReviewAcceptanceTasks[0] = original
	}
}
