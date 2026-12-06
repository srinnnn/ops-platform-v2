package core

import (
	"encoding/json"
	"fmt"
	"testing"
)

func TestBusinessExceptionsPG(t *testing.T) {
	app, tx := localOutcomePostgres(t)
	const path = "/admin/business-exceptions?from=2025-01-01&to=2025-01-02"
	const filter = "&brand_id=b&application_id=a&module_id=P1"
	check := func(suffix, state string, total any, n int) {
		t.Helper()
		v := mgRequest(t, app, "GET", path+suffix, "admin", "", nil, 200)
		if v["state"] != state || v["total"] != total || len(v["items"].([]any)) != n {
			t.Fatal(v)
		}
	}
	exec := func(query string, args ...any) {
		t.Helper()
		if err := tx.Exec(query, args...).Error; err != nil {
			t.Fatal(err)
		}
	}
	check(filter, "NOT_CONNECTED", nil, 0)
	app.Config.BusinessExceptionsView = true
	mgRequest(t, app, "GET", path, "user", "", nil, 403)
	mgRequest(t, app, "GET", path, "", "", nil, 401)
	mgRequest(t, app, "GET", path, "admin", "", nil, 503)
	for _, bad := range []string{"&module_id=P5", "&brand_id=b&brand_id=c", "&extra=x"} {
		mgRequest(t, app, "GET", path+bad, "admin", "", nil, 422)
	}
	exec("CREATE TABLE synthetic_exceptions(from_date DATE,to_date DATE,brand_scope TEXT,application_scope TEXT,module_scope TEXT,complete BOOL,total BIGINT,items JSONB)")
	exec("CREATE VIEW public.ops_business_exception_snapshots AS SELECT * FROM synthetic_exceptions")
	check("", "NOT_CONNECTED", nil, 0)
	exec("INSERT INTO synthetic_exceptions VALUES ('2025-01-01','2025-01-02','b','a','P1',false,NULL,NULL)")
	check(filter, "NOT_CONNECTED", nil, 0)
	exec("UPDATE synthetic_exceptions SET complete=true,total=0,items='[]'")
	check(filter, "AVAILABLE", float64(0), 0)
	check("&brand_id=b", "NOT_CONNECTED", nil, 0)
	makeItem := func(i int) map[string]string {
		return map[string]string{"exception_id": fmt.Sprintf("e%d", i), "kind": []string{"UNKNOWN", "FAILED", "DELAYED", "EVENT_COVERAGE"}[i%4], "status": "OPEN", "observed_at": "2024-12-31T16:00:00Z", "brand_id": "b", "application_id": "a", "module_id": "P1", "event_ref": "public-1"}
	}
	set := func(items []map[string]string, total int) {
		t.Helper()
		raw, err := json.Marshal(items)
		if err != nil {
			t.Fatal(err)
		}
		exec("UPDATE synthetic_exceptions SET items=CAST(? AS jsonb), total=?", string(raw), total)
	}
	items := []map[string]string{}
	for i := 0; i < 50; i++ {
		items = append(items, makeItem(i))
	}
	set(items, 57)
	check(filter, "AVAILABLE", float64(57), 50)
	read := func() map[string]any { return mgRequest(t, app, "GET", path+filter, "admin", "", nil, 200) }
	checkAttention := func(unknown, p2, gaps any) {
		t.Helper()
		v := read()["attention_counts"].(map[string]any)
		if len(v) != 3 || v["unknown_results"] != unknown || v["p2_delayed_batches"] != p2 || v["event_coverage_gaps"] != gaps {
			t.Fatal(v)
		}
	}
	checkAttention(nil, nil, nil)
	if _, ok := read()["items"].([]any)[0].(map[string]any)["severity"]; ok {
		t.Fatal("legacy severity inferred")
	}
	exec("ALTER TABLE synthetic_exceptions ADD COLUMN attention_counts JSONB")
	exec("CREATE OR REPLACE VIEW public.ops_business_exception_snapshots AS SELECT * FROM synthetic_exceptions")
	checkAttention(nil, nil, nil)
	exec(`UPDATE synthetic_exceptions SET attention_counts='{"unknown_results":44,"p2_delayed_batches":0}'`)
	items[0]["severity"] = "WARNING"
	set(items, 57)
	checkAttention(float64(44), float64(0), nil)
	if read()["items"].([]any)[0].(map[string]any)["severity"] != "WARNING" {
		t.Fatal("missing source severity")
	}
	for _, bad := range []string{`{"unknown_results":-1}`, `{"p2_delayed_batches":4}`, `{"event_coverage_gaps":"raw"}`, `[]`} {
		exec("UPDATE synthetic_exceptions SET attention_counts=CAST(? AS jsonb)", bad)
		check(filter, "UNAVAILABLE", nil, 0)
	}
	exec("UPDATE synthetic_exceptions SET attention_counts=NULL")
	for _, bad := range []map[string]string{{"severity": "anything"}, {"event_ref": ""}, {"raw": "private"}, {"observed_at": "2025-01-02T16:00:00Z"}, {"brand_id": "other"}, {"application_id": "other"}, {"module_id": "P4"}, {"kind": "SYSTEM_ALERT"}, {"exception_id": "e1"}, {"observed_at": "2024-12-31T16:00:01Z", "exception_id": "e0"}} {
		base := makeItem(0)
		for k, v := range bad {
			base[k] = v
		}
		if bad["observed_at"] == "2024-12-31T16:00:01Z" {
			set([]map[string]string{makeItem(1), base}, 2)
		} else {
			set([]map[string]string{base, makeItem(1)}, 2)
		}
		check(filter, "UNAVAILABLE", nil, 0)
	}
	set(items[:1], 50)
	check(filter, "UNAVAILABLE", nil, 0)
	set(items[:1], 1)
	exec("INSERT INTO synthetic_exceptions SELECT * FROM synthetic_exceptions")
	check(filter, "UNAVAILABLE", nil, 0)
}
