package core

import (
	"encoding/json"
	"net/url"
	"strings"
	"testing"
	"time"
)

const fiveDay = "&from=2026-12-15&to=2026-12-15"

func TestBioreUncollectedSummaryStaysUnknown(t *testing.T) {
	scope := workspaceScope{brand: bioreToolkitBrand, app: bioreToolkitApp}
	yes, no := true, false
	totals := newReviewTotals()
	for _, test := range []struct {
		state          string
		complete, want *bool
	}{
		{"PENDING", &no, nil}, {"PENDING", &yes, nil}, {"NOT_COLLECTED", nil, nil}, {"NOT_COLLECTED", &no, nil},
		{"INCOMPLETE", &no, &no}, {"COMPLETE", &yes, &yes},
	} {
		id := strings.Repeat("a", 32)
		data := reviewFixture(id, scope)
		data.Identity.ShopID, data.Identity.Tool, data.Identity.Operation = "biore-official", "biore", "review"
		data.State = "QUEUED"
		data.Collection = &reviewCollectionCapture{State: test.state, Complete: test.complete}
		row := serviceTaskWorkspace{TaskID: id, EmployeeID: "user", Summary: workspaceJSON(mustJSON(data))}
		item := projectReviewCollection(row, scope, nil)
		if item.Collection == nil || item.Collection.State != test.state || (item.Collection.Complete == nil) != (test.want == nil) || (test.want != nil && *item.Collection.Complete != *test.want) {
			t.Fatalf("unexpected Biore capture projection for %s: %+v", test.state, item.Collection)
		}
		totals.add(registeredFacts(item))
	}
	summary := totals.body("AVAILABLE", "task_created")
	if summary["collection_unknown"] != 4 || summary["collection_incomplete"] != 1 || summary["collection_complete"] != 1 || summary["total"] != 6 {
		t.Fatal(summary)
	}
}

func TestReviewBusinessConfirmationIsNotCaptureFailure(t *testing.T) {
	yes, no := true, false
	for _, app := range []string{bioreToolkitApp, nespressoReviewApp, aapeReviewApp, ritualsPriceAuditApp} {
		item := reviewCollectionItem{ApplicationID: app, State: "INCOMPLETE", Outcome: "UNKNOWN", ReviewResult: &reviewCollectionResult{Producer: "FUNCTIONS", Outcome: "UNKNOWN"},
			Collection: &reviewCollectionCapture{State: "COMPLETE", Complete: &yes}}
		if app == nespressoReviewApp || app == ritualsPriceAuditApp {
			item.Outcome = "INCOMPLETE"
			item.ReviewResult.Outcome = item.Outcome
		}
		f := registeredFacts(item)
		if !f.matches("true") || f.matches("technical_failure") != (app == ritualsPriceAuditApp) || f.matches("business_difference") {
			t.Fatal("wrong review status", app, f)
		}
		item.Collection = &reviewCollectionCapture{State: "INCOMPLETE", Complete: &no}
		if !registeredFacts(item).matches("technical_failure") {
			t.Fatal("incomplete capture hidden", app)
		}
	}
	activity := map[string]any{"state": "INCOMPLETE", "review_outcome": "UNKNOWN", "execution_device": "browser", "task_id": "a", "execution_id": "e", "brand_id": anfToolkitBrand}
	for _, raw := range []string{`{}`, `{"browser_job":{"status":"COMPLETED","execution_id":"foreign","preparation_id":"a"}}`} {
		f := afSummaryFacts(activity, workspaceJSON(raw))
		if f.complete != nil || f.matches("technical_failure") || f.outcome != "UNKNOWN" {
			t.Fatal("fabricated browser facts", f)
		}
	}
}

