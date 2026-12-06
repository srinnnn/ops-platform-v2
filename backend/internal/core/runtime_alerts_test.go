package core

import "testing"

func TestRuntimeAlertsPostgres(t *testing.T) {
	app, tx := localOutcomePostgres(t)
	const path = "/admin/runtime-status?from=2025-01-01&to=2025-01-02"
	check := func(path, state string, count int) []any {
		t.Helper()
		out := mgRequest(t, app, "GET", path, "admin", "", nil, 200)
		if out["database_pool"].(map[string]any)["last_successful_probe_at"] == nil {
			t.Fatal("lost live database probe")
		}
		alerts := out["alerts"].(map[string]any)
		items := alerts["items"].([]any)
		if alerts["state"] != state || len(items) != count {
			t.Fatalf("expected %s %d: %v", state, count, alerts)
		}
		return items
	}
	exec := func(s string) {
		t.Helper()
		if err := tx.Exec(s).Error; err != nil {
			t.Fatal(err)
		}
	}
	check(path, "NOT_CONNECTED", 0)
	app.Config.RuntimeAlertsView = true
	check(path, "UNAVAILABLE", 0)
	exec("CREATE TABLE synthetic_alerts(from_date DATE,to_date DATE,complete boolean, items JSONB)")
	exec("CREATE VIEW public.ops_runtime_alert_snapshots AS SELECT * FROM synthetic_alerts")
	check(path, "NOT_CONNECTED", 0)
	exec("INSERT INTO synthetic_alerts VALUES ('2025-01-01','2025-01-02',false,'[]')")
	check(path, "NOT_CONNECTED", 0)
	exec("UPDATE synthetic_alerts SET complete=true")
	check(path, "NO_DATA", 0)
	const item = `{"id":"alert-1","occurred_at":"2024-12-31T16:00:00Z","service":"CORE","category":"LATENCY","severity":"WARNING","request_id":null,"status":"OPEN"}`
	exec("UPDATE synthetic_alerts SET items='[" + item + "]'")
	items := check(path, "AVAILABLE", 1)
	row := items[0].(map[string]any)
	if row["category"] != "响应延迟" || row["severity"] != "警告" || row["status"] != "待核查" {
		t.Fatal(row)
	}
	check("/admin/runtime-status?from=2025-01-01&to=2025-01-01", "NOT_CONNECTED", 0)
	for _, service := range []string{"P1", "P2", "P3", "P4"} {
		exec("UPDATE synthetic_alerts SET items=jsonb_build_array('" + item + "'::jsonb || jsonb_build_object('service','" + service + "'))")
		if check(path, "AVAILABLE", 1)[0].(map[string]any)["service"] != service+" Functions" {
			t.Fatal(service)
		}
	}
	mgRequest(t, app, "GET", path, "user", "", nil, 403)
	for _, patch := range []string{`{"service":"private free text"}`, `{"message":"private log"}`, `{"occurred_at":"2025-01-02T16:00:00Z"}`, `{"request_id":"https://private.example"}`, `{"severity":null}`} {
		exec("UPDATE synthetic_alerts SET items=jsonb_build_array('" + item + "'::jsonb || '" + patch + "'::jsonb)")
		check(path, "UNAVAILABLE", 0)
	}
	exec("UPDATE synthetic_alerts SET items='[" + item + "," + item + "]'")
	check(path, "UNAVAILABLE", 0)
	exec("UPDATE synthetic_alerts SET items='[]'")
	exec("INSERT INTO synthetic_alerts SELECT * FROM synthetic_alerts")
	check(path, "UNAVAILABLE", 0)
}
