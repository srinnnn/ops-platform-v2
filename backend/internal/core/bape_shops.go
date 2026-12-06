package core

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"
)

const BAPEShopsPath = "/api/core/v1/bape/pilot-shops"

const bapeShopFunctionsOrigin = "https://rsc-1zu-ops-p1-data.sit.svc.cluster.local:8443"
const shanghaiPortalHost = "rscsiyu-sit.baozun.com"
const shanghaiPortalGateway = "10.90.2.10:443"

func (a *App) shanghaiPortalConfigured() bool {
	return a.Config.HA != nil && a.Config.HA.DeploymentEnvironment == "sit" &&
		a.Config.HA.ClusterID == sitWorkspaceCluster && a.Config.PublicOrigin == "https://"+shanghaiPortalHost
}

// InstallSITBAPEEmployeePortal keeps the Core checks in front of the existing
// public P4 employee handlers. Device operations require the private TLS listener.
func (a *App) InstallSITBAPEEmployeePortal() {
	if !a.shanghaiPortalConfigured() {
		return
	}
	dialer := &net.Dialer{Timeout: 5 * time.Second}
	transport := &http.Transport{
		TLSClientConfig: &tls.Config{MinVersion: tls.VersionTLS12},
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			if addr != shanghaiPortalHost+":443" {
				return nil, fail("BAPE_PORTAL_ORIGIN_INVALID", 503)
			}
			return dialer.DialContext(ctx, network, shanghaiPortalGateway)
		},
		MaxResponseHeaderBytes: 16 << 10, IdleConnTimeout: 30 * time.Second,
	}
	client := &http.Client{Timeout: 6 * time.Second, Transport: transport,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	a.registerBAPEEmployeePortal(client, a.Config.PublicOrigin)
}

func (a *App) registerBAPEEmployeePortal(client *http.Client, origin string) {
	a.registerBAPEShopList(client, origin)
	a.registerBAPEBusinessOperations(nil, client, origin)
}

type bapeShop struct {
	ShopID string `json:"shop_id"`
	Label  string `json:"label"`
}
type bapeShopList struct {
	Items []bapeShop `json:"items"`
}

// InstallSITBAPEShops registers the fixed BAPE business scope and its authenticated callbacks.
func (a *App) InstallSITBAPEShops(roots *x509.CertPool) (http.Handler, error) {
	if roots == nil || !a.shanghaiPortalConfigured() {
		return nil, fail("BAPE_SHOPS_TLS_SCOPE_INVALID", 503)
	}
	client := &http.Client{Timeout: 6 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		Transport: &http.Transport{TLSClientConfig: &tls.Config{RootCAs: roots, MinVersion: tls.VersionTLS12}, MaxResponseHeaderBytes: 16 << 10, IdleConnTimeout: 30 * time.Second}}
	return a.registerBAPEShops(client, bapeShopFunctionsOrigin), nil
}

func (a *App) registerBAPEShopList(client *http.Client, origin string) {
	a.Mux.HandleFunc("GET "+BAPEShopsPath, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if r.Method != http.MethodGet {
			a.error(w, fail("RESOURCE_NOT_FOUND", 404))
			return
		}
		// Scope and target come only from the fixed route. Reject query overrides.
		query, err := url.ParseQuery(r.URL.RawQuery)
		canonical := url.Values{"brand_id": {bapeToolkitBrand}, "application_id": {bapeToolkitApp}}
		if err != nil || (r.URL.RawQuery != "" && query.Encode() != canonical.Encode()) || r.ContentLength != 0 || len(r.TransferEncoding) != 0 {
			a.error(w, fail("VALIDATION_ERROR", 422))
			return
		}
		session, err := r.Cookie(sessionCookie)
		if err != nil || len(r.CookiesNamed(sessionCookie)) != 1 {
			a.error(w, fail("UNAUTHENTICATED", 401))
			return
		}
		// The real session provider looks up the cookie and rechecks expiry/revocation.
		canView := func() error {
			p, err := (&SessionIdentity{}).Authenticate(a, r)
			if err != nil {
				return err
			}
			return authorize(a.DB.WithContext(r.Context()), p, bapeToolkitBrand, "P4", bapeToolkitApp, "view")
		}
		if err := canView(); err != nil {
			a.error(w, err)
			return
		}
		target := origin + "/api/p4/v1/pilot-shops?" + url.Values{"brand_id": {bapeToolkitBrand}, "application_id": {bapeToolkitApp}}.Encode()
		req, err := http.NewRequestWithContext(r.Context(), http.MethodGet, target, nil)
		if err != nil {
			a.error(w, fail("BAPE_SHOPS_UNAVAILABLE", 503))
			return
		}
		req.AddCookie(&http.Cookie{Name: sessionCookie, Value: session.Value})
		resp, err := client.Do(req)
		if err != nil {
			a.error(w, fail("BAPE_SHOPS_UNAVAILABLE", 503))
			return
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			switch resp.StatusCode {
			case 401, 403, 404:
				a.error(w, fail("BAPE_SHOPS_ACCESS_REJECTED", resp.StatusCode))
			default:
				a.error(w, fail("BAPE_SHOPS_UNAVAILABLE", 503))
			}
			return
		}
		body, err := io.ReadAll(io.LimitReader(resp.Body, 65537))
		var result bapeShopList
		if err != nil || len(body) > 65536 || json.Unmarshal(body, &result) != nil || result.Items == nil || len(result.Items) > 256 {
			a.error(w, fail("BAPE_SHOPS_RESPONSE_INVALID", 503))
			return
		}
		for _, s := range result.Items {
			if !validID(s.ShopID) || strings.TrimSpace(s.Label) == "" || len(s.Label) > 512 {
				a.error(w, fail("BAPE_SHOPS_RESPONSE_INVALID", 503))
				return
			}
		}
		if err := canView(); err != nil {
			a.error(w, err)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(result)
	})
}