func TestFiveReviewScopeFilters(t *testing.T) {
	for _, app := range []string{"p4-bape-price-verification", "p4-columbia-review", "p4-rapido-review", anfToolkitBrand, hcoToolkitBrand} {
		t.Run(app, func(t *testing.T) {
			var a *App
			var scope workspaceScope
			activity := app == anfToolkitBrand || app == hcoToolkitBrand
			basis := ""
			if activity {
				a = reviewCollectionFixture(t)
				scope = workspaceScope{brand: app, app: anfHcoToolkitApp}
				basis = "&date_basis=task_created"
			} else {
				a, scope = seedReviewCollection(t, app)
			}
			query := func(path, filter string) map[string]any {
				return mgRequest(t, a, "GET", reviewPath(scope, path)+basis+fiveDay+filter, "admin", "", nil, 200)
			}
			empty := query("/summary", "")
			if empty["source_state"] != "AVAILABLE" || empty["total"] != float64(0) {
				t.Fatal(empty)
			}
			for _, task := range []struct {
				id, created, state string
				difference         bool
			}{
				{"missing", "", "RUNNING", false},
				{"before", "2026-12-14T15:59:59Z", "FAILED", false},
				{"start", "2026-12-14T16:00:00Z", "FAILED", false},
				{"end", "2026-12-15T15:59:59.999Z", "COMPLETED", true},
				{"after", "2026-12-15T16:00:00Z", "FAILED", false},
			} {
				if activity {
					row := reviewCollectionRow(t, a, scope.brand, task.id, "user")
					stored := collectionSchemaValue(t, string(row.Summary))
					stored["state"] = task.state
					stored["created_at"] = task.created
					if task.difference {
						stored["review_result"] = resultFixture(t)
						stored["review_outcome"] = "FAIL"
					}
					raw, err := json.Marshal(stored)
					if err != nil {
						t.Fatal(err)
					}
					if err := a.DB.Model(&row).Update("summary", string(raw)).Error; err != nil {
						t.Fatal(err)
					}
				} else {
					data := reviewFixture(task.id, scope)
					data.State = task.state
					data.CreatedAt = nil
					if task.created != "" {
						at, err := time.Parse(time.RFC3339Nano, task.created)
						if err != nil {
							t.Fatal(err)
						}
						data.CreatedAt = &at
					}
					data.ReviewResult = nil
					if task.difference {
						data.ReviewResult = reviewFixture(task.id, scope).ReviewResult
						data.ReviewResult.Outcome = "FAIL"
					}
					addReviewFixture(t, a, scope, task.id, data, true)
				}
			}
			stats := query("/summary", "")
			if stats["source_state"] != "PARTIAL" || stats["total"] != float64(2) || stats["technical_failure_count"] != float64(1) || stats["business_difference_count"] != float64(1) || stats["exception_count"] != float64(2) || stats["result_count"] != float64(1) {
				t.Fatal(stats)
			}
			for filter, want := range map[string]int{"&state=FAILED": 1, "&employee_id=user": 2, "&employee_id=other": 0, "&exception=true": 2, "&exception=technical_failure": 1, "&exception=business_difference": 1, "&exception=technical_failure&state=COMPLETED": 0} {
				page := query("", filter)
				summary := query("/summary", filter)
				if len(mrItems(t, page)) != want || summary["total"] != float64(want) || page["source_state"] != summary["source_state"] {
					t.Fatal(filter, page, summary)
				}
			}
			page := query("", "&limit=1")
			if page["source_state"] != "PARTIAL" {
				t.Fatal(page)
			}
			cursor := url.QueryEscape(page["next_cursor"].(string))
			second := query("", "&limit=1&cursor="+cursor)
			if second["source_state"] != "PARTIAL" || second["next_cursor"] != nil || len(mrItems(t, second)) != 1 || mrItems(t, page)[0]["task_id"] == mrItems(t, second)[0]["task_id"] {
				t.Fatal(second)
			}
			detail := mgRequest(t, a, "GET", reviewPath(scope, "/end")+basis, "admin", "", nil, 200)
			if detail["trace"] == nil || strings.Contains(string(mustJSON(detail)), "raw_token") {
				t.Fatal(detail)
			}
			if activity && (detail["task_created_at"] != "2026-12-15T15:59:59.999Z" || page["source"] != "CORE_REVIEW_TASK_PROJECTION" || stats["date_basis"] != "task_created") {
				t.Fatal(detail)
			}
			for _, bad := range []string{"&exception=false", "&exception=true&exception=true", "&date_basis=unknown", "&limit=1", "&cursor=any"} {
				mgRequest(t, a, "GET", reviewPath(scope, "/summary")+bad, "admin", "", nil, 422)
			}
			mgRequest(t, a, "GET", reviewPath(scope, "/summary")+basis+fiveDay, "user", "", nil, 403)
		})
	}
}

