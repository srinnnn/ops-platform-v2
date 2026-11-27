// Package uacpreflight diagnoses communication only; it never requests tokens.
package uacpreflight

import (
	"context"
	"errors"
	"net/url"
	"strings"
)

type Config struct {
	Issuer         string `json:"issuer"`
	DiscoveryURL   string `json:"discovery_url"`
	ApprovalRef    string `json:"approval_ref"`
	TimeoutSeconds int    `json:"timeout_seconds"`
	ProxyMode      string `json:"proxy_mode"`
}
type Report struct {
	ConfigurationStatus string `json:"configuration_status"`
	DNSStatus           string `json:"dns_status"`
	TCPStatus           string `json:"tcp_status"`
	TLSStatus           string `json:"tls_status"`
	DiscoveryStatus     string `json:"discovery_status"`
	IssuerMatch         string `json:"issuer_match"`
	EndpointPolicyMatch string `json:"endpoint_policy_match"`
	JWKSURIValidation   string `json:"jwks_uri_validation"`
	ErrorCode           string `json:"error_code,omitempty"`
	LoginStatus         string `json:"login_status"`
}

func initial() Report {
	return Report{"NOT_RUN", "NOT_RUN", "NOT_RUN", "NOT_RUN", "NOT_RUN", "NOT_RUN", "NOT_RUN", "NOT_RUN", "", "NOT_RUN"}
}
func approvedURL(raw string) (*url.URL, error) {
	u, e := url.Parse(raw)
	if e != nil || len(raw) > 2048 || u.Scheme != "https" || u.Hostname() == "" || u.User != nil || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" || u.Opaque != "" || (u.Port() != "" && u.Port() != "443") {
		return nil, errors.New("UAC_URL_INVALID")
	}
	return u, nil
}
func (c Config) Validate() error {
	issuer, e := approvedURL(c.Issuer)
	if e != nil {
		return e
	}
	discovery, e := approvedURL(c.DiscoveryURL)
	if e != nil {
		return e
	}
	if issuer.Host != discovery.Host || c.DiscoveryURL != strings.TrimRight(c.Issuer, "/")+"/.well-known/openid-configuration" {
		return errors.New("UAC_DISCOVERY_POLICY_MISMATCH")
	}
	if c.TimeoutSeconds < 1 || c.TimeoutSeconds > 10 || (c.ProxyMode != "direct" && c.ProxyMode != "environment") {
		return errors.New("UAC_LIMIT_OR_PROXY_INVALID")
	}
	return nil
}

// Check is offline-only. No trusted endpoint approval mechanism is installed.
// execute and approval_ref never authorize DNS, sockets, proxy or HTTPS access.
func Check(_ context.Context, c Config, execute bool) Report {
	r := initial()
	if c.Validate() != nil {
		r.ConfigurationStatus = "FAIL"
		r.ErrorCode = "UAC_CONFIGURATION_INVALID"
		return r
	}
	r.ConfigurationStatus = "PASS"
	if execute {
		r.ErrorCode = "UAC_NETWORK_EXECUTION_DISABLED"
	}
	return r
}
