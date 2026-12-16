package core

import "testing"

func TestEmployeeActivityPG(t *testing.T) {
	app, tx := localOutcomePostgres(t)
	const path = "/admin/employee-activity?from=2025-01-01&to=2025-01-02"
	read := func(s string) []any {
		t.Helper()
		return mgRequest(t, app, "GET", path+s, "admin", "", nil, 200)["items"].([]any)
	}
	check := func(row any, id, state string, count any) {
		t.Helper()
		v := row.(map[string]any)
		if len(v) != 3 || v["brand_id"] != id || v["state"] != state || v["active_employee_count"] != count {
			t.Fatal(v)
		}
	}
	check(read("")[0], "", "NOT_CONNECTED", nil)
	app.Config.EmployeeActivityView = true
	mgRequest(t, app, "GET", path, "user", "", nil, 403)
	mgRequest(t, app, "GET", path, "", "", nil, 401)
	mgRequest(t, app, "GET", path, "admin", "", nil, 503)
	for _, q := range []string{"&brand_id=b&brand_id=b", "&application_id=", "&brand_id=", "&unknown=x", "&to=2025-01-02", "&application_id=a&application_id=b"} {
		mgRequest(t, app, "GET", path+q, "admin", "", nil, 422)
	}
	exec := func(s string) {
		t.Helper()
		if err := tx.Exec(s).Error; err != nil {
			t.Fatal(err)
		}
	}
	exec("CREATE TABLE synthetic_activity(from_date DATE,to_date DATE,brand_scope TEXT,application_scope TEXT,complete BOOLEAN,active_employee_count BIGINT,private_notes TEXT DEFAULT 'private')")
	exec("CREATE VIEW public.ops_employee_activity_snapshots AS SELECT * FROM synthetic_activity")
	exec(`INSERT INTO synthetic_activity VALUES ('2025-01-01','2025-01-02','b','',TRUE,7),('2025-01-01','2025-01-02','c','',TRUE,6),('2025-01-01','2025-01-02','b','app',TRUE,0),('2025-01-01','2025-01-02','','app',TRUE,2),('2025-01-01','2025-01-01','','',TRUE,20),('2025-01-01','2025-01-02','bad','',TRUE,-1),('2025-01-01','2025-01-02','partial','',FALSE,3),('2025-01-01','2025-01-02','badnull','',TRUE,NULL)`)
	check(read("")[0], "", "NOT_CONNECTED", nil)
	r := read("&brand_id=c&brand_id=bad&brand_id=b&brand_id=partial&brand_id=absent&brand_id=badnull")
	if len(r) != 6 {
		t.Fatal(r)
	}
	check(r[0], "c", "AVAILABLE", float64(6))
	check(r[1], "bad", "UNAVAILABLE", nil)
	check(r[2], "b", "AVAILABLE", float64(7))
	check(r[3], "partial", "NOT_CONNECTED", nil)
	check(r[4], "absent", "NOT_CONNECTED", nil)
	check(r[5], "badnull", "UNAVAILABLE", nil)
	check(read("&brand_id=b&application_id=app")[0], "b", "AVAILABLE", float64(0))
	check(read("&application_id=app")[0], "", "AVAILABLE", float64(2))
	check(read("&application_id=absent")[0], "", "NOT_CONNECTED", nil)
	exec("INSERT INTO synthetic_activity VALUES ('2025-01-01','2025-01-02','','',TRUE,8)")
	check(read("")[0], "", "AVAILABLE", float64(8))
	exec("INSERT INTO synthetic_activity SELECT * FROM synthetic_activity WHERE brand_scope='c'")
	check(read("&brand_id=c")[0], "c", "UNAVAILABLE", nil)
}

func TestActivityWindowEvidence(t *testing.T) {
	a := platformTaskFixture(t)
	path := "/admin/employee-activity?from=2025-01-01&to=2025-01-02"
	mgRequest(t, a, "GET", path, "user", "", nil, 403)
	mgRequest(t, a, "GET", path+"&brand_id=b&brand_id=b", "admin", "", nil, 422)
	rows := mrItems(t, mgRequest(t, a, "GET", path+"&brand_id=b&brand_id=c", "admin", "", nil, 200))
	if len(rows) != 2 {
		t.Fatal(rows)
	}
	for _, row := range rows {
		if row["state"] != "NOT_CONNECTED" || row["active_employee_count"] != nil {
			t.Fatal(row)
		}
	}
	a.Config.EmployeeActivityView = true
	mgRequest(t, a, "GET", path, "admin", "", nil, 503)
	yes, no := true, false
	zero, two, three, unsafe := int64(0), int64(2), int64(3), int64(1<<53)
	values := map[string]activityCount{}
	for _, brand := range []string{"a", "b"} {
		addActivitySnapshot(values, brand, &yes, &two)
	}
	if _, ok := values[""]; ok {
		t.Fatal("partial brand counts used as global activity")
	}
	addActivitySnapshot(values, "", &yes, &three)
	addActivitySnapshot(values, "a", &yes, &two)
	addActivitySnapshot(values, "c", &yes, &zero)
	addActivitySnapshot(values, "d", &no, &three)
	addActivitySnapshot(values, "e", &yes, &unsafe)
	addActivitySnapshot(values, "f", nil, &two)
	addActivitySnapshot(values, "g", &yes, nil)
	for brand, n := range map[string]int64{"": 3, "b": 2, "c": 0} {
		if row := values[brand]; row.State != "AVAILABLE" || row.Count == nil || *row.Count != n {
			t.Fatal(brand, row)
		}
	}
	for _, brand := range []string{"a", "d", "e", "f", "g"} {
		want := "UNAVAILABLE"
		if brand == "d" {
			want = "NOT_CONNECTED"
		}
		if row := values[brand]; row.State != want || row.Count != nil {
			t.Fatal(brand, row)
		}
	}
}
