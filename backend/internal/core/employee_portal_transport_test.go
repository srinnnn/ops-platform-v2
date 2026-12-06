package core

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
)

func TestEmployeeGatewayBehindPortalTLS(t *testing.T) {
	a, session := setupBAPEShopEmployee(t)
	csrf := newID()
	if err := a.DB.Model(&LoginSession{}).Where("session_hash = ?", textHash(session)).Update("csrf_hash", textHash(csrf)).Error; err != nil {
		t.Fatal(err)
	}
	actions := []string{"view", "execute", "file.upload"}
	if err := a.DB.Create(&Application{ID: anfHcoDailyWorkspaceApp, ModuleID: "P1", Name: "fixture", Active: true, Actions: actions}).Error; err != nil {
		t.Fatal(err)
	}
	for _, brand := range []string{anfToolkitBrand, hcoToolkitBrand} {
		for _, v := range []any{
			&Brand{ID: brand, Name: "fixture", Status: "ACTIVE", Epoch: 1},
			&BrandApplication{BrandID: brand, ApplicationID: anfHcoDailyWorkspaceApp, Active: true},
			&BrandMembership{BrandID: brand, EmployeeID: "user", Epoch: 1, Active: true, Confirmed: true},
			&ModuleMembership{BrandID: brand, EmployeeID: "user", ModuleID: "P1", Epoch: 1, Active: true, Confirmed: true},
			&Grant{ID: newID(), EmployeeID: "user", BrandID: brand, ModuleID: "P1", ApplicationID: anfHcoDailyWorkspaceApp, Epoch: 1, Status: "ACTIVE", Actions: actions, StartsAt: syntheticGrantStart()},
		} {
			if err := a.DB.Create(v).Error; err != nil {
				t.Fatal(err)
			}
		}
	}
	a.Config.SharedWorkload = &SharedWorkloadConfig{ServiceID: "fixture"}
	if err := MigrateTaskBindings(a.DB); err != nil {
		t.Fatal(err)
	}
	if err := MigrateTaskWorkspaces(a.DB); err != nil {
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
	a.registerBAPEShops(functions.Client(), functions.URL)
	publicCore := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.TLS != nil {
			t.Error("expected the Portal to terminate TLS")
		}
		a.ServeHTTP(w, r)
	}))
	defer publicCore.Close()
	target, err := url.Parse(publicCore.URL)
	if err != nil {
		t.Fatal(err)
	}
	portal := httptest.NewTLSServer(httputil.NewSingleHostReverseProxy(target))
	defer portal.Close()
	a.Config.PublicOrigin = portal.URL
	check := func(method, path, login, origin string, withCSRF bool, status int, expectForward bool) {
		t.Helper()
		req, err := http.NewRequest(method, portal.URL+path, nil)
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
		response, err := portal.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		response.Body.Close()
		if response.StatusCode != status || (upstreamHits.Load() != before) != expectForward {
			t.Fatalf("%s %s: status %d expected %d, forwarded %v expected %v", method, path, response.StatusCode, status, upstreamHits.Load() != before, expectForward)
		}
	}
	daily := "/p1/" + anfToolkitBrand + "/" + anfHcoDailyWorkspaceApp + "/"
	check("GET", "/api/core/v1/me", "", "", false, 401, false)
	check("GET", "/api/core/v1/me", session, "", false, 200, false)
	for _, path := range []string{daily, "/p1/" + hcoToolkitBrand + "/" + anfHcoDailyWorkspaceApp + "/", BAPEShopsPath, "/api/core/v1/bape/tasks"} {
		check("GET", path, "", "", false, 401, false)
		check("GET", path, session, "", false, 200, true)
	}
	check("POST", daily+"api/daily-reports", session, portal.URL, false, 403, false)
	check("POST", daily+"api/daily-reports", session, "https://other.example.invalid", true, 403, false)
	check("POST", daily+"api/daily-reports", session, portal.URL, true, 200, true)
	check("GET", daily+"api/daily-reports/no-such-report", session, "", false, 404, false)
	check("GET", daily+"api/daily-reports/no-such-report/result?authorization_id=test", session, "", false, 403, false)
	check("GET", "/api/core/v1/bape/tasks/test/input", session, "", false, 404, false)
	if err := a.DB.Model(&BrandMembership{}).Where("employee_id = ? AND brand_id = ?", "user", hcoToolkitBrand).Update("active", false).Error; err != nil {
		t.Fatal(err)
	}
	check("GET", "/p1/"+hcoToolkitBrand+"/"+anfHcoDailyWorkspaceApp+"/", session, "", false, 404, false)
	if err := a.DB.Model(&LoginSession{}).Where("session_hash = ?", textHash(session)).Update("revoked", true).Error; err != nil {
		t.Fatal(err)
	}
	check("GET", daily, session, "", false, 401, false)
	check("GET", BAPEShopsPath, session, "", false, 401, false)
}
