package core

import "testing"

func TestDomainObservationsPG(t *testing.T) {
	app, tx := localOutcomePostgres(t)
	const path = "/admin/business-outcomes?from=2025-01-01&to=2025-01-02"
	const scope = "&brand_id=b&application_id=a"
	read := func(filter string) []any {
		t.Helper()
		return mgRequest(t, app, "GET", path+filter, "admin", "", nil, 200)["domains"].([]any)
	}
	check := func(row any, coverage, state string, n int) {
		t.Helper()
		v := row.(map[string]any)
		if v["event_coverage"] != coverage || v["metrics_state"] != state || len(v["metrics"].([]any)) != n {
			t.Fatal(v)
		}
	}
	exec := func(query string, args ...any) {
		t.Helper()
		if err := tx.Exec(query, args...).Error; err != nil {
			t.Fatal(err)
		}
	}
	check(read(scope)[0], "UNKNOWN", "NOT_CONNECTED", 0)
	app.Config.DomainObservationsView = true
	check(read(scope)[0], "UNKNOWN", "UNAVAILABLE", 0)
	exec("CREATE TABLE synthetic_domain(from_date DATE,to_date DATE,brand_scope TEXT,application_scope TEXT,module_scope TEXT,event_coverage TEXT,metrics_complete BOOL,metrics JSONB)")
	exec("CREATE VIEW public.ops_domain_observation_snapshots AS SELECT * FROM synthetic_domain")
	exec(`INSERT INTO synthetic_domain VALUES ('2025-01-01','2025-01-02','b','a','P1','PARTIAL',true,'[{"metric_id":"reports","label":"日报数","unit":"COUNT","value":0},{"metric_id":"percent","label":"抽样比例","unit":"PERCENT","value":null}]'),('2025-01-01','2025-01-02','b','a','P2','COMPLETE',true,'[]'),('2025-01-01','2025-01-02','b','a','P3','NOT_CONNECTED',false,null)`)
	rows := read(scope)
	check(rows[0], "PARTIAL", "AVAILABLE", 2)
	check(rows[1], "COMPLETE", "AVAILABLE", 0)
	check(rows[2], "NOT_CONNECTED", "NOT_CONNECTED", 0)
	check(rows[3], "UNKNOWN", "NOT_CONNECTED", 0)
	metrics := rows[0].(map[string]any)["metrics"].([]any)
	if metrics[0].(map[string]any)["value"] != nil || metrics[1].(map[string]any)["value"] != float64(0) {
		t.Fatal(metrics)
	}
	check(read("&brand_id=b")[0], "UNKNOWN", "NOT_CONNECTED", 0)
	check(read("&application_id=a")[0], "UNKNOWN", "NOT_CONNECTED", 0)
	exec("INSERT INTO synthetic_domain SELECT * FROM synthetic_domain WHERE module_scope='P2'")
	check(read(scope)[1], "UNKNOWN", "UNAVAILABLE", 0)
	for _, invalid := range []string{`[{"metric_id":"x","label":"x","unit":"COUNT","value":9007199254740992}]`, `[{"metric_id":"x","label":"x","unit":"PERCENT","value":101}]`, `[{"metric_id":"x","label":"x","unit":"COUNT","value":"1"}]`, `[{"metric_id":"x","label":"x","unit":"COUNT","value":1.1}]`, `[{"metric_id":"x","label":"x","unit":"COUNT","value":0,"notes":"private"}]`} {
		exec("UPDATE synthetic_domain SET metrics=CAST(? AS jsonb) WHERE module_scope='P1'", invalid)
		check(read(scope)[0], "PARTIAL", "UNAVAILABLE", 0)
	}
}