func TestFiveReviewScopeAbsentAndUnion(t *testing.T) {
	a := reviewCollectionFixture(t)
	s := workspaceScope{brand: anfToolkitBrand, app: anfHcoToolkitApp}
	a.Config.SharedWorkload = nil
	stats := mgRequest(t, a, "GET", reviewPath(s, "/summary")+"&date_basis=task_created"+fiveDay, "admin", "", nil, 200)
	if stats["source_state"] != "NOT_CONNECTED" || stats["total"] != nil || stats["technical_failure_count"] != nil {
		t.Fatal(stats)
	}
	mgRequest(t, a, "GET", reviewPath(s, "/summary")+"&date_basis=task_created"+fiveDay, "user", "", nil, 403)
	totals := newReviewTotals()
	totals.add(reviewFacts{state: "FAILED", outcome: "FAIL", result: true})
	if totals.exceptions != 1 || totals.technical != 1 || totals.differences != 1 {
		t.Fatal(totals)
	}
}

func TestFiveReviewAFVerifiedFilesAndHistoricalAccess(t *testing.T) {
	a := reviewCollectionFixture(t)
	row := reviewCollectionRow(t, a, anfToolkitBrand, "archive-check", "user")
	stored := collectionSchemaValue(t, string(row.Summary))
	stored["created_at"] = "2026-12-15T00:00:00Z"
	archive := map[string]any{"state": "VERIFIED"}
	stored["file_archive"] = archive
	for _, name := range []string{"inputs", "output"} {
		archive[name] = map[string]any{"state": "VERIFIED", "files": []any{map[string]any{"file_id": name, "sha256": textHash(name)}}}
	}
	encoded, err := json.Marshal(stored)
	if err != nil {
		t.Fatal(err)
	}
	if err := a.DB.Model(&row).Update("summary", string(encoded)).Error; err != nil {
		t.Fatal(err)
	}
	scope := workspaceScope{app: anfHcoToolkitApp, brand: anfToolkitBrand}
	summary := reviewPath(scope, "/summary") + "&date_basis=task_created" + fiveDay
	read := func() map[string]any { return mgRequest(t, a, "GET", summary, "admin", "", nil, 200) }
	if got := read(); got["archive_pending"] != float64(1) || got["archive_verified"] != float64(0) {
		t.Fatal(got)
	}
	for _, name := range []string{"inputs", "output"} {
		file := FileRecord{ID: name, BrandID: scope.brand, ModuleID: "P4", ApplicationID: scope.app, TaskID: row.TaskID, SHA256: textHash(name), CreatedBy: row.EmployeeID, StorageKey: newID(), LineageID: name, CreatedAt: now()}
		if err := a.DB.Create(&file).Error; err != nil {
			t.Fatal(err)
		}
	}
	if got := read(); got["archive_verified"] != float64(1) {
		t.Fatal(got)
	}
	for _, query := range []string{"&exception=true", "&date_basis=task_created"} {
		mgRequest(t, a, "GET", reviewCollectionPath(false, scope.brand, "")+query, "user", "", nil, 422)
	}
	if got := mgRequest(t, a, "GET", reviewCollectionPath(false, scope.brand, ""), "user", "", nil, 200); got["source"] != "core_service_task_workspaces" {
		t.Fatal(got)
	}
	mrUpdate(t, a, &serviceTaskBinding{}, "task_id = ?", row.TaskID, map[string]any{"revoked": true})
	if got := read(); got["total"] != float64(0) {
		t.Fatal("revoked binding counted", got)
	}
}