func (a *App) registerBAPEBusinessOperations(private *http.ServeMux, client *http.Client, origin string) {
	businessClient := *client
	businessClient.Timeout = 15 * time.Minute
	for _, prefix := range []string{bapeVerificationBase, "/api/core/v1/bape/price-workspaces/{shop}"} {
		a.Mux.HandleFunc("POST "+prefix+"/files/{file}/inspection", a.bapeArchivedCompute(&businessClient, origin, false))
		a.Mux.HandleFunc("POST "+prefix+"/verifications", a.bapeArchivedCompute(&businessClient, origin, true))
	}
	if private != nil {
		private.Handle("GET /api/core/v1/bape/price-workspaces/{shop}/batches/{batch}", a)
		private.Handle("POST "+bapeVerificationBase+"/files", a)
		private.Handle("POST /api/core/v1/bape/price-workspaces/{shop}/files", a)
	}
	for _, operation := range bapeRelayOperations {
		if private == nil && operation.action == "device" {
			continue
		}
		pattern := operation.method + " /api/core/v1/bape" + operation.relative
		a.Mux.HandleFunc(pattern, a.bapeRelay(operation, &businessClient, origin))
		if private != nil {
			private.Handle(pattern, a)
		}
	}
}

func (a *App) registerBAPEShops(client *http.Client, origin string) http.Handler {
	a.registerBAPEShopList(client, origin)
	m := http.NewServeMux()
	if a.antaImages != nil && a.Config.AntaImageBrandID != "" {
		for _, route := range antaImageRoutes {
			m.Handle(route, a)
		}
	}
	a.registerSITBusinessCallbacks(m)
	m.Handle("GET "+BAPEShopsPath, a)
	a.registerBAPEBusinessOperations(m, client, origin)
	// These are the existing employee-, device-, and service-authorized Core
	// handlers. The private listener does not mint or infer a principal.
	for _, route := range []string{
		"GET /api/core/v1/automation/my-review-resources",
		"POST /api/core/v1/automation/my-review-executions",
		"GET /api/core/v1/automation/my-review-executions/{task_id}",
		"POST /api/core/v1/automation/executions/{execution_id}/lease-checks",
		"PUT /api/core/v1/service-task-bindings/{task_id}",
		"POST /api/core/v1/service-task-intents",
		"POST /api/core/v1/service-credentials",
		"POST /api/core/v1/service-review-closures/{task_id}",
		"PUT /api/core/v1/service-file-uploads/{operation_id}",
		"GET /api/core/v1/service-file-uploads/{operation_id}",
		"GET /api/core/v1/service-file-uploads/{operation_id}/content",
		"GET /api/core/v1/bape-evidence/{task_id}/{file_id}/content",
		"GET /api/core/v1/files/{file_id}/content",
		"POST /api/core/v1/files/{file_id}/access-authorizations",
	} {
		m.Handle(route, a)
	}
	bound := "/api/core/v1/service-task-workspaces/P4/" + bapeToolkitApp + "/" + bapeToolkitBrand + "/tasks"
	for _, route := range []string{"GET " + bound, "POST " + bound, "GET " + bound + "/{task_id}", "PUT " + bound + "/{task_id}"} {
		m.Handle(route, a)
	}
	m.HandleFunc("GET /api/core/v1/me", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.URL.RawQuery != "" {
			a.error(w, fail("VALIDATION_ERROR", 422))
			return
		}
		a.ServeHTTP(w, r)
	})
	m.HandleFunc("GET /api/core/v1/me/permissions", func(w http.ResponseWriter, r *http.Request) {
		q, err := url.ParseQuery(r.URL.RawQuery)
		exact := url.Values{"brand_id": {bapeToolkitBrand}, "module_id": {"P4"}, "application_id": {bapeToolkitApp}}
		price := url.Values{"brand_id": {bapeToolkitBrand}, "module_id": {"P3"}, "application_id": {bapePriceApp}}
		if r.Method != http.MethodGet || err != nil || (q.Encode() != exact.Encode() && q.Encode() != price.Encode() && !dailyPermissions(q) && !a.antaPermissions(q) && !a.businessCallbackPermissions(q)) {
			a.error(w, fail("PERMISSION_DENIED", 403))
			return
		}
		a.ServeHTTP(w, r)
	})
	dailyClient := *client
	dailyClient.Timeout = 15 * time.Minute
	a.registerDailyGateway(m, &dailyClient, origin)
	return m
}
