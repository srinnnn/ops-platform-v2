package core

import (
	"bytes"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func setTestSITPortalOrigin(t *testing.T) string {
	t.Helper()
	const host = "portal.example.test"
	t.Setenv(sitPortalHostEnv, host)
	return "https://" + host
}

func TestSITExportEndpointBoundaries(t *testing.T) {
	maxHost := strings.Repeat(strings.Repeat("a", 63)+".", 3) + strings.Repeat("b", 61)
	for _, tc := range []struct {
		host, gateway, origin string
		want                  sitExportEndpoints
	}{
		{maxHost, maxHost + ":65535", "https://[::1]:8443", sitExportEndpoints{maxHost, maxHost + ":65535", "https://[::1]:8443"}},
		{maxHost + "c", "[fe80::1%eth0]:443", "https://fun\u00a0ctions.invalid", sitExportEndpoints{}},
		{"a\u0080b", maxHost + "cc:65535", "https://functions.invalid", sitExportEndpoints{FunctionsOrigin: "https://functions.invalid"}},
		{"a", "[::1]:1", "http://functions.invalid", sitExportEndpoints{PortalHost: "a", PortalGateway: "[::1]:1"}},
	} {
		env := map[string]string{sitPortalHostEnv: tc.host, sitPortalGatewayEnv: tc.gateway, sitExportFunctionsOriginEnv: tc.origin}
		got := loadSITExportEndpoints(func(key string) string { return env[key] })
		if got != tc.want {
			t.Errorf("endpoints for %q = %+v, want %+v", env, got, tc.want)
		}
	}
}

func setupExportShopEmployee(t *testing.T, actions ...string) (*App, string) {
	t.Helper()
	if len(actions) == 0 {
		actions = []string{"view"}
	}
	a := testApp(t)
	if err := a.DB.Create(&Brand{ID: "33333333333333333333333333333333", Name: "synthetic", Status: "ACTIVE", Epoch: 1, Revision: 1}).Error; err != nil {
		t.Fatal(err)
	}
	mgWrite(t, a, "POST", "/applications", map[string]any{"application_id": "p4-export-price-verification", "module_id": "P4", "name": "synthetic", "actions": actions}, 201)
	mgWrite(t, a, "PUT", "/brands/"+"33333333333333333333333333333333"+"/applications/"+"p4-export-price-verification", map[string]any{"module_id": "P4", "enabled": true, "expected_revision": 0, "reason": "synthetic"}, 200)
	for _, suffix := range []string{"", "/modules/P4"} {
		mgWrite(t, a, "PUT", "/employees/user/brands/"+"33333333333333333333333333333333"+suffix, map[string]any{"active": true, "expected_revision": 0, "expected_brand_epoch": 1, "reason": "synthetic"}, 200)
	}
	mgWrite(t, a, "POST", "/employees/user/grants", map[string]any{"brand_id": "33333333333333333333333333333333", "module_id": "P4", "application_id": "p4-export-price-verification", "actions": actions, "expected_revision": 1, "reason": "synthetic"}, 201)
	token := newID()
	if err := a.DB.Create(&LoginSession{EmployeeID: "user", SessionHash: textHash(token), CSRFHash: textHash(newID()), Active: true, ExpiresAt: now().Add(time.Hour)}).Error; err != nil {
		t.Fatal(err)
	}
	a.Identity = &SessionIdentity{}
	return a, token
}

func TestExportShopsScopeAndRevocation(t *testing.T) {
	a, session := setupExportShopEmployee(t)
	var hits atomic.Int64
	upstream := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		if r.URL.Path != "/api/p4/v1/pilot-shops" || r.URL.Query().Get("brand_id") != "33333333333333333333333333333333" || r.URL.Query().Get("application_id") != "p4-export-price-verification" ||
			r.Header.Get("Authorization") != "" || r.Header.Get("X-Employee-ID") != "" || len(r.Cookies()) != 1 {
			t.Error("untrusted input reached Functions")
		}
		cookie, err := r.Cookie(sessionCookie)
		if err != nil || cookie.Value != session {
			t.Error("missing real scoped session")
		}
		if hits.Load() == 2 {
			a.DB.Model(&LoginSession{}).Where("session_hash = ?", textHash(session)).Update("revoked", true)
		}
		fmt.Fprint(w, `{"items":[{"shop_id":"synthetic","label":"Synthetic"}]}`)
	}))
	defer upstream.Close()
	server := httptest.NewTLSServer(a.registerExportShops(upstream.Client(), upstream.URL))
	defer server.Close()
	get := func(raw, token string, want int) {
		req, _ := http.NewRequest("GET", server.URL+ExportShopsPath+raw, nil)
		req.Header.Set("X-Employee-ID", "admin")
		req.Header.Set("Authorization", "Bearer synthetic")
		if token != "" {
			req.AddCookie(&http.Cookie{Name: sessionCookie, Value: token})
		}
		resp, err := server.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != want {
			t.Fatalf("status %d expected %d", resp.StatusCode, want)
		}
	}
	get("?brand_id=another", session, 422)
	get("?action=execute", session, 422)
	get("", "", 401)
	get("", newID(), 401)
	if hits.Load() != 0 {
		t.Fatal("invalid requests forwarded")
	}
	get("", session, 200)
	get("", session, 401)
	get("", session, 401)
	if hits.Load() != 2 {
		t.Fatal("revoked session forwarded")
	}
}

