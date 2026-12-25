package core

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"
	"unicode"
)

const ExportShopsPath = "/api/core/v1/export/pilot-shops"

const (
	sitExportFunctionsOriginEnv = "OPS_CORE_SIT_EXPORT_FUNCTIONS_ORIGIN"
	sitPortalHostEnv            = "OPS_CORE_SIT_PORTAL_HOST"
	sitPortalGatewayEnv         = "OPS_CORE_SIT_PORTAL_GATEWAY"
)

type sitExportEndpoints struct {
	PortalHost      string
	PortalGateway   string
	FunctionsOrigin string
}

func loadSITExportEndpoints(getenv func(string) string) sitExportEndpoints {
	var endpoints sitExportEndpoints
	if host := getenv(sitPortalHostEnv); validSITPortalHost(host) {
		endpoints.PortalHost = host
	}
	if gateway := getenv(sitPortalGatewayEnv); validSITPortalGateway(gateway) {
		endpoints.PortalGateway = gateway
	}
	if origin := getenv(sitExportFunctionsOriginEnv); validBEEPublicOrigin(origin) && !hasSITEndpointWhitespaceOrControl(origin) {
		endpoints.FunctionsOrigin = origin
	}
	return endpoints
}

func hasSITEndpointWhitespaceOrControl(raw string) bool {
	return strings.IndexFunc(raw, unicode.IsSpace) >= 0 || strings.IndexFunc(raw, unicode.IsControl) >= 0
}

func validSITPortalHost(host string) bool {
	if len(host) == 0 || len(host) > 253 || hasSITEndpointWhitespaceOrControl(host) ||
		strings.ContainsAny(host, ":/?#@\\[]") || strings.HasPrefix(host, ".") ||
		strings.HasSuffix(host, ".") || strings.Contains(host, "..") {
		return false
	}
	origin := "https://" + host
	if !validBEEPublicOrigin(origin) {
		return false
	}
	u, err := url.Parse(origin)
	return err == nil && u.Host == host && u.Hostname() == host && u.Port() == ""
}

func validSITPortalGateway(raw string) bool {
	if len(raw) > 260 || hasSITEndpointWhitespaceOrControl(raw) {
		return false
	}
	host, portStr, err := net.SplitHostPort(raw)
	if err != nil || host == "" {
		return false
	}
	port, err := strconv.Atoi(portStr)
	if err != nil || port < 1 || port > 65535 || strconv.Itoa(port) != portStr {
		return false
	}
	if addr, err := netip.ParseAddr(host); err == nil {
		return addr.Zone() == ""
	}
	return validSITPortalHost(host)
}

func (e sitExportEndpoints) matchesPortalOrigin(origin string) bool {
	return e.PortalHost != "" && origin == "https://"+e.PortalHost
}

func isSITPortalOrigin(origin string) bool {
	return loadSITExportEndpoints(os.Getenv).matchesPortalOrigin(origin)
}

func (a *App) sitPortalConfigured(endpoints sitExportEndpoints) bool {
	return a.Config.HA != nil && a.Config.HA.DeploymentEnvironment == "sit" &&
		a.Config.HA.ClusterID == sitWorkspaceCluster && endpoints.matchesPortalOrigin(a.Config.PublicOrigin)
}

// InstallSITExportEmployeePortal keeps the Core checks in front of the existing
// public P4 employee handlers. Device operations require the private TLS listener.
func (a *App) InstallSITExportEmployeePortal() {
	endpoints := loadSITExportEndpoints(os.Getenv)
	if !a.sitPortalConfigured(endpoints) || endpoints.PortalGateway == "" {
		return
	}
	dialer := &net.Dialer{Timeout: 5 * time.Second}
	transport := &http.Transport{
		TLSClientConfig: &tls.Config{MinVersion: tls.VersionTLS12},
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			if addr != endpoints.PortalHost+":443" {
				return nil, fail("EXPORT_PORTAL_ORIGIN_INVALID", 503)
			}
			return dialer.DialContext(ctx, network, endpoints.PortalGateway)
		},
		MaxResponseHeaderBytes: 16 << 10, IdleConnTimeout: 30 * time.Second,
	}
	client := &http.Client{Timeout: 6 * time.Second, Transport: transport,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	a.registerExportEmployeePortal(client, a.Config.PublicOrigin)
}

func (a *App) registerExportEmployeePortal(client *http.Client, origin string) {
	if _, enabled := reviewProfiles["export"]; !enabled {
		return
	}
	a.registerExportShopList(client, origin)
	a.registerExportBusinessOperations(nil, client, origin)
}

type exportShop struct {
	ShopID string `json:"shop_id"`
	Label  string `json:"label"`
}
type exportShopList struct {
	Items []exportShop `json:"items"`
}