// Keep all scopes in one database. AF and HCO share an application, so
// filtering by application alone would count another brand's result.
func TestFiveReviewSharedDatabaseDispatchAndResults(t *testing.T) {
	a := reviewCollectionFixture(t)
	cfg := a.Config.SharedWorkload
	a.SharedTaskTrust = &persistedTaskTrust{db: a.DB, service: cfg.ServiceID}
	cases := []struct{ task, brand, app, outcome string }{
		{"af", anfToolkitBrand, anfHcoToolkitApp, "FAIL"},
		{"hco", hcoToolkitBrand, anfHcoToolkitApp, "PASS"},
		{"bape", bapeToolkitBrand, bapeToolkitApp, "PASS"},
		{"rapido", "842552234f8c9496f6c55ba2359ae221", "p4-rapido-review", "FAIL"},
		{"columbia", "44fb5b8cf9f4700a8ca57bd06605377e", "p4-columbia-review", "PASS"},
	}
	at := time.Date(2026, 12, 14, 16, 0, 0, 0, time.UTC)
	for _, c := range cases {
		s := workspaceScope{service: cfg.ServiceID, module: "P4", brand: c.brand, app: c.app}
		if c.app == anfHcoToolkitApp {
			row := reviewCollectionRow(t, a, c.brand, c.task, "user")
			stored := collectionSchemaValue(t, string(row.Summary))
			stored["state"], stored["created_at"], stored["review_outcome"] = "COMPLETED", at.Format(time.RFC3339), c.outcome
			stored["review_result"] = resultFixture(t)
			if c.outcome == "PASS" {
				stored["review_result"] = resultFixtureFile(t, "af_hco_review_result_pass_v1.json")
			}
			if err := a.DB.Model(&row).Update("summary", string(mustJSON(stored))).Error; err != nil {
				t.Fatal(err)
			}
		} else {
			for _, row := range []any{&Brand{ID: c.brand, Status: "ACTIVE", Epoch: 1}, &Application{ID: c.app, ModuleID: "P4", Active: true, Actions: []string{"view", "execute"}}, &BrandApplication{BrandID: c.brand, ApplicationID: c.app, Active: true}} {
				if err := a.DB.Create(row).Error; err != nil {
					t.Fatal(err)
				}
			}
			cfg.ReviewPilots = append(cfg.ReviewPilots, ReviewPilotScope{BrandID: c.brand, ApplicationID: c.app})
			a.taskWorkspaceGrants[taskWorkspaceScopeKey{"P4", c.app, c.brand}] = taskWorkspaceGrant{verifier: textHash("fixture")}
			data := reviewFixture(c.task, s)
			data.CreatedAt, data.UpdatedAt, data.ExecutionFinishedAt = &at, &at, &at
			data.ReviewResult.Outcome = c.outcome
			addReviewFixture(t, a, s, c.task, data, true)
		}
		for _, state := range []string{"FAILED", "SUCCEEDED"} {
			ex := Execution{ID: c.task + "-" + state, EmployeeID: "user", BrandID: c.brand, SourceApplication: "ops-p4-review", CreatedAt: at, ExpiresAt: at.Add(time.Hour), State: state, Envelope: map[string]any{"task_id": c.task, "application_id": c.app}}
			if err := a.DB.Create(&ex).Error; err != nil {
				t.Fatal(err)
			}
		}
	}
	get := func(path string) map[string]any { return mgRequest(t, a, "GET", path, "admin", "", nil, 200) }
	dispatch := "/admin/platform-task-summary?from=2026-12-15&to=2026-12-15"
	if all := get(dispatch); all["total"] != float64(10) || len(mrItems(t, all)) != 10 {
		t.Fatal(all)
	}
	for _, c := range cases {
		t.Run(c.task, func(t *testing.T) {
			s := workspaceScope{brand: c.brand, app: c.app}
			scoped := get(dispatch + "&brand_id=" + c.brand + "&application_id=" + c.app)
			if scoped["total"] != float64(2) {
				t.Fatal(scoped)
			}
			for _, item := range mrItems(t, scoped) {
				if item["brand_id"] != c.brand || item["application_id"] != c.app || item["module_id"] != "P4" || item["count"] != float64(1) {
					t.Fatal(item)
				}
			}
			filters := "&date_basis=task_created" + fiveDay
			summary := reviewPath(s, "/summary") + filters
			stats := get(summary)
			differences := float64(0)
			if c.outcome == "FAIL" {
				differences = 1
			}
			if stats["source_state"] != "AVAILABLE" || stats["total"] != float64(1) || stats["result_count"] != float64(1) || stats["technical_failure_count"] != float64(0) || stats["business_difference_count"] != differences || stats["exception_count"] != differences || stats["outcomes"].(map[string]any)[c.outcome] != float64(1) {
				t.Fatal(stats)
			}
			rows := mrItems(t, get(reviewPath(s, "")+filters))
			if len(rows) != 1 || rows[0]["task_id"] != c.task {
				t.Fatal(rows)
			}
			detail := get(reviewPath(s, "/"+c.task) + "&date_basis=task_created")
			if detail["task_id"] != c.task || detail["brand_id"] != c.brand || detail["application_id"] != c.app {
				t.Fatal(detail)
			}
			mrUpdate(t, a, &BrandApplication{}, "brand_id = ?", c.brand, map[string]any{"active": false})
			mgRequest(t, a, "GET", summary, "admin", "", nil, 403)
		})
	}
}

