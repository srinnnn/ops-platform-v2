package core

import (
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestSITBusinessCallbacksOverTLS(t *testing.T) {
	a := seedLegacyApp(t, "view", "execute")
	mgWrite(t, a, "POST", "/employees/user/grants", map[string]any{"brand_id": "77777777777777777777777777777777", "module_id": "P4", "application_id": "p4-legacy-review", "actions": []string{"view"}, "expected_revision": 1, "reason": "fixture"}, 201)
	if err := MigrateTaskBindings(a.DB); err != nil {
		t.Fatal(err)
	}
	if err := MigrateTaskWorkspaces(a.DB); err != nil {
		t.Fatal(err)
	}
	legacy := taskWorkspaceScopeKey{"P1", legacyDailyApp, "77777777777777777777777777777777"}
	scopes := []taskWorkspaceScopeKey{legacy, legacyWorkspaceScope, {"P4", "p4-paired-review", "11111111111111111111111111111111"}, {"P4", "p4-paired-review", "22222222222222222222222222222222"}}
	scopes = append(scopes,
		taskWorkspaceScopeKey{"P1", pairedDailyWorkspaceApp, "11111111111111111111111111111111"},
		taskWorkspaceScopeKey{"P1", pairedDailyWorkspaceApp, "22222222222222222222222222222222"},
		taskWorkspaceScopeKey{"P4", "p4-coupon-review", "44444444444444444444444444444444"},
		taskWorkspaceScopeKey{"P4", "p4-workbook-review", "55555555555555555555555555555555"},
		taskWorkspaceScopeKey{"P4", "document-price-audit", "66666666666666666666666666666666"})
	cfg := a.Config
	cfg.EnableLocal = false
	cfg.SharedNASRoot = t.TempDir()
	cfg.SharedWorkload = &SharedWorkloadConfig{ServiceID: "fixture", VerifierRef: "service", SigningKeyRef: "signing", WorkspaceVerifierRef: "legacy"}
	serviceToken := portableTestProof(t)
	vault := &MemoryVault{Values: map[string]string{"service": textHash(serviceToken), "signing": base64.StdEncoding.EncodeToString([]byte(strings.Repeat("s", 32)))}}
	tokens := map[taskWorkspaceScopeKey]string{}
	for _, s := range scopes {
		token := portableTestProof(t)
		tokens[s] = token
		if s == legacyWorkspaceScope {
			vault.Values["legacy"] = textHash(token)
			continue
		}
		ref := "fixture-" + strings.ToLower(s.module) + "-" + s.brand[:8]
		ws := TaskWorkspaceScope{ModuleID: s.module, ApplicationID: s.application, BrandID: s.brand, VerifierRef: ref}
		if s == legacy {
			ws.Report = "daily"
		}
		vault.Values[ref] = textHash(token)
		cfg.SharedWorkload.WorkspaceScopes = append(cfg.SharedWorkload.WorkspaceScopes, ws)
		if s.application == "p4-paired-review" || s.application == "p4-coupon-review" {
			cfg.SharedWorkload.ReviewPilots = append(cfg.SharedWorkload.ReviewPilots, ReviewPilotScope{BrandID: s.brand, ApplicationID: s.application})
		}
	}
	retiredProfile := *cfg.SharedWorkload
	retiredProfile.CouponCollection = &ReviewPilotScope{BrandID: "44444444444444444444444444444444", ApplicationID: "p4-coupon-review"}
	if err := retiredProfile.validateWorkspaceScopes(nil); err == nil || err.Error() != "INVALID_COUPON_COLLECTION_SCOPE" {
		t.Fatal("a registered review must not be enrolled as a collection-only application")
	}
	core, err := NewApp(cfg, a.DB, vault, &SessionIdentity{})
	if err != nil {
		t.Fatal(err)
	}
	upstream := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Error("callback unexpectedly reached an upstream business handler")
		w.WriteHeader(http.StatusBadGateway)
	}))
	defer upstream.Close()
	private := httptest.NewTLSServer(core.registerExportShops(upstream.Client(), upstream.URL))
	defer private.Close()
	var internal *httptest.Server
	if basePlatformDelivery {
		internal = httptest.NewTLSServer(historicalAuthorizationHandler(t, core))
		defer internal.Close()
	}
	call := func(server *httptest.Server, method, path, bearer string) (int, string) {
		t.Helper()
		r, err := http.NewRequest(method, server.URL+"/api/core/v1"+path, nil)
		if err != nil {
			t.Fatal(err)
		}
		if bearer != "" {
			r.Header.Set("Authorization", "Bearer "+bearer)
		}
		response, err := server.Client().Do(r)
		if err != nil {
			t.Fatal(err)
		}
		defer response.Body.Close()
		body, err := io.ReadAll(response.Body)
		if err != nil {
			t.Fatal(err)
		}
		var result struct{ Error struct{ Code string } }
		_ = json.Unmarshal(body, &result)
		if response.StatusCode == 503 {
			var reply map[string]any
			if err := json.Unmarshal(body, &reply); err != nil {
				t.Fatal(err)
			}
			requireClosedBusinessRoute(t, reply)
		}
		return response.StatusCode, result.Error.Code
	}
	workspace := func(s taskWorkspaceScopeKey) string {
		return "/service-task-workspaces/" + s.module + "/" + s.application + "/" + s.brand + "/tasks"
	}
	query := func(s taskWorkspaceScopeKey) string {
		return "/me/permissions?" + (url.Values{"brand_id": {s.brand}, "module_id": {s.module}, "application_id": {s.application}}).Encode()
	}
	check := func(method, path, bearer string, expected int) {
		t.Helper()
		got, detail := call(private, method, path, bearer)
		if got != expected {
			t.Fatalf("%s %s: got %d (%s) want %d", method, path, got, detail, expected)
		}
	}
	// The private listener deliberately omits P1 routes. Exercise Core's
	// separate rule handler with the same three credentials as the DB suite.
	checkMissingHistoricalRules(t, core, workspace(legacy), serviceToken, tokens[legacy])
	for _, s := range scopes {
		path := workspace(s)
		if s.module == "P1" {
			// Historical scopes can still have matching credentials. None should
			// make an application-specific route available on the private listener.
			if !matchesWorkloadBearer(tokens[s], core.taskWorkspaceGrants[s].verifier) {
				t.Fatal("missing historical scope credential")
			}
			for _, bearer := range []string{"", tokens[s]} {
				for _, op := range []struct{ method, suffix string }{
					{"GET", ""}, {"POST", ""}, {"GET", "/job"}, {"PUT", "/job"},
					{"GET", "/job/report-rules"}, {"GET", "/job/files/op"},
					{"PUT", "/job/files/op"}, {"GET", "/job/files/op/content"},
				} {
					check(op.method, path+op.suffix, bearer, 404)
				}
				check("GET", query(s), bearer, 403)
				dict := "/brands/" + s.brand + "/field-dictionary?application_id=" + s.application + "&report=daily"
				for _, suffix := range []string{"", "&catalog_version=synthetic", "&report=another", "&extra=1"} {
					check("GET", dict+suffix, bearer, 404)
				}
			}
			continue
		}
		other := tokens[legacyWorkspaceScope]
		if s == legacyWorkspaceScope {
			other = tokens[legacy]
		}
		check("GET", path, "", 401)
		check("GET", path+"/job", "", 401)
		for _, op := range []struct{ method, suffix string }{{"POST", ""}, {"PUT", "/job"}} {
			// With the correct verifier an empty body must reach input validation.
			for _, probe := range []struct {
				token string
				want  int
				code  string
			}{{"", 401, "UNAUTHENTICATED"}, {other, 403, "PERMISSION_DENIED"}, {tokens[s], 422, "VALIDATION_ERROR"}} {
				route := path + op.suffix
				checkTasks := unchangedRows[serviceTaskWorkspace](t, core)
				checkBindings := unchangedRows[serviceTaskBinding](t, core)
				server := private
				if basePlatformDelivery {
					check(op.method, route, probe.token, 503)
					checkTasks()
					checkBindings()
					t.Logf("base private TLS %s %s: 503 NOT_APPLIED, workspaces and bindings unchanged", op.method, route)
					server = internal
				}
				got, detail := call(server, op.method, route, probe.token)
				if got != probe.want || detail != probe.code {
					t.Fatalf("%s %s: got %d (%s) want %d (%s)", op.method, route, got, detail, probe.want, probe.code)
				}
				if server == internal {
					t.Logf("internal TLS handler %s %s: %d (%s)", op.method, route, got, detail)
				}
				checkTasks()
				checkBindings()
			}
		}
		check("GET", query(s), "", 401)
		check("GET", path+"?employee_id=user&cursor=0", other, 403)
	}
	check("GET", workspace(legacyWorkspaceScope)+"?employee_id=user&cursor=0", tokens[legacyWorkspaceScope], 200)
	session := newID()
	if err := a.DB.Create(&LoginSession{EmployeeID: "user", SessionHash: textHash(session), CSRFHash: textHash(newID()), Active: true, ExpiresAt: now().Add(time.Hour)}).Error; err != nil {
		t.Fatal(err)
	}
	request, err := http.NewRequest("GET", private.URL+"/api/core/v1"+query(legacyWorkspaceScope), nil)
	if err != nil {
		t.Fatal(err)
	}
	request.AddCookie(&http.Cookie{Name: sessionCookie, Value: session})
	reply, err := private.Client().Do(request)
	if err != nil {
		t.Fatal(err)
	}
	var granted struct {
		EmployeeID  string `json:"employee_id"`
		BrandID     string `json:"brand_id"`
		Permissions []Permission
	}
	err = json.NewDecoder(reply.Body).Decode(&granted)
	reply.Body.Close()
	if err != nil || reply.StatusCode != 200 || granted.EmployeeID != "user" || granted.BrandID != "77777777777777777777777777777777" || len(granted.Permissions) != 1 || granted.Permissions[0] != (Permission{"P4", "p4-legacy-review", "view"}) {
		t.Fatalf("missing original employee grant %d %v", reply.StatusCode, granted)
	}

	for _, route := range []struct{ method, suffix string }{{"GET", "/job/report-rules"}, {"GET", "/job/files/op"}, {"PUT", "/job/files/op"}, {"GET", "/job/files/op/content"}} {
		check(route.method, workspace(legacyWorkspaceScope)+route.suffix, "", 404)
	}
	for _, b := range []string{"11111111111111111111111111111111", "22222222222222222222222222222222"} {
		path := "/p3-sort-collections/" + b + "/" + strings.Repeat("a", 64)
		check("GET", query(taskWorkspaceScopeKey{"P3", "retired-sort", b}), "", 403)
		check("GET", path, "", 404)
		check("PUT", path+"/request", "", 404)
		check("PUT", path+"/capture", "", 404)
	}
	price := taskWorkspaceScopeKey{"P3", "p3-export-price-adjustment", "33333333333333333333333333333333"}
	check("GET", query(price), "", 403)
	check("GET", query(price)+"&module_id=P3", "", 403)
	check("GET", query(taskWorkspaceScopeKey{"P3", "retired-sort", "33333333333333333333333333333333"}), "", 403)
	check("GET", query(taskWorkspaceScopeKey{"P4", "document-price-audit", "11111111111111111111111111111111"}), "", 403)
	check("GET", "/p3-sort-collections/"+"33333333333333333333333333333333"+"/job", "", 404)
	check("GET", "/document-pdf/job/file/content", "", 401)
	check("GET", "/audit-events", "", 404)
}

