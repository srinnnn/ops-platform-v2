package core

import "testing"

func TestBusinessOutcomeTrendPG(t *testing.T) {
	app, tx := localOutcomePostgres(t)
	const path = "/admin/business-outcome-trend?from=2024-12-31&to=2025-01-05"
	read := func(q string) []any {
		t.Helper()
		return mgRequest(t, app, "GET", q, "admin", "", nil, 200)["items"].([]any)
	}
	empty := read(path)
	if len(empty) != 6 || empty[0].(map[string]any)["state"] != "NOT_CONNECTED" {
		t.Fatal(empty)
	}
	app.Config.BusinessOutcomeTrendView = true
	mgRequest(t, app, "GET", path, "user", "", nil, 403)
	mgRequest(t, app, "GET", path, "", "", nil, 401)
	mgRequest(t, app, "GET", path, "admin", "", nil, 503)
	for _, suffix := range []string{"&brand_id=", "&application_id=", "&foo=a", "&application_id=x&application_id=y"} {
		mgRequest(t, app, "GET", path+suffix, "admin", "", nil, 422)
	}
	mgRequest(t, app, "GET", "/admin/business-outcome-trend?from=2025-01-01&to=2025-04-01", "admin", "", nil, 422)
	exec := func(sql string) {
		t.Helper()
		if err := tx.Exec(sql).Error; err != nil {
			t.Fatal(err)
		}
	}
	exec("CREATE TABLE synthetic_daily(measurement_date DATE,brand_scope TEXT,application_scope TEXT,complete BOOLEAN,completed BIGINT,failed BIGINT,unknown BIGINT)")
	exec("CREATE VIEW public.ops_business_outcome_daily AS SELECT * FROM synthetic_daily")
	exec(`INSERT INTO synthetic_daily VALUES ('2024-12-31','','',TRUE,7,1,2),('2025-01-01','','',TRUE,0,0,0),
 ('2025-01-02','','',FALSE,7,2,1),('2025-01-03','','',TRUE,0,0,0),('2025-01-03','','',TRUE,0,0,0),
 ('2025-01-05','','',TRUE,NULL,1,2),('2025-01-01','b','app',TRUE,2,3,4),
 ('2025-01-01','b','',TRUE,3,4,6),('2025-01-01','','app',TRUE,9,4,6),('2025-01-06','','',TRUE,99,0,0)`)
	rows := read(path)
	if len(rows) != 6 {
		t.Fatal(rows)
	}
	for i, want := range []struct {
		day, state string
		c, f, u    any
	}{
		{"2024-12-31", "AVAILABLE", float64(7), float64(1), float64(2)}, {"2025-01-01", "AVAILABLE", float64(0), float64(0), float64(0)},
		{"2025-01-02", "NOT_CONNECTED", nil, nil, nil}, {"2025-01-03", "UNAVAILABLE", nil, nil, nil}, {"2025-01-04", "NOT_CONNECTED", nil, nil, nil}, {"2025-01-05", "UNAVAILABLE", nil, nil, nil}} {
		row := rows[i].(map[string]any)
		if len(row) != 5 || row["date"] != want.day || row["state"] != want.state || row["completed"] != want.c || row["failed"] != want.f || row["unknown"] != want.u {
			t.Fatal(row)
		}
	}
	for filter, n := range map[string]float64{"&brand_id=b": 3, "&application_id=app": 9, "&brand_id=b&application_id=app": 2} {
		r := read(path + filter)
		if r[1].(map[string]any)["completed"] != n || r[0].(map[string]any)["state"] != "NOT_CONNECTED" {
			t.Fatal(r)
		}
	}
	for _, suffix := range []string{"&module_id=", "&module_id=p1", "&module_id=P5", "&module_id=P1&module_id=P2"} {
		mgRequest(t, app, "GET", path+suffix, "admin", "", nil, 422)
	}
	if read(path + "&module_id=P1")[1].(map[string]any)["state"] != "NOT_CONNECTED" {
		t.Fatal("legacy all-domain row leaked into P1")
	}
	exec("ALTER TABLE synthetic_daily ADD COLUMN module_scope TEXT DEFAULT ''")
	exec("CREATE OR REPLACE VIEW public.ops_business_outcome_daily AS SELECT * FROM synthetic_daily")
	exec(`INSERT INTO synthetic_daily VALUES ('2025-01-01','','',true,3,1,0,'P1'),('2025-01-01','','',true,9,2,4,'P4'),('2025-01-01','','',true,100,20,40,NULL)`)
	for module, n := range map[string]float64{"": 0, "P1": 3, "P4": 9} {
		url := path
		if module != "" {
			url += "&module_id=" + module
		}
		got := mgRequest(t, app, "GET", url, "admin", "", nil, 200)
		if got["module_id"] != module || got["items"].([]any)[1].(map[string]any)["completed"] != n {
			t.Fatal(got)
		}
	}
	if read(path + "&module_id=P1&brand_id=b&application_id=app")[1].(map[string]any)["state"] != "NOT_CONNECTED" {
		t.Fatal("wrong scope")
	}

}

func TestDailyTrendPreservesIndependentCoverage(t *testing.T) {
	yes, no := true, false
	zero, one, negative := int64(0), int64(1), int64(-1)
	days := map[string]dailyOutcome{}
	const today = "2025-01-07"
	addDailyOutcome(days, "2025-01-01", today, &yes, &one, &zero, &one)
	addDailyOutcome(days, "2025-01-02", today, &no, &one, &one, &one)
	addDailyOutcome(days, "2025-01-04", today, &yes, &zero, &zero, &zero)
	addDailyOutcome(days, "2025-01-05", today, &yes, nil, &zero, &zero)
	addDailyOutcome(days, "2025-01-06", today, &yes, &one, &negative, &zero)
	addDailyOutcome(days, "2025-01-07", today, &yes, &one, &zero, &zero)
	addDailyOutcome(days, "2025-01-07", today, &yes, &one, &zero, &zero)
	addDailyOutcome(days, "2025-01-08", today, &yes, &one, &zero, &zero)
	if _, ok := days["2025-01-03"]; ok {
		t.Fatal("unobserved date filled")
	}
	if row := days["2025-01-01"]; row.State != "AVAILABLE" || *row.Completed != 1 || *row.Unknown != 1 || *row.Failed != 0 {
		t.Fatal(row)
	}
	if row := days["2025-01-04"]; row.State != "AVAILABLE" || *row.Completed != 0 || *row.Unknown != 0 || *row.Failed != 0 {
		t.Fatal(row)
	}
	for _, date := range []string{"2025-01-02", "2025-01-05", "2025-01-06", "2025-01-07", "2025-01-08"} {
		want := "UNAVAILABLE"
		if date == "2025-01-02" {
			want = "NOT_CONNECTED"
		}
		if row := days[date]; row.State != want || row.Completed != nil || row.Unknown != nil || row.Failed != nil {
			t.Fatal(row)
		}
	}
}
