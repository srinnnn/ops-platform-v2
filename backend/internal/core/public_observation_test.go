package core

import (
	"encoding/json"
	"net/url"
	"testing"
	"time"
)

func TestPublicObservationExceptionsAndDomains(t *testing.T) {
	start := time.Date(2025, 1, 1, 0, 0, 0, 0, auditShanghai)
	q := url.Values{"brand_id": {"b"}, "application_id": {"a"}, "module_id": {"P4"}}
	item := map[string]string{"exception_id": "e", "brand_id": "b", "application_id": "a", "module_id": "P4", "status": "OPEN", "kind": "UNKNOWN", "task_ref": "task", "observed_at": "2024-12-31T16:00:00Z"}
	valid := func() bool { _, ok := validBusinessException(item, q, start, start.AddDate(0, 0, 1)); return ok }
	if !valid() {
		t.Fatal("Shanghai midnight excluded")
	}
	for key, value := range map[string]string{"brand_id": "other", "module_id": "P3", "application_id": "other", "observed_at": "2025-01-01T16:00:00Z", "private": "hidden", "task_ref": ""} {
		prev, exists := item[key]
		item[key] = value
		if valid() {
			t.Fatal(key)
		}
		if exists {
			item[key] = prev
		} else {
			delete(item, key)
		}
	}
	metric := map[string]any{"metric_id": "accuracy", "label": "Accuracy", "unit": "PERCENT", "value": 0}
	for _, v := range []any{nil, 0, 100, 100.1, -1} {
		metric["value"] = v
		rows, ok := decodeDomainMetrics(mustJSON([]any{metric}))
		if ok != (v == nil || v == 0 || v == 100) || ok && ((rows[0].Value == nil) != (v == nil)) {
			t.Fatal(v, rows)
		}
	}
	metric["value"] = 0
	if _, ok := decodeDomainMetrics(mustJSON([]any{metric, metric})); ok {
		t.Fatal("duplicate metric")
	}
}

func TestPublicObservationRuntime(t *testing.T) {
	day := time.Date(2025, 1, 1, 0, 0, 0, 0, auditShanghai)
	event := map[string]any{"id": "a", "occurred_at": day, "service": "P4", "category": "DISPATCH", "severity": "WARNING", "request_id": nil, "status": "OPEN"}
	read := func(events ...any) (runtimeAlerts, error) {
		return parseRuntimeAlerts(mustJSON(events), day, day, day.Add(time.Hour))
	}
	if r, err := read(event); err != nil || r.State != "AVAILABLE" || len(r.Items) != 1 {
		t.Fatal(r, err)
	}
	if _, err := read(event, event); err == nil {
		t.Fatal("duplicate alert")
	}
	event["occurred_at"] = day.Add(2 * time.Hour)
	if _, err := read(event); err == nil {
		t.Fatal("future alert")
	}
	data := map[string]json.RawMessage{"p95_ms": []byte("null")}
	if value, ok := runtimePercentile(data, "p95_ms", 0); !ok || value != nil {
		t.Fatal("no observations")
	}
	data["p95_ms"] = []byte("0")
	if _, ok := runtimePercentile(data, "p95_ms", 0); ok {
		t.Fatal("invented zero latency")
	}
	if value, ok := runtimePercentile(data, "p95_ms", 1); !ok || value == nil || *value != 0 {
		t.Fatal("measured zero latency lost")
	}
}

func TestPublicObservationEffort(t *testing.T) {
	a := testApp(t)
	day := time.Date(2025, 1, 1, 0, 0, 0, 0, auditShanghai)
	if r := a.humanEffort(a.DB, &day, day, "b", "P4"); r.State != "NOT_CONNECTED" || r.Count != nil || r.Saved != nil {
		t.Fatal(r)
	}
	groups := map[operationKey]*effortOperation{}
	page := &effortSamplePage{Operation: "review"}
	sample := map[string]any{"operation_id": "review", "operation_name": "Review", "task_ref": "one", "baseline_version": "v1", "execution_ref": "dispatch", "result_ref": "result", "machine_ms": 120}
	add := func(n int64) error {
		return collectEffortOperation(groups, mustJSON(sample), n, "b", "P4", day, 100, 140, page)
	}
	if err := add(2); err == nil {
		t.Fatal("duplicate task reference")
	}
	if err := add(1); err != nil {
		t.Fatal(err)
	}
	sample["task_ref"] = "two"
	sample["machine_ms"] = nil
	if err := add(1); err != nil {
		t.Fatal(err)
	}
	g := groups[operationKey{"b", "P4", "review"}]
	if g == nil || g.Count != 2 || g.Baseline-g.Intervention != -80 || g.Machine != nil || len(page.Items) != 2 {
		t.Fatal(g, page)
	}
	delete(sample, "baseline_version")
	if err := add(1); err == nil {
		t.Fatal("missing baseline version")
	}
}