// InstallSITExportShops registers the fixed EXPORT business scope and its authenticated callbacks.
func (a *App) InstallSITExportShops(roots *x509.CertPool) (http.Handler, error) {
	endpoints := loadSITExportEndpoints(os.Getenv)
	if roots == nil || !a.sitPortalConfigured(endpoints) || endpoints.FunctionsOrigin == "" {
		return nil, fail("EXPORT_SHOPS_TLS_SCOPE_INVALID", 503)
	}
	client := &http.Client{Timeout: 6 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		Transport: &http.Transport{TLSClientConfig: &tls.Config{RootCAs: roots, MinVersion: tls.VersionTLS12}, MaxResponseHeaderBytes: 16 << 10, IdleConnTimeout: 30 * time.Second}}
	return a.registerExportShops(client, endpoints.FunctionsOrigin), nil
}

func (a *App) registerExportShopList(client *http.Client, origin string) {
	a.Mux.HandleFunc("GET "+ExportShopsPath, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if r.Method != http.MethodGet {
			a.error(w, fail("RESOURCE_NOT_FOUND", 404))
			return
		}
		// Scope and target come only from the fixed route. Reject query overrides.
		query, err := url.ParseQuery(r.URL.RawQuery)
		canonical := url.Values{"brand_id": {reviewProfiles["export"].BrandID}, "application_id": {reviewProfiles["export"].ApplicationID}}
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
			return authorize(a.DB.WithContext(r.Context()), p, reviewProfiles["export"].BrandID, "P4", reviewProfiles["export"].ApplicationID, "view")
		}
		if err := canView(); err != nil {
			a.error(w, err)
			return
		}
		target := origin + "/api/p4/v1/pilot-shops?" + url.Values{"brand_id": {reviewProfiles["export"].BrandID}, "application_id": {reviewProfiles["export"].ApplicationID}}.Encode()
		req, err := http.NewRequestWithContext(r.Context(), http.MethodGet, target, nil)
		if err != nil {
			a.error(w, fail("EXPORT_SHOPS_UNAVAILABLE", 503))
			return
		}
		req.AddCookie(&http.Cookie{Name: sessionCookie, Value: session.Value})
		resp, err := client.Do(req)
		if err != nil {
			a.error(w, fail("EXPORT_SHOPS_UNAVAILABLE", 503))
			return
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			switch resp.StatusCode {
			case 401, 403, 404:
				a.error(w, fail("EXPORT_SHOPS_ACCESS_REJECTED", resp.StatusCode))
			default:
				a.error(w, fail("EXPORT_SHOPS_UNAVAILABLE", 503))
			}
			return
		}
		body, err := io.ReadAll(io.LimitReader(resp.Body, 65537))
		var result exportShopList
		if err != nil || len(body) > 65536 || json.Unmarshal(body, &result) != nil || result.Items == nil || len(result.Items) > 256 {
			a.error(w, fail("EXPORT_SHOPS_RESPONSE_INVALID", 503))
			return
		}
		for _, s := range result.Items {
			if !validID(s.ShopID) || strings.TrimSpace(s.Label) == "" || len(s.Label) > 512 {
				a.error(w, fail("EXPORT_SHOPS_RESPONSE_INVALID", 503))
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

func (a *App) registerExportBusinessOperations(private *http.ServeMux, client *http.Client, origin string) {
	businessClient := *client
	businessClient.Timeout = 15 * time.Minute
	for _, operation := range exportRelayOperations {
		if private == nil && operation.action == "device" {
			continue
		}
		pattern := operation.method + " /api/core/v1/export" + operation.relative
		a.Mux.HandleFunc(pattern, a.exportRelay(operation, &businessClient, origin))
		if private != nil {
			private.Handle(pattern, a)
		}
	}
}

func (a *App) registerExportShops(client *http.Client, origin string) http.Handler {
	m := http.NewServeMux()
	a.registerSITBusinessCallbacks(m)
	profile, enabled := reviewProfiles["export"]
	if enabled {
		a.registerExportShopList(client, origin)
		m.Handle("GET "+ExportShopsPath, a)
		a.registerExportBusinessOperations(m, client, origin)
	}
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
		"GET /api/core/v1/export-evidence/{task_id}/{file_id}/content",
		"GET /api/core/v1/files/{file_id}/content",
		"POST /api/core/v1/files/{file_id}/access-authorizations",
	} {
		m.Handle(route, a)
	}
	if enabled {
		bound := "/api/core/v1/service-task-workspaces/P4/" + profile.ApplicationID + "/" + profile.BrandID + "/tasks"
		for _, route := range []string{"GET " + bound, "POST " + bound, "GET " + bound + "/{task_id}", "PUT " + bound + "/{task_id}"} {
			m.Handle(route, a)
		}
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
		exact := url.Values{"brand_id": {profile.BrandID}, "module_id": {"P4"}, "application_id": {profile.ApplicationID}}
		if r.Method != http.MethodGet || err != nil || ((!enabled || q.Encode() != exact.Encode()) && !a.businessCallbackPermissions(q)) {
			a.error(w, fail("PERMISSION_DENIED", 403))
			return
		}
		a.ServeHTTP(w, r)
	})
	return m
}
