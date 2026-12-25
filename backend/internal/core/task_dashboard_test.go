package core

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func taskDashboardSnapshot(pilot taskDashboardPilot, asOf time.Time) map[string]any {
	window := taskMetricWindow(asOf)
	coverage := unavailableTaskMetricCoverage(pilot.module, pilot.config.BrandID, pilot.config.ApplicationID)
	out := map[string]any{
		"as_of": asOf, "date": window.Date, "timezone": window.Timezone,
		"window_start": window.WindowStart, "window_end": window.WindowEnd,
		"brand_id": pilot.config.BrandID, "application_id": pilot.config.ApplicationID, "coverage": coverage,
	}
	for _, key := range taskMetricKeys {
		coverage.Metrics[key] = taskMetricAvailable
		out[key] = 0
	}
	return out
}

func TestTaskDashboardReadsAuthorizedPilotSources(t *testing.T) {
	const path = "/statistics/task-summary"
	base := testApp(t)
	brand := mgSeed(t, base)
	mgWrite(t, base, "POST", "/applications", map[string]any{"application_id": "review", "module_id": "P4", "name": "复查", "actions": []string{"view"}}, 201)
	mgWrite(t, base, "PUT", "/brands/"+brand+"/applications/review", map[string]any{"module_id": "P4", "enabled": true, "expected_revision": 0, "reason": "pilot"}, 200)
	vault := &MemoryVault{Values: map[string]string{"synthetic-p1": "test-p1", "synthetic-p4": "test-p4"}}
	settings := &TaskDashboardConfig{
		P1: &TaskMetricsSourceConfig{BrandID: brand, ApplicationID: "daily", SecretRef: "synthetic-p1"},
		P4: &TaskMetricsSourceConfig{BrandID: brand, ApplicationID: "review", SecretRef: "synthetic-p4"},
	}
	var p4Mode atomic.Int32
	var calls atomic.Int32
	var redirected atomic.Int32
	redirect := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		redirected.Add(1)
	}))
	defer redirect.Close()
	pilots := settings.pilots()
	shared := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		var pilot taskDashboardPilot
		switch r.URL.Path {
		case pilots[0].path:
			pilot = pilots[0]
			if r.Header.Get("Authorization") != "Bearer test-p1" {
				t.Error("wrong P1 credential")
			}
		case pilots[1].path:
			pilot = pilots[1]
			if r.Header.Get("Authorization") != "Bearer test-p4" {
				t.Error("wrong P4 credential")
			}
			if p4Mode.Load() == 1 {
				http.Error(w, "unsupported source", 503)
				return
			}
			if p4Mode.Load() == 2 {
				http.Redirect(w, r, redirect.URL, 302)
				return
			}
		default:
			t.Error("unexpected upstream path")
			w.WriteHeader(404)
			return
		}

		if r.Method != "GET" || r.Header.Get("X-Synthetic-Identity") != "" || r.Header.Get("Cookie") != "" ||
			r.URL.Query().Get("brand_id") != brand || r.URL.Query().Get("application_id") != pilot.config.ApplicationID ||
			len(r.URL.Query()) != 2 {
			t.Error("incorrect upstream authorization or scope")
		}
		out := taskDashboardSnapshot(pilot, now())
		if pilot.module == "P4" {
			out["created_task_count"] = 5
			out["running_application_count"] = 1
		}
		_ = json.NewEncoder(w).Encode(out)
	}))
	defer shared.Close()
	settings.P1.Origin, settings.P4.Origin = shared.URL, shared.URL
	config := base.Config
	config.TaskDashboard = settings
	app, err := NewApp(config, base.DB, vault, base.Identity)
	if err != nil {
		t.Fatal(err)
	}

	mgRequest(t, app, "GET", path, "", "", nil, 401)
	mgRequest(t, app, "GET", path, "user", "", nil, 403)
	mgRequest(t, app, "GET", path+"?brand_id=outside", "admin", "", nil, 422)
	if calls.Load() != 0 {
		t.Fatal("unauthorized requests reached business container")
	}
	body := mgRequest(t, app, "GET", path, "admin", "", nil, 200)
	sources := body["sources"].([]any)
	p1 := sources[0].(map[string]any)
	p4 := sources[1].(map[string]any)
	totals := body["totals"].(map[string]any)
	if p1["created_task_count"] != float64(0) || p1["status"] != "AVAILABLE" ||
		p4["created_task_count"] != float64(5) || p4["as_of"] == nil ||
		totals["created_task_count"] != float64(5) || totals["running_application_count"] != float64(1) {
		t.Fatal("successful pilot counts or zero incorrectly represented", body)
	}
	if body["coverage"].(map[string]any)["platform_wide"] != false {
		t.Fatal("pilot response claims full-platform coverage")
	}

	for _, mode := range []int32{1, 2} {
		p4Mode.Store(mode)
		body = mgRequest(t, app, "GET", path, "admin", "", nil, 200)
		sources = body["sources"].([]any)
		p1 = sources[0].(map[string]any)
		p4 = sources[1].(map[string]any)
		totals = body["totals"].(map[string]any)
		coverage := body["coverage"].(map[string]any)["metrics"].(map[string]any)
		if p1["created_task_count"] != float64(0) || p4["created_task_count"] != nil ||
			totals["created_task_count"] != nil || coverage["created_task_count"] != "PARTIAL" {
			t.Fatal("working source lost, or partial snapshot reported a total", body)
		}
	}
	if redirected.Load() != 0 {
		t.Fatal("outbound dashboard request followed a redirect")
	}
	p4Mode.Store(0)
	if err := base.DB.Model(&BrandApplication{}).Where("brand_id = ? AND application_id = ?", brand, "review").Update("active", false).Error; err != nil {
		t.Fatal(err)
	}
	before := calls.Load()
	mgRequest(t, app, "GET", path, "admin", "", nil, 200)
	if calls.Load()-before != 1 {
		t.Fatal("disabled pilot received credentials or a metric request")
	}
	if err := base.DB.Model(&Brand{}).Where("id = ?", brand).Update("status", "INACTIVE").Error; err != nil {
		t.Fatal(err)
	}
	mgRequest(t, app, "GET", path, "admin", "", nil, 503)
	mgRequest(t, base, "GET", path, "admin", "", nil, 503)
}