func TestReviewCollectionActivityFailureRequiresExactBinding(t *testing.T) {
	for _, brand := range []string{anfToolkitBrand, hcoToolkitBrand} {
		t.Run(brand, func(t *testing.T) {
			a := reviewCollectionFixture(t)
			row := reviewCollectionRow(t, a, brand, "stale-activity", "user")
			scope := workspaceScope{brand: brand, app: anfHcoToolkitApp}
			ex := Execution{ID: newID(), BrandID: brand, EmployeeID: "user", SourceApplication: "ops-p4-review", Kind: "EMPLOYEE_AGENT", State: "FAILED", Revision: 2, Envelope: map[string]any{"task_id": row.TaskID, "application_id": scope.app}}
			if err := a.DB.Create(&ex).Error; err != nil {
				t.Fatal(err)
			}
			public := collectionSchemaValue(t, string(row.Summary))
			public["created_at"] = "2026-12-14T16:00:00Z"
			public["execution_id"] = ex.ID
			public["state"] = "QUEUED"
			if err := a.DB.Model(&row).Update("summary", string(mustJSON(public))).Error; err != nil {
				t.Fatal(err)
			}
			mrUpdate(t, a, &serviceTaskBinding{}, "task_id = ?", row.TaskID, map[string]any{"execution_id": ex.ID})
			path := reviewPath(scope, "/summary") + "&date_basis=task_created" + fiveDay + "&exception=technical_failure"
			read := func() map[string]any { return mgRequest(t, a, "GET", path, "admin", "", nil, 200) }
			if got := read(); got["total"] != float64(1) || got["technical_failure_count"] != float64(1) {
				t.Errorf("bound activity failure omitted: %v", got)
			}
			detail := reviewPath(scope, "/"+row.TaskID)
			if got := mgRequest(t, a, "GET", detail+"&date_basis=task_created", "admin", "", nil, 200); got["state"] != "FAILED" {
				t.Errorf("stale detail %v", got["state"])
			}
			if got := mgRequest(t, a, "GET", detail, "admin", "", nil, 200); got["state"] != "QUEUED" {
				t.Fatal("legacy projection changed")
			}
			for _, state := range []string{"CANCEL_REQUESTED", "CLEANUP_PENDING", "SCHEDULED"} {
				mrUpdate(t, a, &Execution{}, "id = ?", ex.ID, map[string]any{"state": state})
				got := mgRequest(t, a, "GET", detail+"&date_basis=task_created", "admin", "", nil, 200)
				if got["state"] != "UNKNOWN" || got["schedule_status"] != nil {
					t.Errorf("%s without a verified schedule: state=%v, schedule=%v", state, got["state"], got["schedule_status"])
				}
				stats := mgRequest(t, a, "GET", reviewPath(scope, "/summary")+"&date_basis=task_created&state=UNKNOWN", "admin", "", nil, 200)
				if stats["total"] != float64(1) || stats["technical_failure_count"] != float64(0) {
					t.Errorf("%s not reported as unconfirmed: %v", state, stats)
				}
			}
			if err := a.DB.Model(&ex).Updates(map[string]any{"employee_id": "other", "state": "FAILED"}).Error; err != nil {
				t.Fatal(err)
			}
			if got := read(); got["total"] != float64(0) {
				t.Fatal("counted another employee's assignment")
			}
		})
	}
}