func TestPrivateListenerRejectsAuthenticatedImageAccess(t *testing.T) {
	seed := testApp(t)
	const own, other, appID = "own-store", "other-store", "p2-test-images"
	actions := []string{"view", "workbench.post"}
	mgWrite(t, seed, "POST", "/applications", map[string]any{"application_id": appID, "module_id": "P2", "name": "Synthetic images", "actions": actions}, 201)
	for _, id := range []string{own, other} {
		if err := seed.DB.Create(&Brand{ID: id, Name: id, Status: "ACTIVE", Epoch: 1, Revision: 1}).Error; err != nil {
			t.Fatal(err)
		}
		mgWrite(t, seed, "PUT", "/brands/"+id+"/applications/"+appID, map[string]any{"module_id": "P2", "enabled": true, "expected_revision": 0, "reason": "fixture"}, 200)
	}
	for _, suffix := range []string{"", "/modules/P2"} {
		mgWrite(t, seed, "PUT", "/employees/user/brands/"+own+suffix, map[string]any{"active": true, "expected_revision": 0, "expected_brand_epoch": 1, "reason": "fixture"}, 200)
	}
	mgWrite(t, seed, "POST", "/employees/user/grants", map[string]any{"brand_id": own, "module_id": "P2", "application_id": appID, "actions": actions, "expected_revision": 1, "reason": "fixture"}, 201)
	session := newID()
	if err := seed.DB.Create(&LoginSession{EmployeeID: "user", SessionHash: textHash(session), CSRFHash: textHash(newID()), Active: true, ExpiresAt: now().Add(time.Hour)}).Error; err != nil {
		t.Fatal(err)
	}
	cfg := seed.Config
	cfg.EnableLocal = false
	cfg.SharedNASRoot = t.TempDir()
	a, err := NewApp(cfg, seed.DB, &MemoryVault{}, &SessionIdentity{})
	if err != nil {
		t.Fatal(err)
	}
	private := a.registerExportShops(http.DefaultClient, "https://fixture.invalid")
	check := func(h http.Handler, method, path string, want int) {
		t.Helper()
		r := httptest.NewRequest(method, "/api/core/v1"+path, nil)
		r.AddCookie(&http.Cookie{Name: sessionCookie, Value: session})
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != want {
			t.Fatalf("%s %s got %d want %d", method, path, w.Code, want)
		}
		if want == http.StatusOK {
			var reply struct {
				EmployeeID  string `json:"employee_id"`
				Permissions []Permission
			}
			if json.Unmarshal(w.Body.Bytes(), &reply) != nil || reply.EmployeeID != "user" || len(reply.Permissions) != len(actions) {
				t.Fatal("employee grant not established")
			}
		}
	}
	const query = "/me/permissions?module_id=P2&application_id=" + appID + "&brand_id="
	check(a, "GET", query+own, 200)
	check(private, "GET", query+own, 403)
	check(private, "GET", query+other, 403)
	check(private, "GET", "/audit-events", 404)
	path := "/fixture/workbench-images/" + newID()
	for _, h := range []http.Handler{a, private} {
		check(h, "GET", path, 404)
		check(h, "GET", path+"/content", 404)
		want := 404
		if h == a && basePlatformDelivery {
			want = 503
		}
		check(h, "PUT", path, want)
	}
}

