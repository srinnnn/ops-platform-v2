package core

import (
	"testing"
	"time"
)

func requireOutcomeGap(t *testing.T, row map[string]any, extra ...string) {
	t.Helper()
	if row["state"] != "NOT_CONNECTED" {
		t.Fatalf("missing coverage: %v", row)
	}
	for _, k := range append([]string{"completed", "failed", "unknown"}, extra...) {
		if v, ok := row[k]; !ok || v != nil {
			t.Fatalf("missing coverage must be explicit null: %s in %v", k, row)
		}
	}
}

func TestBusinessOutcomeWorkspaceIsNotHistory(t *testing.T) {
	a, s := seedReviewCollection(t, bapeToolkitApp)
	task := "review-at-midnight"
	data := reviewFixture(task, s)
	start := time.Date(2025, 1, 1, 15, 59, 59, 0, time.UTC)
	finish := start.Add(time.Second)
	data.CreatedAt, data.UpdatedAt, data.ExecutionFinishedAt = &start, &finish, &finish
	data.ReviewResult.Outcome = "FAIL"
	addReviewFixture(t, a, s, task, data, true)
	for _, at := range []time.Time{start, finish} {
		ex := Execution{ID: newID(), BrandID: s.brand, EmployeeID: "user", SourceApplication: "ops-p4-review", CreatedAt: at, State: "EXECUTION_COMPLETED", ClosureState: "RECEIVED", Envelope: map[string]any{"application_id": s.app, "task_id": task}}
		if err := a.DB.Create(&ex).Error; err != nil {
			t.Fatal(err)
		}
	}
	detail := mgRequest(t, a, "GET", reviewPath(s, "/"+task), "admin", "", nil, 200)
	if detail["outcome"] != "FAIL" || detail["state"] != "COMPLETED" {
		t.Fatal("expected a real projected business difference", detail)
	}
	query := "?from=2025-01-01&to=2025-01-02&brand_id=" + s.brand + "&application_id=" + s.app
	read := func(path string) map[string]any {
		t.Helper()
		mgRequest(t, a, "GET", path, "user", "", nil, 403)
		mgRequest(t, a, "GET", path, "", "", nil, 401)
		return mgRequest(t, a, "GET", path, "admin", "", nil, 200)
	}
	summary := read("/admin/business-outcomes" + query)
	requireOutcomeGap(t, summary["totals"].(map[string]any), "total", "pending", "confirmed_terminal_count")
	for _, d := range summary["domains"].([]any) {
		requireOutcomeGap(t, d.(map[string]any), "total", "pending", "confirmed_terminal_count")
	}
	brands := mrItems(t, read("/admin/brand-business-outcomes"+query))
	if len(brands) != 1 || brands[0]["brand_id"] != s.brand {
		t.Fatal(brands)
	}
	requireOutcomeGap(t, brands[0], "total", "confirmed_terminal_count")
	trend := mrItems(t, read("/admin/business-outcome-trend"+query+"&module_id=P4"))
	if len(trend) != 2 || trend[0]["date"] != "2025-01-01" || trend[1]["date"] != "2025-01-02" {
		t.Fatal(trend)
	}
	for _, day := range trend {
		requireOutcomeGap(t, day)
	}
}