func TestReviewCollectionScheduleBlockIsNotManualCancellation(t *testing.T) {
	a, s := seedReviewCollection(t, "p4-rapido-review")
	if err := a.DB.AutoMigrate(&reviewSchedule{}); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"blocked", "cancelled", "other-owner", "still-running"} {
		d := reviewFixture(name, s)
		d.State = "SCHEDULED"
		d.ReviewResult = nil
		addReviewFixture(t, a, s, name, d, true)
		ex := Execution{ID: newID(), EmployeeID: "user", BrandID: s.brand, SourceApplication: "ops-p4-review", State: "CANCELLED", Kind: "EMPLOYEE_AGENT", Envelope: map[string]any{"task_id": name, "application_id": s.app}}
		plan := reviewSchedule{ID: newID(), ExecutionID: ex.ID, EmployeeID: ex.EmployeeID, TaskID: name, BrandID: s.brand, ApplicationID: s.app, Status: "BLOCKED", DueAt: now()}
		switch name {
		case "cancelled":
			plan.Status = "CANCELLED"
		case "other-owner":
			plan.EmployeeID = "admin"
		case "still-running":
			ex.State = "RUNNING"
		}
		if err := a.DB.Create(&ex).Error; err != nil {
			t.Fatal(err)
		}
		if err := a.DB.Create(&plan).Error; err != nil {
			t.Fatal(err)
		}
		mrUpdate(t, a, &serviceTaskBinding{}, "task_id = ?", name, map[string]any{"execution_id": ex.ID})
	}
	rows := mrItems(t, mgRequest(t, a, "GET", reviewPath(s, "")+"&exception=technical_failure", "admin", "", nil, 200))
	if len(rows) != 1 || rows[0]["task_id"] != "blocked" || rows[0]["state"] != "BLOCKED" {
		t.Fatalf("blocked tasks: %v", rows)
	}
	stats := mgRequest(t, a, "GET", reviewPath(s, "/summary"), "admin", "", nil, 200)
	if stats["technical_failure_count"] != float64(1) || stats["states"].(map[string]any)["CANCELLED"] != float64(2) {
		t.Fatal(stats)
	}
}

func TestReviewCollectionCancellationSupersedesOldWorkspace(t *testing.T) {
	for _, app := range []string{"p4-bape-price-verification", "p4-rapido-review", "p4-columbia-review"} {
		t.Run(app, func(t *testing.T) {
			a, s := seedReviewCollection(t, app)
			for _, pair := range []struct{ old, current string }{{"QUEUED", "CANCEL_REQUESTED"}, {"WAITING_FOR_USER", "CLEANUP_PENDING"}} {
				id := "task-" + pair.current
				data := reviewFixture(id, s)
				data.State, data.ReviewResult = pair.old, nil
				addReviewFixture(t, a, s, id, data, true)
				ex := Execution{ID: newID(), EmployeeID: "user", BrandID: s.brand, SourceApplication: "ops-p4-review", State: pair.current, Kind: "EMPLOYEE_AGENT", Envelope: map[string]any{"task_id": id, "application_id": s.app}}
				if err := a.DB.Create(&ex).Error; err != nil {
					t.Fatal(err)
				}
				mrUpdate(t, a, &serviceTaskBinding{}, "task_id = ?", id, map[string]any{"execution_id": ex.ID})
				rows := mrItems(t, mgRequest(t, a, "GET", reviewPath(s, "")+"&state="+pair.current, "admin", "", nil, 200))
				if len(rows) != 1 || rows[0]["task_id"] != id || rows[0]["state"] != pair.current {
					t.Errorf("missing %s in state filter: %v", pair.current, rows)
				}
				stats := mgRequest(t, a, "GET", reviewPath(s, "/summary"), "admin", "", nil, 200)
				states := stats["states"].(map[string]any)
				if states[pair.current] != float64(1) || states[pair.old] != nil || stats["technical_failure_count"] != float64(0) {
					t.Errorf("stale workspace %s: %v", pair.old, stats)
				}
			}
		})
	}
}
