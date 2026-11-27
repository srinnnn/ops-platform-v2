package uacpreflight

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"net/http/httptrace"
	"net/url"
	"strings"
	"testing"
	"time"
)

type traceOnlyProxyTransport struct{}

func (traceOnlyProxyTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	trace := httptrace.ContextClientTrace(r.Context())
	trace.TLSHandshakeDone(tls.ConnectionState{HandshakeComplete: true, VerifiedChains: [][]*x509.Certificate{{}}}, nil)
	return nil, errors.New("synthetic proxy tunnel failed before origin connection")
}

func TestOuterProxyHandshakeDoesNotProveOriginTLS(t *testing.T) {
	c := fixtureConfig()
	c.ProxyMode = "environment"
	r := runner{client: &http.Client{Transport: traceOnlyProxyTransport{}}}.check(context.Background(), c, initial())
	if r.TLSStatus != "UNKNOWN" || r.DiscoveryStatus != "FAIL" || r.LoginStatus != "NOT_RUN" {
		t.Fatal(r)
	}
}

func fixtureConfig() Config {
	return Config{Issuer: "https://identity.example.invalid", DiscoveryURL: "https://identity.example.invalid/.well-known/openid-configuration", TimeoutSeconds: 1, ProxyMode: "direct"}
}
func TestOfflineAndApprovalGuardNeverProbe(t *testing.T) {
	c := fixtureConfig()
	r := Check(context.Background(), c, false)
	if r.ConfigurationStatus != "PASS" || r.DNSStatus != "NOT_RUN" || r.LoginStatus != "NOT_RUN" {
		t.Fatal(r)
	}
	r = Check(context.Background(), c, true)
	if r.ErrorCode != "UAC_NETWORK_EXECUTION_DISABLED" || r.DNSStatus != "NOT_RUN" {
		t.Fatal(r)
	}
}
func TestURLAndConfigurationRejections(t *testing.T) {
	for _, raw := range []string{"http://identity.example.invalid", "https://user:synthetic@identity.example.invalid", "https://identity.example.invalid?secret=synthetic", "https://identity.example.invalid#synthetic", "https://identity.example.invalid:8443", "file:///synthetic", "https://identity.example.invalid?"} {
		t.Run(raw, func(t *testing.T) {
			c := fixtureConfig()
			c.Issuer = raw
			if c.Validate() == nil {
				t.Fatal("invalid URL accepted")
			}
			b, _ := json.Marshal(Check(context.Background(), c, false))
			if strings.Contains(string(b), "synthetic") {
				t.Fatal("input leak")
			}
		})
	}
	c := fixtureConfig()
	c.DiscoveryURL = "https://other.example.invalid/.well-known/openid-configuration"
	if c.Validate() == nil {
		t.Fatal("crossorigin")
	}
	c = fixtureConfig()
	c.TimeoutSeconds = 0
	if c.Validate() == nil {
		t.Fatal("unbounded timeout")
	}
	c = fixtureConfig()
	c.ProxyMode = "guess"
	if c.Validate() == nil {
		t.Fatal("unapproved proxy")
	}
}
func TestSyntheticTLSDiscovery(t *testing.T) {
	for _, mode := range []string{"valid", "issuer", "authorization", "token", "userinfo", "jwks", "optional", "downgrade", "query", "userinfo_url", "redirect", "oversize", "invalid_json", "timeout", "extra_sensitive"} {
		t.Run(mode, func(t *testing.T) {
			calls := 0
			var target string
			server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls++
				if r.Method != "GET" || r.Header.Get("Authorization") != "" || r.Header.Get("Cookie") != "" || r.ContentLength > 0 || r.URL.Path != "/.well-known/openid-configuration" {
					t.Error("unexpected auth/endpoint request")
				}
				if mode == "redirect" {
					http.Redirect(w, r, target+"/forbidden", 302)
					return
				}
				if mode == "oversize" {
					_, _ = w.Write([]byte(strings.Repeat("x", (1<<20)+1)))
					return
				}
				if mode == "invalid_json" {
					_, _ = w.Write([]byte(`synthetic-private-response`))
					return
				}
				if mode == "timeout" {
					select {
					case <-r.Context().Done():
						return
					case <-time.After(time.Second):
						return
					}
				}
				doc := map[string]string{"issuer": target, "authorization_endpoint": target + "/authorize", "token_endpoint": target + "/token", "userinfo_endpoint": target + "/userinfo", "jwks_uri": target + "/jwks"}
				switch mode {
				case "issuer":
					doc["issuer"] = "https://other.invalid"
				case "authorization":
					doc["authorization_endpoint"] = "https://other.invalid/authorize"
				case "token":
					doc["token_endpoint"] = ""
				case "userinfo":
					doc["userinfo_endpoint"] = ""
				case "jwks":
					doc["jwks_uri"] = "https://other.invalid/jwks"
				case "optional":
					doc["revocation_endpoint"] = "https://other.invalid/revoke"
				case "downgrade":
					doc["token_endpoint"] = strings.Replace(target, "https:", "http:", 1) + "/token"
				case "query":
					doc["token_endpoint"] += "?code=synthetic-private"
				case "userinfo_url":
					doc["token_endpoint"] = strings.Replace(target, "https://", "https://user:synthetic-private@", 1)
				case "extra_sensitive":
					doc["access_token"] = "synthetic-private-access-token"
				}
				_ = json.NewEncoder(w).Encode(doc)
			}))
			defer server.Close()
			target = server.URL
			client := server.Client()
			client.Timeout = 100 * time.Millisecond
			client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
			if mode == "timeout" {
				client.Timeout = 10 * time.Millisecond
			}
			c := Config{Issuer: target, DiscoveryURL: target + "/.well-known/openid-configuration", ProxyMode: "environment", TimeoutSeconds: 1}
			r := runner{client: client}.check(context.Background(), c, Report{ConfigurationStatus: "PASS", DNSStatus: "NOT_RUN", TCPStatus: "NOT_RUN", LoginStatus: "NOT_RUN"})
			if calls != 1 {
				t.Fatal("redirect or extra endpoint contacted", calls)
			}
			if mode == "valid" || mode == "extra_sensitive" {
				if r.EndpointPolicyMatch != "PASS" || r.JWKSURIValidation != "PASS" || r.ErrorCode != "" {
					t.Fatal(r)
				}
			} else if r.ErrorCode == "" {
				t.Fatal("invalid discovery accepted", r)
			}
			b, _ := json.Marshal(r)
			if strings.Contains(string(b), "synthetic-private") || strings.Contains(string(b), target) {
				t.Fatal("response detail leak")
			}
		})
	}
}
func TestTLSVerificationCannotBeBypassed(t *testing.T) {
	s := httptest.NewTLSServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { t.Error("untrusted certificate reached handler") }))
	defer s.Close()
	client := &http.Client{Timeout: time.Second}
	r := runner{client: client}.check(context.Background(), Config{Issuer: s.URL, DiscoveryURL: s.URL, ProxyMode: "environment"}, initial())
	if r.TLSStatus != "FAIL" || r.ErrorCode != "UAC_HTTPS_FAILED" {
		t.Fatal(r)
	}
}