func TestTaskDashboardSnapshotBoundsAndUnknown(t *testing.T) {
	settings := &TaskDashboardConfig{P1: &TaskMetricsSourceConfig{BrandID: "brand", ApplicationID: "daily"}}
	pilot := settings.pilots()[0]
	midnight := time.Date(2026, 11, 23, 0, 0, 0, 0, auditShanghai)
	for _, tc := range []struct{ source, want string }{
		{pilot.module, taskMetricAvailable}, {pilot.source, taskMetricAvailable},
		{"other-daily-report", taskMetricUnavailable}, {"P4", taskMetricUnavailable}, {"", taskMetricUnavailable},
	} {
		input := taskDashboardSnapshot(pilot, midnight)
		coverage := input["coverage"].(taskMetricCoverage)
		coverage.Source = tc.source
		input["coverage"] = coverage
		raw, err := json.Marshal(input)
		if err != nil {
			t.Fatal(err)
		}
		if got := parseTaskMetricSource(raw, pilot).Status; got != tc.want {
			t.Fatalf("metrics source %q returned %s, want %s", tc.source, got, tc.want)
		}
	}
	previousDay := taskDashboardSnapshot(pilot, midnight.Add(-time.Second))
	previousDay["created_task_count"] = 9
	raw, err := json.Marshal(previousDay)
	if err != nil {
		t.Fatal(err)
	}
	stale := parseTaskMetricSource(raw, pilot).fresh(midnight, taskDashboardMaxAge)
	if stale.Status != "STALE" || stale.AsOf == nil || stale.CreatedTaskCount != nil {
		t.Fatal("previous day lost provenance or contributed today's data", stale)
	}

	freshCase := taskDashboardSnapshot(pilot, midnight)
	freshCase["created_task_count"] = nil
	freshCase["coverage"].(taskMetricCoverage).Metrics["created_task_count"] = "PARTIAL"
	raw, _ = json.Marshal(freshCase)
	fresh := parseTaskMetricSource(raw, pilot).fresh(midnight, taskDashboardMaxAge)
	if fresh.Status != "PARTIAL" || fresh.CreatedTaskCount != nil || fresh.QueuedTaskCount == nil || *fresh.QueuedTaskCount != 0 {
		t.Fatal("snapshot degraded verified zero or populated partial metric", fresh)
	}
	for name, mutate := range map[string]func(map[string]any){
		"wrong brand":                        func(in map[string]any) { in["brand_id"] = "outside" },
		"wrong day":                          func(in map[string]any) { in["date"] = "2026-11-22" },
		"incorrect window":                   func(in map[string]any) { in["window_end"] = midnight.Add(time.Hour) },
		"decimal count":                      func(in map[string]any) { in["queued_task_count"] = 1.5 },
		"negative count":                     func(in map[string]any) { in["queued_task_count"] = -1 },
		"multiple applications in one pilot": func(in map[string]any) { in["running_application_count"] = 2 },
		"missing metric":                     func(in map[string]any) { delete(in, "queued_task_count") },
		"missing coverage":                   func(in map[string]any) { delete(in, "coverage") },
	} {
		t.Run(name, func(t *testing.T) {
			input := taskDashboardSnapshot(pilot, midnight)
			mutate(input)
			raw, _ := json.Marshal(input)
			if parsed := parseTaskMetricSource(raw, pilot); parsed.AsOf != nil || parsed.Status != "UNAVAILABLE" {
				t.Fatal("malformed snapshot was accepted", parsed)
			}
		})
	}
}

func TestTaskDashboardConfigRejectsUnsafeSources(t *testing.T) {
	valid := TaskMetricsSourceConfig{
		Origin: "https://pilot.example.test", BrandID: "pilot-brand", ApplicationID: "app", SecretRef: "synthetic-p1",
	}
	config := Config{Mode: "production", TaskDashboard: &TaskDashboardConfig{P1: &valid}, DatabaseSecretRef: "unrelated"}
	if err := config.validateTaskDashboard(); err != nil {
		t.Fatal(err)
	}
	for _, suffix := range []string{"/old", "?other=true", "#", "/%2f", "#fragment"} {
		src := valid
		src.Origin += suffix
		config.TaskDashboard.P1 = &src
		if config.validateTaskDashboard() == nil {
			t.Fatal("accepted origin suffix", suffix)
		}
	}
	for _, origin := range []string{"http://127.0.0.1:8000", "https://user@pilot.example.test", "https://pilot.example.test?"} {
		src := valid
		src.Origin = origin
		config.TaskDashboard.P1 = &src
		if config.validateTaskDashboard() == nil {
			t.Fatal("accepted unsafe origin", origin)
		}
	}
	src := valid
	src.SecretRef = config.DatabaseSecretRef
	config.TaskDashboard.P1 = &src
	if err := config.validateTaskDashboard(); err == nil || strings.Contains(err.Error(), src.SecretRef) {
		t.Fatal("accepted or disclosed reserved credential reference", err)
	}
}
