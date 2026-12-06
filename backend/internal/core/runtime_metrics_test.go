package core

import "testing"

func TestRuntimeHistoricalMetricsPG(t *testing.T) {
	app, tx := localOutcomePostgres(t)
	const path = "/admin/runtime-status?from=2025-12-01&to=2025-12-07"
	read := func() map[string]any { return mgRequest(t, app, "GET", path, "admin", "", nil, 200) }
	group := func(v map[string]any, k string) map[string]any { return v[k].(map[string]any) }
	if group(read(), "api_metrics")["state"] != "NOT_CONNECTED" {
		t.Fatal("default source enabled")
	}
	app.Config.RuntimeMetricsViews = true
	mgRequest(t, app, "GET", path, "user", "", nil, 403)
	exec := func(s string) {
		t.Helper()
		if err := tx.Exec(s).Error; err != nil {
			t.Fatal(err)
		}
	}
	if o := read(); group(o, "api_metrics")["state"] != "UNAVAILABLE" || group(o, "database_pool")["last_successful_probe_at"] == nil {
		t.Fatal(o)
	}
	for _, source := range []string{"api", "query", "infra"} {
		exec("CREATE TABLE synthetic_" + source + "(from_date DATE,to_date DATE,complete boolean,payload JSONB)")
		exec("CREATE VIEW public.ops_runtime_" + source + "_snapshots AS SELECT * FROM synthetic_" + source)
	}
	if group(read(), "api_metrics")["state"] != "NOT_CONNECTED" {
		t.Fatal("missing scope")
	}
	const dates = "('2025-12-01','2025-12-07',true,"
	exec("INSERT INTO synthetic_api VALUES " + dates + `'{"request_count":10,"count_2xx":6,"count_4xx":2,"count_5xx":1,"p50_ms":10.1,"p95_ms":21.2,"p99_ms":25.3}')`)
	exec("INSERT INTO synthetic_query VALUES " + dates + `'{"query_count":20,"error_count":1,"p95_ms":1.5}')`)
	exec("INSERT INTO synthetic_infra VALUES " + dates + `'{"gateway":"HEALTHY","nas":"DEGRADED","logging":"AVAILABLE","scheduler":"DOWN","logging_lag_ms":0}')`)
	o := read()
	a, d, i := group(o, "api_metrics"), group(o, "database_query_metrics"), group(o, "infrastructure")
	if a["state"] != "AVAILABLE" || a["request_count"] != float64(10) || a["success_ratio"] != 0.6 || a["client_error_ratio"] != 0.2 || a["server_error_ratio"] != 0.1 || a["p95_ms"] != 21.2 || d["error_ratio"] != 0.05 || d["p95_ms"] != 1.5 || i["gateway"] != "HEALTHY" || i["nas"] != "DEGRADED" || i["scheduler"] != "DOWN" || o["event_ingest_lag_ms"] != float64(0) {
		t.Fatal(o)
	}
	exec("INSERT INTO synthetic_api SELECT * FROM synthetic_api")
	exec("UPDATE synthetic_infra SET payload=jsonb_set(payload,'{nas}','\"PRIVATE\"')")
	o = read()
	if group(o, "api_metrics")["state"] != "UNAVAILABLE" || group(o, "database_query_metrics")["state"] != "AVAILABLE" || group(o, "infrastructure")["nas"] != "UNAVAILABLE" || group(o, "infrastructure")["gateway"] != "HEALTHY" {
		t.Fatal(o)
	}
	exec("TRUNCATE synthetic_api")
	exec("INSERT INTO synthetic_api VALUES " + dates + `'{"request_count":0,"count_2xx":0,"count_4xx":0,"count_5xx":0,"p50_ms":null,"p95_ms":null,"p99_ms":null}')`)
	exec(`UPDATE synthetic_query SET payload='{"query_count":0,"error_count":0,"p95_ms":null}'`)
	exec(`UPDATE synthetic_infra SET payload=jsonb_set(payload,'{logging}','"NO_DATA"')`)
	o = read()
	a = group(o, "api_metrics")
	d = group(o, "database_query_metrics")
	if a["state"] != "NO_DATA" || a["request_count"] != float64(0) || a["success_ratio"] != nil || a["p50_ms"] != nil || d["state"] != "NO_DATA" || d["error_ratio"] != nil || o["event_ingest_lag_ms"] != nil {
		t.Fatal(o)
	}
	for _, patch := range []string{`{"request_count":-1}`, `{"request_count":9007199254740992}`, `{"request_count":1,"count_4xx":1,"count_5xx":1,"p50_ms":1,"p95_ms":1,"p99_ms":1}`, `{"request_count":1,"p50_ms":2,"p95_ms":1,"p99_ms":3}`, `{"p99_ms":0}`} {
		exec("SAVEPOINT invalid_api")
		exec("UPDATE synthetic_api SET payload=payload || '" + patch + "'")
		if group(read(), "api_metrics")["state"] != "UNAVAILABLE" {
			t.Fatal(patch)
		}
		exec("ROLLBACK TO SAVEPOINT invalid_api")
	}
	exec("UPDATE synthetic_api SET complete=false")
	exec("UPDATE synthetic_query SET from_date='2025-12-02'")
	o = read()
	if group(o, "api_metrics")["state"] != "NOT_CONNECTED" || group(o, "database_query_metrics")["state"] != "NOT_CONNECTED" {
		t.Fatal(o)
	}
}
