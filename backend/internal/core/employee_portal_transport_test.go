package core

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
)

// Reproduce previously granted access without allowing new registrations.
func seedHistoricalDailyAccess(t *testing.T, a *App, employee string, actions []string) {
	t.Helper()
	if err := a.DB.Create(&Application{ID: pairedDailyWorkspaceApp, ModuleID: "P1", Name: "fixture", Active: true, Actions: actions}).Error; err != nil {
		t.Fatal(err)
	}
	for _, brand := range []string{"11111111111111111111111111111111", "22222222222222222222222222222222"} {
		for _, v := range []any{
			&BrandApplication{BrandID: brand, ApplicationID: pairedDailyWorkspaceApp, Active: true},
			&BrandMembership{BrandID: brand, EmployeeID: employee, Epoch: 1, Active: true, Confirmed: true},
			&ModuleMembership{BrandID: brand, EmployeeID: employee, ModuleID: "P1", Epoch: 1, Active: true, Confirmed: true},
			&Grant{ID: newID(), EmployeeID: employee, BrandID: brand, ModuleID: "P1", ApplicationID: pairedDailyWorkspaceApp, Epoch: 1, Status: "ACTIVE", Actions: actions, StartsAt: syntheticGrantStart()},
		} {
			if err := a.DB.Create(v).Error; err != nil {
				t.Fatal(err)
			}
		}
	}
}