func TestVerifiedTLSHeaderTimeoutDoesNotBecomeCertificateFailure(t *testing.T) {
	s := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-r.Context().Done():
		case <-time.After(time.Second):
		}
	}))
	defer s.Close()
	client := s.Client()
	transport := client.Transport.(*http.Transport).Clone()
	transport.ResponseHeaderTimeout = 30 * time.Millisecond
	defer transport.CloseIdleConnections()
	client.Transport = transport
	client.Timeout = 2 * time.Second
	r := runner{client: client}.check(context.Background(), Config{Issuer: s.URL, DiscoveryURL: s.URL, ProxyMode: "environment"}, initial())
	if r.TLSStatus != "PASS" || r.DiscoveryStatus != "FAIL" || r.ErrorCode != "UAC_HTTPS_FAILED" {
		t.Fatalf("verified TLS must survive response-header timeout: %+v", r)
	}
}
func TestDirectProbeFailureClassification(t *testing.T) {
	c := fixtureConfig()
	for _, stage := range []string{"dns", "tcp"} {
		t.Run(stage, func(t *testing.T) {
			r := runner{lookup: func(context.Context, string) ([]string, error) {
				if stage == "dns" {
					return nil, errors.New("synthetic-private")
				}
				return []string{"127.0.0.1"}, nil
			}, dial: func(context.Context, string, string) (net.Conn, error) { return nil, errors.New("synthetic-private") }}
			out := r.check(context.Background(), c, initial())
			if stage == "dns" && out.DNSStatus != "FAIL" {
				t.Fatal(out)
			}
			if stage == "tcp" && out.TCPStatus != "FAIL" {
				t.Fatal(out)
			}
		})
	}
}

// The transport sentinel always fails locally: reproduction cannot contact the
// configured host even on the vulnerable implementation.
func TestExecuteCannotUseUntrustedApprovalReference(t *testing.T) {
	previous := http.DefaultTransport
	defer func() { http.DefaultTransport = previous }()
	probes := 0
	http.DefaultTransport = &http.Transport{Proxy: func(*http.Request) (*url.URL, error) {
		probes++
		return nil, errors.New("synthetic blocked proxy sentinel")
	}, DialContext: func(context.Context, string, string) (net.Conn, error) {
		probes++
		return nil, errors.New("synthetic blocked dial sentinel")
	}}
	c := fixtureConfig()
	c.ProxyMode = "environment"
	c.ApprovalRef = "synthetic-arbitrary-reference"
	r := Check(context.Background(), c, true)
	if r.ErrorCode != "UAC_NETWORK_EXECUTION_DISABLED" || probes != 0 || r.DNSStatus != "NOT_RUN" || r.TCPStatus != "NOT_RUN" || r.TLSStatus != "NOT_RUN" || r.DiscoveryStatus != "NOT_RUN" {
		t.Fatalf("execute must refuse before any transport use: probes=%d report=%+v", probes, r)
	}
}

func TestAllExecutionTargetsRemainOffline(t *testing.T) {
	for _, host := range []string{"external.example.invalid", "localhost", "127.0.0.1", "[::1]", "10.0.0.1", "172.16.0.1", "192.168.0.1", "169.254.169.254", "[fe80::1]", "rebind.example.invalid"} {
		for _, mode := range []string{"direct", "environment"} {
			t.Run(host+"/"+mode, func(t *testing.T) {
				c := fixtureConfig()
				c.Issuer = "https://" + host
				c.DiscoveryURL = c.Issuer + "/.well-known/openid-configuration"
				c.ProxyMode = mode
				c.ApprovalRef = "arbitrary"
				r := Check(context.Background(), c, true)
				if r.ErrorCode != "UAC_NETWORK_EXECUTION_DISABLED" || r.DNSStatus != "NOT_RUN" || r.TCPStatus != "NOT_RUN" || r.TLSStatus != "NOT_RUN" || r.DiscoveryStatus != "NOT_RUN" {
					t.Fatal(r)
				}
			})
		}
	}
}