func TestTaskDashboardNeverPollsRetiredReports(t *testing.T) {
	for _, appID := range []string{legacyDailyApp, pairedDailyWorkspaceApp} {
		t.Run(appID, func(t *testing.T) {
			base := testApp(t)
			brand := mgSeed(t, base)
			// Simulate an old, still enabled application and its original opening.
			if err := base.DB.Create(&Application{ID: appID, Name: "Old report", ModuleID: "P1", Actions: []string{"view"}, Active: true, Revision: 1}).Error; err != nil {
				t.Fatal(err)
			}
			if err := base.DB.Create(&BrandApplication{BrandID: brand, ApplicationID: appID, Active: true, Revision: 1}).Error; err != nil {
				t.Fatal(err)
			}
			var calls atomic.Int32
			old := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				calls.Add(1)
				w.WriteHeader(http.StatusServiceUnavailable)
			}))
			defer old.Close()
			cfg := base.Config
			cfg.TaskDashboard = &TaskDashboardConfig{P1: &TaskMetricsSourceConfig{
				Origin: old.URL, ApplicationID: appID, BrandID: brand, SecretRef: "test-metrics",
			}}
			app, err := NewApp(cfg, base.DB, &MemoryVault{Values: map[string]string{"test-metrics": "synthetic"}}, base.Identity)
			if err != nil {
				t.Fatal(err)
			}
			mgRequest(t, app, "GET", "/statistics/task-summary", "admin", "", nil, 503)
			if calls.Load() != 0 {
				t.Fatal("the retired report received an authenticated metrics request")
			}
			// A second available source must not disclose the retired scope.
			mgWrite(t, base, "POST", "/applications", map[string]any{"application_id": "review", "module_id": "P4", "name": "Review", "actions": []string{"view"}}, 201)
			mgWrite(t, base, "PUT", "/brands/"+brand+"/applications/review", map[string]any{"module_id": "P4", "enabled": true, "expected_revision": 0, "reason": "pilot"}, 200)
			cfg.TaskDashboard.P4 = &TaskMetricsSourceConfig{BrandID: brand, ApplicationID: "review", SecretRef: "test-review"}
			review := cfg.TaskDashboard.pilots()[1]
			live := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path != review.path || r.Header.Get("Authorization") != "Bearer review" {
					t.Error("invalid review metrics request")
				}
				_ = json.NewEncoder(w).Encode(taskDashboardSnapshot(review, now()))
			}))
			defer live.Close()
			cfg.TaskDashboard.P4.Origin = live.URL
			app, err = NewApp(cfg, base.DB, &MemoryVault{Values: map[string]string{"test-metrics": "synthetic", "test-review": "review"}}, base.Identity)
			if err != nil {
				t.Fatal(err)
			}
			body := mgRequest(t, app, "GET", "/statistics/task-summary", "admin", "", nil, 200)
			sources := body["sources"].([]any)
			p1 := sources[0].(map[string]any)
			if calls.Load() != 0 || p1["status"] != taskMetricUnavailable || p1["application_id"] != "" || p1["brand_id"] != "" ||
				sources[1].(map[string]any)["created_task_count"] != float64(0) ||
				body["totals"].(map[string]any)["created_task_count"] != nil ||
				body["coverage"].(map[string]any)["metrics"].(map[string]any)["created_task_count"] != taskMetricPartial {
				t.Fatal("retired report was visible or counted in the task summary", body)
			}
		})
	}
}

func TestTaskDashboardRejectsRetiredSourceAlias(t *testing.T) {
	settings := &TaskDashboardConfig{P1: &TaskMetricsSourceConfig{BrandID: "store", ApplicationID: "report"}}
	pilot := settings.pilots()[0]
	input := taskDashboardSnapshot(pilot, now())
	coverage := input["coverage"].(taskMetricCoverage)
	coverage.Source = strings.TrimPrefix(legacyDailyApp, "p1-")
	input["coverage"] = coverage
	raw, err := json.Marshal(input)
	if err != nil {
		t.Fatal(err)
	}
	if got := parseTaskMetricSource(raw, pilot); got.Status != taskMetricUnavailable || got.AsOf != nil {
		t.Fatal("accepted an application-specific source alias")
	}
}
