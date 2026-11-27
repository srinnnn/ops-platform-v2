package uacpreflight

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptrace"
	"net/url"
	"sync"
	"time"
)

type runner struct {
	client *http.Client
	lookup func(context.Context, string) ([]string, error)
	dial   func(context.Context, string, string) (net.Conn, error)
}
type discovery struct {
	Issuer        string `json:"issuer"`
	Authorization string `json:"authorization_endpoint"`
	Token         string `json:"token_endpoint"`
	JWKS          string `json:"jwks_uri"`
	Userinfo      string `json:"userinfo_endpoint"`
	Introspection string `json:"introspection_endpoint"`
	Revocation    string `json:"revocation_endpoint"`
	Logout        string `json:"end_session_endpoint"`
}

func endpoint(raw string, issuer *url.URL) bool {
	u, e := url.Parse(raw)
	// Current core.oidcEndpoint requires same-origin HTTPS. Preflight also rejects
	// query/userinfo/fragment so no credential-bearing URL can be contacted/stored.
	return e == nil && u.Scheme == "https" && u.Host == issuer.Host && u.Hostname() != "" && u.User == nil && u.RawQuery == "" && !u.ForceQuery && u.Fragment == "" && u.Opaque == ""
}
func (run runner) check(ctx context.Context, c Config, r Report) Report {
	issuer, _ := url.Parse(c.Issuer)
	// Direct DNS/TCP probes are distinct from a possibly proxied HTTPS request.
	// In proxy mode report them NOT_RUN rather than misreporting the proxy path.
	if c.ProxyMode == "direct" {
		probeCtx, cancel := context.WithTimeout(ctx, time.Duration(c.TimeoutSeconds)*time.Second)
		names, e := run.lookup(probeCtx, issuer.Hostname())
		cancel()
		if e != nil || len(names) == 0 {
			r.DNSStatus = "FAIL"
			r.ErrorCode = "UAC_DNS_FAILED"
			return r
		}
		r.DNSStatus = "PASS"
		probeCtx, cancel = context.WithTimeout(ctx, time.Duration(c.TimeoutSeconds)*time.Second)
		conn, e := run.dial(probeCtx, "tcp", net.JoinHostPort(issuer.Hostname(), "443"))
		cancel()
		if e != nil {
			r.TCPStatus = "FAIL"
			r.ErrorCode = "UAC_TCP_FAILED"
			return r
		}
		_ = conn.Close()
		r.TCPStatus = "PASS"
	}
	req, e := http.NewRequestWithContext(ctx, http.MethodGet, c.DiscoveryURL, nil)
	if e != nil {
		r.ErrorCode = "UAC_REQUEST_INVALID"
		return r
	}
	req.Header.Set("Accept", "application/json")
	// A request error after a verified handshake (for example a header timeout)
	// is a Discovery failure, not evidence of certificate/TLS failure. Trace
	// callbacks may run concurrently with Do returning after cancellation.
	var traceMu sync.Mutex
	observedTLS := "UNKNOWN"
	trace := &httptrace.ClientTrace{TLSHandshakeDone: func(_ tls.ConnectionState, err error) {
		traceMu.Lock()
		defer traceMu.Unlock()
		if err != nil {
			observedTLS = "FAIL"
		}
	}, GotConn: func(info httptrace.GotConnInfo) {
		// HTTPS proxies may finish their own outer TLS handshake before the
		// origin connection fails. Only the obtained request connection can prove
		// verified origin TLS; an outer proxy handshake alone remains UNKNOWN.
		if conn, ok := info.Conn.(*tls.Conn); ok {
			state := conn.ConnectionState()
			if state.HandshakeComplete && len(state.VerifiedChains) > 0 {
				traceMu.Lock()
				observedTLS = "PASS"
				traceMu.Unlock()
			}
		}
	}}
	req = req.WithContext(httptrace.WithClientTrace(req.Context(), trace))
	response, e := run.client.Do(req)
	if e != nil {
		traceMu.Lock()
		r.TLSStatus = observedTLS
		traceMu.Unlock()
		r.DiscoveryStatus = "FAIL"
		r.ErrorCode = "UAC_HTTPS_FAILED"
		return r
	}
	defer response.Body.Close()
	if response.TLS == nil || !response.TLS.HandshakeComplete || len(response.TLS.VerifiedChains) == 0 {
		r.TLSStatus = "FAIL"
		r.ErrorCode = "UAC_TLS_VERIFICATION_REQUIRED"
		return r
	}
	r.TLSStatus = "PASS"
	if response.StatusCode != http.StatusOK {
		r.DiscoveryStatus = "FAIL"
		r.ErrorCode = "UAC_DISCOVERY_HTTP_FAILED"
		return r
	}
	raw, e := io.ReadAll(io.LimitReader(response.Body, (1<<20)+1))
	if e != nil || len(raw) > 1<<20 {
		r.DiscoveryStatus = "FAIL"
		r.ErrorCode = "UAC_DISCOVERY_RESPONSE_INVALID"
		return r
	}
	var doc discovery
	if json.Unmarshal(raw, &doc) != nil {
		r.DiscoveryStatus = "FAIL"
		r.ErrorCode = "UAC_DISCOVERY_RESPONSE_INVALID"
		return r
	}
	r.DiscoveryStatus = "PASS"
	if doc.Issuer != c.Issuer {
		r.IssuerMatch = "FAIL"
		r.ErrorCode = "UAC_ISSUER_MISMATCH"
		return r
	}
	r.IssuerMatch = "PASS"
	r.EndpointPolicyMatch = "PASS"
	for _, raw := range []string{doc.Authorization, doc.Token, doc.Userinfo} {
		if !endpoint(raw, issuer) {
			r.EndpointPolicyMatch = "FAIL"
		}
	}
	for _, raw := range []string{doc.Introspection, doc.Revocation, doc.Logout} {
		if raw != "" && !endpoint(raw, issuer) {
			r.EndpointPolicyMatch = "FAIL"
		}
	}
	if endpoint(doc.JWKS, issuer) {
		r.JWKSURIValidation = "PASS"
	} else {
		r.JWKSURIValidation = "FAIL"
	}
	if r.EndpointPolicyMatch != "PASS" || r.JWKSURIValidation != "PASS" {
		r.ErrorCode = "UAC_ENDPOINT_POLICY_MISMATCH"
	}
	return r
}