func TestEmployeeGatewayBehindPortalTLS(t *testing.T) {
	a, session := setupExportShopEmployee(t, "view", "execute")
	csrf := newID()
	if err := a.DB.Model(&LoginSession{}).Where("session_hash = ?", textHash(session)).Update("csrf_hash", textHash(csrf)).Error; err != nil {
		t.Fatal(err)
	}
	for _, brand := range []string{"11111111111111111111111111111111", "22222222222222222222222222222222"} {
		if err := a.DB.Create(&Brand{ID: brand, Name: "fixture", Status: "ACTIVE", Epoch: 1}).Error; err != nil {
			t.Fatal(err)
		}
	}
	seedHistoricalDailyAccess(t, a, "user", []string{"view", "execute", "file.upload", "file.download"})
	a.Config.SharedWorkload = &SharedWorkloadConfig{ServiceID: "fixture"}
	if err := MigrateTaskBindings(a.DB); err != nil {
		t.Fatal(err)
	}
	if err := MigrateTaskWorkspaces(a.DB); err != nil {
		t.Fatal(err)
	}
	scope := workspaceScope{service: "fixture", module: "P4", app: "p4-export-price-verification", brand: "33333333333333333333333333333333"}
	if err := a.DB.Create(&serviceTaskWorkspace{
		TaskKey: scope.key("task", "test"), OwnerKey: scope.key("owner", "user", "test"),
		EmployeeScope: scope.key("employee", "user"), TaskID: "test", EmployeeID: "user",
		CreationNonce: newID(), IdempotencyKey: "test", RequestSHA256: textHash("test"),
		Revision: 1, Payload: "{}", Summary: "{}",
	}).Error; err != nil {
		t.Fatal(err)
	}
	var upstreamHits atomic.Int32
	functions := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)
		login, err := r.Cookie(sessionCookie)
		if r.TLS == nil || err != nil || login.Value != session || r.Header.Get("X-Forwarded-Proto") != "" || r.Header.Get("Authorization") != "" {
			t.Error("Functions received invalid transport or identity")
		}
		if r.Method == "POST" && (r.Header.Get("Origin") != a.Config.PublicOrigin || r.Header.Get("X-CSRF-Token") != csrf) {
			t.Error("CSRF binding was lost")
		}
		if r.URL.Path == "/api/p4/v1/pilot-shops" {
			fmt.Fprint(w, `{"items":[]}`)
			return
		}
		fmt.Fprint(w, `{}`)
	}))
	defer functions.Close()
	private := httptest.NewTLSServer(a.registerExportShops(functions.Client(), functions.URL))
	defer private.Close()
	noRedirect := func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	private.Client().CheckRedirect = noRedirect
	gateway := func(handler http.Handler) *httptest.Server {
		t.Helper()
		core := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.TLS != nil {
				t.Error("expected the Portal to terminate TLS")
			}
			handler.ServeHTTP(w, r)
		}))
		t.Cleanup(core.Close)
		target, err := url.Parse(core.URL)
		if err != nil {
			t.Fatal(err)
		}
		server := httptest.NewTLSServer(httputil.NewSingleHostReverseProxy(target))
		t.Cleanup(server.Close)
		server.Client().CheckRedirect = noRedirect
		return server
	}
	portal := gateway(a)
	a.Config.PublicOrigin = portal.URL
	var internalPortal *httptest.Server
	if basePlatformDelivery {
		internalPortal = gateway(historicalAuthorizationHandler(t, a))
	}
	send := func(server *httptest.Server, method, path, login, origin string, withCSRF bool, status int, expectForward bool) {
		t.Helper()
		req, err := http.NewRequest(method, server.URL+path, nil)
		if err != nil {
			t.Fatal(err)
		}
		if login != "" {
			req.AddCookie(&http.Cookie{Name: sessionCookie, Value: login})
		}
		if withCSRF {
			req.Header.Set("X-CSRF-Token", csrf)
			req.AddCookie(&http.Cookie{Name: csrfCookie, Value: csrf})
		}
		req.Header.Set("Origin", origin)
		if login == "" || strings.HasSuffix(path, "/input") {
			req.Header.Set("X-Forwarded-Proto", "https")
		}
		req.Header.Set("X-Employee-ID", "admin")
		before := upstreamHits.Load()
		response, err := server.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer response.Body.Close()
		var expectedHits int32
		if expectForward {
			expectedHits = 1
		}
		if hits := upstreamHits.Load() - before; response.StatusCode != status || hits != expectedHits {
			t.Fatalf("%s %s: status %d expected %d, upstream calls %d expected %d", method, path, response.StatusCode, status, hits, expectedHits)
		}
		if status == 503 {
			var reply map[string]any
			if err := json.NewDecoder(response.Body).Decode(&reply); err != nil {
				t.Fatal(err)
			}
			requireClosedBusinessRoute(t, reply)
			t.Logf("base public TLS %s %s: 503 NOT_APPLIED, no upstream calls", method, path)
		}
		if server == internalPortal {
			t.Logf("internal TLS handler %s %s: %d, upstream calls %d", method, path, status, expectedHits)
		}
	}
	check := func(server *httptest.Server, method, path, login, origin string, withCSRF bool, status int, expectForward bool) {
		t.Helper()
		if basePlatformDelivery && server == portal && path != "/api/core/v1/me" {
			checkTasks := unchangedRows[serviceTaskWorkspace](t, a)
			checkBindings := unchangedRows[serviceTaskBinding](t, a)
			send(portal, method, path, login, origin, withCSRF, 503, false)
			checkTasks()
			checkBindings()
			// The private listener and the public identity endpoint keep their
			// real HTTP contracts. Only replay closed routes on the inner mux.
			server = internalPortal
		}
		send(server, method, path, login, origin, withCSRF, status, expectForward)
	}
	check(portal, "GET", "/api/core/v1/me", "", "", false, 401, false)
	check(portal, "GET", "/api/core/v1/me", session, "", false, 200, false)
	for _, path := range []string{ExportShopsPath, "/api/core/v1/export/tasks"} {
		check(portal, "GET", path, "", "", false, 401, false)
		check(portal, "GET", path, session, "", false, 200, true)
	}
	retry := "/api/core/v1/export/tasks/test/archive/retry"
	check(portal, "POST", retry, session, portal.URL, false, 403, false)
	check(portal, "POST", retry, session, "https://other.example.invalid", true, 403, false)
	check(portal, "POST", retry, session, portal.URL, true, 200, true)
	check(portal, "GET", "/api/core/v1/export/tasks/test/input", session, "", false, 404, false)

	// Neither entry point may reach the removed workers, even with a valid
	// session, both old shop grants, the correct origin and CSRF proof.
	for _, server := range []*httptest.Server{portal, private} {
		check(server, "POST", "/p1/other/"+pairedDailyWorkspaceApp+"/api/daily-reports", session, portal.URL, true, 404, false)
		for _, brand := range []string{"11111111111111111111111111111111", "22222222222222222222222222222222"} {
			path := "/p1/" + brand + "/" + pairedDailyWorkspaceApp
			check(server, "GET", path+"/", "", "", false, 404, false)
			for _, suffix := range []string{"", "/", "/api/daily-capabilities", "/api/daily-reports",
				"/api/daily-reports/submissions/key", "/api/daily-reports/test/result?authorization_id=test"} {
				check(server, "GET", path+suffix, session, "", false, 404, false)
			}
			for _, suffix := range []string{"daily-inputs", "daily-collections", "daily-reports", "daily-reports/test/resume"} {
				check(server, "POST", path+"/api/"+suffix, session, portal.URL, true, 404, false)
			}
		}
		combined := "/api/core/v1/paired-daily/combined-reports"
		check(server, "GET", combined, session, "", false, 404, false)
		check(server, "GET", combined+"/test", session, "", false, 404, false)
		check(server, "POST", combined, session, portal.URL, true, 404, false)
		check(server, "PATCH", combined+"/test/sources/other", session, portal.URL, true, 404, false)
		check(server, "PATCH", combined+"/test/draft", session, portal.URL, true, 404, false)
	}
	for _, brand := range []string{"11111111111111111111111111111111", "22222222222222222222222222222222"} {
		permissions := "/api/core/v1/me/permissions?module_id=P1&application_id=" + pairedDailyWorkspaceApp + "&brand_id=" + brand
		check(private, "GET", permissions, session, "", false, 403, false)
		workspace := "/api/core/v1/service-task-workspaces/P1/" + pairedDailyWorkspaceApp + "/" + brand + "/tasks"
		check(private, "GET", workspace, session, "", false, 404, false)
		check(private, "PUT", workspace+"/test/files/op", session, portal.URL, true, 404, false)
	}
	if err := a.DB.Model(&BrandMembership{}).Where("employee_id = ? AND brand_id = ?", "user", "33333333333333333333333333333333").Update("active", false).Error; err != nil {
		t.Fatal(err)
	}
	check(portal, "POST", retry, session, portal.URL, true, 404, false)
	if err := a.DB.Model(&LoginSession{}).Where("session_hash = ?", textHash(session)).Update("revoked", true).Error; err != nil {
		t.Fatal(err)
	}
	check(portal, "POST", retry, session, portal.URL, true, 401, false)
	check(portal, "GET", ExportShopsPath, session, "", false, 401, false)
}