func TestSITExportEmployeePortalRelay(t *testing.T) {
	a, session := setupExportShopEmployee(t)
	var hits atomic.Int32
	upstream := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := hits.Add(1)
		if r.TLS == nil || r.URL.Path != "/api/p4/v1/tasks" || r.URL.Query().Get("brand_id") != "33333333333333333333333333333333" ||
			r.URL.Query().Get("application_id") != "p4-export-price-verification" || r.Header.Get("Authorization") != "" {
			t.Errorf("unexpected upstream route, scope or credentials")
		}
		if n == 2 {
			if err := a.DB.Model(&LoginSession{}).Where("session_hash = ?", textHash(session)).Update("revoked", true).Error; err != nil {
				t.Error(err)
			}
		}
		fmt.Fprint(w, `{"items":[]}`)
	}))
	defer upstream.Close()
	a.registerExportEmployeePortal(upstream.Client(), upstream.URL)
	for _, test := range []struct {
		path   string
		status int
	}{
		{"/api/core/v1/export/tasks?brand_id=other", 403},
		{"/api/core/v1/export/tasks/test/input", 404},
		{"/p1/" + "11111111111111111111111111111111" + "/" + pairedDailyWorkspaceApp + "/api/daily-reports", 404},
		{"/api/core/v1/export/tasks", 200},
		{"/api/core/v1/export/tasks", 401},
		{"/api/core/v1/export/tasks", 401},
	} {
		r := httptest.NewRequest(http.MethodGet, test.path, nil)
		r.AddCookie(&http.Cookie{Name: sessionCookie, Value: session})
		w := httptest.NewRecorder()
		a.ServeHTTP(w, r)
		if w.Code != test.status {
			t.Errorf("%s returned %d, want %d", test.path, w.Code, test.status)
		}
	}
	if hits.Load() != 2 {
		t.Fatalf("forwarded %d requests, want 2", hits.Load())
	}
}