func TestBusinessOutcomeIndependentCoveragePG(t *testing.T) {
	a, tx := localOutcomePostgres(t)
	exec := func(sql string) {
		t.Helper()
		if err := tx.Exec(sql).Error; err != nil {
			t.Fatal(err)
		}
	}
	exec("SET LOCAL TIME ZONE 'America/Los_Angeles'")
	exec("CREATE TABLE certified_window(from_date DATE,to_date DATE,brand_scope TEXT,application_scope TEXT,module_scope TEXT,total BIGINT,completed BIGINT,pending BIGINT,failed BIGINT,unknown BIGINT,confirmed_terminal_count BIGINT)")
	exec("CREATE VIEW public.ops_business_outcome_snapshots AS SELECT * FROM certified_window")
	exec("INSERT INTO certified_window VALUES ('2025-01-01','2025-01-02','b','','P1',2,1,1,0,0,1), ('2025-01-01','2025-01-02','b','','P4',2,1,1,0,0,1), ('2025-01-01','2025-01-02','b','','ALL',3,1,2,0,0,1)")
	exec("CREATE TABLE certified_day(measurement_date DATE,brand_scope TEXT,application_scope TEXT,module_scope TEXT,complete BOOLEAN,completed BIGINT,failed BIGINT,unknown BIGINT)")
	exec("CREATE VIEW public.ops_business_outcome_daily AS SELECT * FROM certified_day")
	exec("INSERT INTO certified_day VALUES ('2025-01-01','b','','P4',FALSE,7,4,1), ('2025-01-02','b','','P4',TRUE,0,0,0), ('2025-01-01','b','other','P4',TRUE,3,4,5)")
	const window = "?from=2025-01-01&to=2025-01-02&brand_id=b"
	read := func(path string) map[string]any {
		t.Helper()
		return mgRequest(t, a, "GET", "/admin/"+path, "admin", "", nil, 200)
	}
	a.Config.BusinessOutcomesView = true
	summary := read("business-outcomes" + window)
	if summary["totals"].(map[string]any)["total"] != float64(3) || mrItems(t, read("brand-business-outcomes"+window))[0]["total"] != float64(3) {
		t.Fatal("cross-domain duplicates counted twice")
	}
	const trend = "business-outcome-trend" + window
	for _, day := range mrItems(t, read(trend+"&module_id=P4")) {
		requireOutcomeGap(t, day)
	}
	a.Config.BusinessOutcomeTrendView = true
	for _, day := range mrItems(t, read(trend)) {
		requireOutcomeGap(t, day)
	}
	days := mrItems(t, read(trend+"&module_id=P4"))
	if len(days) != 2 || days[0]["date"] != "2025-01-01" || days[1]["date"] != "2025-01-02" {
		t.Fatal(days)
	}
	requireOutcomeGap(t, days[0])
	if days[1]["state"] != "AVAILABLE" || days[1]["completed"] != float64(0) {
		t.Fatal(days[1])
	}
	a.Config.BusinessOutcomesView = false
	requireOutcomeGap(t, mrItems(t, read("brand-business-outcomes"+window))[0], "total", "confirmed_terminal_count")
	requireOutcomeGap(t, read("business-outcomes" + window)["totals"].(map[string]any), "total", "pending", "confirmed_terminal_count")
}

func TestBusinessOutcomeWindowDistinctScope(t *testing.T) {
	counts := func(total, done, pending, failed, unknown, confirmed int64) businessOutcomeCounts {
		return businessOutcomeCounts{"AVAILABLE", &total, &done, &pending, &failed, &unknown, &confirmed}
	}
	all := "ALL"
	w := brandOutcomeWindow{scopes: map[string]businessOutcomeCounts{}}
	for _, module := range []string{"P1", "P4"} {
		w.add(&module, counts(2, 1, 1, 0, 0, 1))
	}
	w.validateTotal()
	if _, exists := w.scopes[all]; exists || w.invalid {
		t.Fatal(w)
	}
	w.add(&all, counts(3, 1, 1, 0, 1, 1))
	w.validateTotal()
	if w.invalid || *w.scopes[all].Total != 3 {
		t.Fatal(w)
	}
	w.add(&all, counts(3, 1, 1, 0, 1, 1))
	if !w.invalid {
		t.Fatal("duplicate window")
	}
	for _, bad := range []businessOutcomeCounts{counts(2, 1, 0, 1, 0, 1), counts(2, 1, 1, 0, 1, 1), counts(1<<53, 0, 0, 0, 0, 0)} {
		window := brandOutcomeWindow{scopes: map[string]businessOutcomeCounts{}}
		window.add(&all, bad)
		if !window.invalid {
			t.Fatal(bad)
		}
	}
}