func TestExportShopsFunctionsTLS(t *testing.T) {
	script, dir, python := os.Getenv("EXPORT_SHOPS_PROBE_SCRIPT"), os.Getenv("EXPORT_SHOPS_PROBE_CERT_DIR"), os.Getenv("EXPORT_SHOPS_PROBE_PYTHON")
	if script == "" || dir == "" || python == "" {
		t.Skip("set local synthetic Functions probe and certificate directory")
	}
	a, token := setupExportShopEmployee(t)
	cert, err := tls.LoadX509KeyPair(filepath.Join(dir, "core.crt"), filepath.Join(dir, "core.key"))
	if err != nil {
		t.Fatal(err)
	}
	ca, err := os.ReadFile(filepath.Join(dir, "ca.pem"))
	if err != nil {
		t.Fatal(err)
	}
	pool := x509.NewCertPool()
	if !pool.AppendCertsFromPEM(ca) {
		t.Fatal("bad synthetic CA")
	}
	httpc := &http.Client{Timeout: 12 * time.Second, Transport: &http.Transport{TLSClientConfig: &tls.Config{RootCAs: pool, MinVersion: tls.VersionTLS12}}}
	callbacks := atomic.Int64{}
	var mux http.Handler
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/api/core/v1/me") {
			callbacks.Add(1)
		}
		mux.ServeHTTP(w, r)
	}))
	srv.TLS = &tls.Config{Certificates: []tls.Certificate{cert}, MinVersion: tls.VersionTLS12}
	endpoint := "https://" + srv.Listener.Addr().String()
	ready := filepath.Join(t.TempDir(), "port")
	cmd := exec.Command(python, script, dir, endpoint, ready)
	var log bytes.Buffer
	cmd.Stdout = &log
	cmd.Stderr = &log
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = cmd.Process.Kill(); _ = cmd.Wait() }()
	var port int
	for i := 0; i < 150; i++ {
		if b, err := os.ReadFile(ready); err == nil {
			port, _ = strconv.Atoi(string(b))
			if port > 0 {
				break
			}
		}
		time.Sleep(100 * time.Millisecond)
	}
	if port < 1 || port > 65535 {
		t.Fatal("Functions TLS probe unavailable")
	}
	functions := "https://127.0.0.1:" + strconv.Itoa(port)
	mux = a.registerExportShops(httpc, functions)
	srv.StartTLS()
	defer srv.Close()
	request := func(uri string, want int, login bool) []byte {
		req, _ := http.NewRequest("GET", uri, nil)
		req.Header.Set("X-Employee-ID", "admin")
		if login {
			req.AddCookie(&http.Cookie{Name: sessionCookie, Value: token})
		}
		resp, err := httpc.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != want {
			t.Fatalf("status %d expected %d", resp.StatusCode, want)
		}
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 65536))
		return b
	}
	request(endpoint+ExportShopsPath+"?brand_id=foreign", 422, true)
	request(endpoint+ExportShopsPath, 401, false)
	request(functions+"/api/p4/v1/pilot-shops?brand_id=foreign&application_id="+"p4-export-price-verification", 403, true)
	if callbacks.Load() != 0 {
		t.Fatal("unexpected permission lookup")
	}
	var answer exportShopList
	if err := json.Unmarshal(request(endpoint+ExportShopsPath, 200, true), &answer); err != nil || len(answer.Items) != 1 || answer.Items[0].ShopID != "synthetic-shop" {
		t.Fatal("unexpected result")
	}
	if callbacks.Load() != 2 {
		t.Fatal("Functions did not verify Core identity and permission", callbacks.Load())
	}
	direct := functions + "/api/p4/v1/pilot-shops?" + url.Values{"brand_id": {"33333333333333333333333333333333"}, "application_id": {"p4-export-price-verification"}}.Encode()
	if err := a.DB.Model(&Grant{}).Where("employee_id = ?", "user").Update("status", "REVOKED").Error; err != nil {
		t.Fatal(err)
	}
	request(endpoint+ExportShopsPath, 403, true)
	if callbacks.Load() != 2 {
		t.Fatal("revoked caller forwarded")
	}
	request(direct, 403, true)
	if callbacks.Load() != 4 {
		t.Fatal("Functions did not independently reject revoked grant")
	}
}

func TestRetiredEmployeeWorkspacesDoNotProxyNewJobs(t *testing.T) {
	a := testApp(t)
	private := a.registerExportShops(http.DefaultClient, "https://fixture.invalid")
	for _, route := range []string{
		"POST /price-verifications", "POST /price-verifications/inspection",
		"GET /price-workspaces/shop/application", "GET /price-workspaces/shop/status",
		"GET /price-workspaces/shop/batches", "GET /price-workspaces/shop/batches/job", "PUT /price-workspaces/shop/batches/job",
	} {
		checkUnregisteredEmployeeOperation(t, a, private, route)
	}
	for _, group := range []string{"/price-workspaces/shop", "/verification-workspaces/shop"} {
		for _, suffix := range []string{"POST /files", "GET /files/id", "PUT /files/id", "GET /files/id/content",
			"POST /files/id/inspection", "POST /verifications", "GET /pending", "PUT /pending"} {
			method, path, _ := strings.Cut(suffix, " ")
			checkUnregisteredEmployeeOperation(t, a, private, method+" "+group+path)
		}
	}
}

func checkUnregisteredEmployeeOperation(t *testing.T, a *App, private http.Handler, route string) {
	t.Helper()
	method, path, _ := strings.Cut(route, " ")
	for i, handler := range []http.Handler{a.Mux, private} {
		r := httptest.NewRequest(method, "/api/core/v1/export"+path, nil)
		_, pattern := handler.(*http.ServeMux).Handler(r)
		if pattern != "" {
			t.Fatalf("listener %d still registers %s", i, pattern)
		}
	}
}
