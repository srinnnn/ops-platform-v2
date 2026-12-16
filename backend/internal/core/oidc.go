package core

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	gooidc "github.com/coreos/go-oidc/v3/oidc"
	"github.com/srinnnn/ops-core/internal/logging"
	"golang.org/x/oauth2"
	"gorm.io/gorm"
)

const sessionCookie = "__Host-ops-core-session"
const csrfCookie = "__Host-ops-core-csrf"
const loginAttemptTTL = 5 * time.Minute
const browserCookie = "__Host-ops-core-login"

// IdentityKey binds issuer and subject with an unambiguous canonical JSON hash.
func IdentityKey(issuer, subject string) string { return digest([]string{issuer, subject}) }

type SessionIdentity struct{}

func (*SessionIdentity) Synthetic() bool { return false }
func (*SessionIdentity) Authenticate(a *App, r *http.Request) (Principal, error) {
	s, e := a.readLoginSession(r)
	if e != nil {
		return Principal{}, e
	}
	if r.Method != "GET" && r.Method != "HEAD" && r.Method != "OPTIONS" {
		if e = a.checkCSRF(r, s); e != nil {
			return Principal{}, e
		}
	}
	var employee Employee
	if err := a.DB.WithContext(r.Context()).First(&employee, "id = ?", s.EmployeeID).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return Principal{}, fail("UNAUTHENTICATED", 401)
		}
		return Principal{}, err
	}
	if employee.Status != "ACTIVE" {
		return Principal{}, fail("UNAUTHENTICATED", 401)
	}
	return Principal{Subject: employee.ID, Kind: "employee", EmployeeID: employee.ID}, nil
}
func (a *App) readLoginSession(r *http.Request) (LoginSession, error) {
	return readLoginSessionDB(a.DB.WithContext(r.Context()), r)
}

func readLoginSessionDB(db *gorm.DB, r *http.Request) (LoginSession, error) {
	var s LoginSession
	c, e := r.Cookie(sessionCookie)
	if e != nil || len(c.Value) > 256 {
		return s, fail("UNAUTHENTICATED", 401)
	}
	if err := db.First(&s, "session_hash = ?", textHash(c.Value)).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return s, fail("UNAUTHENTICATED", 401)
		}
		return s, err
	}
	if s.Revoked || !s.Active || !s.ExpiresAt.After(now()) {
		return s, fail("UNAUTHENTICATED", 401)
	}
	return s, nil
}
func (a *App) checkCSRF(r *http.Request, s LoginSession) error {
	c, e := r.Cookie(csrfCookie)
	h := r.Header.Get("X-CSRF-Token")
	if e != nil || h == "" || a.Config.PublicOrigin == "" || r.Header.Get("Origin") != a.Config.PublicOrigin || subtle.ConstantTimeCompare([]byte(h), []byte(c.Value)) != 1 || subtle.ConstantTimeCompare([]byte(textHash(h)), []byte(s.CSRFHash)) != 1 {
		return fail("CSRF_FAILED", 403)
	}
	return nil
}

type oidcDiscovery struct {
	Issuer        string `json:"issuer"`
	Authorization string `json:"authorization_endpoint"`
	Token         string `json:"token_endpoint"`
	JWKS          string `json:"jwks_uri"`
	Userinfo      string `json:"userinfo_endpoint"`
	Introspection string `json:"introspection_endpoint"`
	Revocation    string `json:"revocation_endpoint"`
	Logout        string `json:"end_session_endpoint"`
}
type oauthTransient struct {
	Nonce    string `json:"nonce"`
	Verifier string `json:"verifier"`
}
type sessionTokens struct {
	Access  string `json:"access_token"`
	Refresh string `json:"refresh_token"`
	ID      string `json:"id_token"`
	Subject string `json:"subject"`
}

func (a *App) oidcHTTP() *http.Client {
	c := a.HTTPClient
	if c == nil {
		c = &http.Client{Timeout: 10 * time.Second}
	}
	clone := *c
	if clone.Timeout <= 0 {
		clone.Timeout = 10 * time.Second
	}
	clone.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	return &clone
}
func (a *App) oidcContext(r *http.Request) context.Context {
	return context.WithValue(r.Context(), oauth2.HTTPClient, a.oidcHTTP())
}
func (a *App) oidcEndpoint(raw string) error {
	issuer, e := url.Parse(a.Config.Issuer)
	target, te := url.Parse(raw)
	if e != nil || te != nil || issuer.Scheme != "https" || issuer.Host == "" || issuer.User != nil || issuer.RawQuery != "" || issuer.Fragment != "" || target.Scheme != "https" || target.Host != issuer.Host || target.User != nil || target.Fragment != "" {
		return fail("OIDC_ENDPOINT_NOT_APPROVED", 503)
	}
	return nil
}
func (a *App) oidcRequest(ctx context.Context, method, endpoint string, form url.Values, bearer string, basic bool) (map[string]any, error) {
	if e := a.oidcEndpoint(endpoint); e != nil {
		return nil, e
	}
	var body io.Reader
	if form != nil {
		body = strings.NewReader(form.Encode())
	}
	req, e := http.NewRequestWithContext(ctx, method, endpoint, body)
	if e != nil {
		return nil, fail("OIDC_DEPENDENCY_UNAVAILABLE", 503)
	}
	if form != nil {
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	}
	if bearer != "" {
		req.Header.Set("Authorization", "Bearer "+bearer)
	}
	if basic {
		secret, e := a.Vault.Get(a.Config.ClientSecretRef)
		if e != nil {
			return nil, fail("OIDC_CLIENT_SECRET_REQUIRED", 503)
		}
		req.SetBasicAuth(a.Config.ClientID, secret)
	}
	response, e := a.oidcHTTP().Do(req)
	if e != nil {
		return nil, fail("OIDC_DEPENDENCY_UNAVAILABLE", 503)
	}
	defer response.Body.Close()
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return nil, fail("OIDC_DEPENDENCY_UNAVAILABLE", 503)
	}
	data, e := io.ReadAll(io.LimitReader(response.Body, (1<<20)+1))
	if e != nil || len(data) > 1<<20 {
		return nil, fail("OIDC_INVALID_RESPONSE", 503)
	}
	var out map[string]any
	if json.Unmarshal(data, &out) != nil || out == nil {
		return nil, fail("OIDC_INVALID_RESPONSE", 503)
	}
	return out, nil
}
func (a *App) discoverOIDC(ctx context.Context) (oidcDiscovery, error) {
	var d oidcDiscovery
	if a.Config.Issuer == "" || a.Config.ClientID == "" || a.Config.RedirectURI == "" {
		return d, fail("OIDC_CONFIGURATION_REQUIRED", 503)
	}
	raw, e := a.oidcRequest(ctx, "GET", strings.TrimRight(a.Config.Issuer, "/")+"/.well-known/openid-configuration", nil, "", false)
	if e != nil {
		return d, e
	}
	b, _ := json.Marshal(raw)
	if json.Unmarshal(b, &d) != nil || d.Issuer != a.Config.Issuer {
		return d, fail("OIDC_ISSUER_MISMATCH", 503)
	}
	for _, endpoint := range []string{d.Authorization, d.Token, d.JWKS, d.Userinfo} {
		if e = a.oidcEndpoint(endpoint); e != nil {
			return d, e
		}
	}
	for _, endpoint := range []string{d.Introspection, d.Revocation, d.Logout} {
		if endpoint != "" {
			if e = a.oidcEndpoint(endpoint); e != nil {
				return d, e
			}
		}
	}
	return d, nil
}
func (a *App) oauthConfig(d oidcDiscovery) (*oauth2.Config, error) {
	if a.Config.ClientSecretRef == "" {
		return nil, fail("OIDC_CLIENT_SECRET_REQUIRED", 503)
	}
	secret, e := a.Vault.Get(a.Config.ClientSecretRef)
	if e != nil {
		return nil, fail("OIDC_CLIENT_SECRET_REQUIRED", 503)
	}
	return &oauth2.Config{ClientID: a.Config.ClientID, ClientSecret: secret, RedirectURL: a.Config.RedirectURI, Scopes: []string{"openid", "profile", "email"}, Endpoint: oauth2.Endpoint{AuthURL: d.Authorization, TokenURL: d.Token, AuthStyle: oauth2.AuthStyleInHeader}}, nil
}

type oidcIdentity struct {
	Subject           string
	PreferredUsername string
}

func (a *App) verifyIDToken(ctx context.Context, d oidcDiscovery, raw, nonce string) (oidcIdentity, error) {
	if raw == "" || len(raw) > 65536 {
		return oidcIdentity{}, fail("OIDC_INVALID_ID_TOKEN", 401)
	}
	verifier := gooidc.NewVerifier(a.Config.Issuer, gooidc.NewRemoteKeySet(ctx, d.JWKS), &gooidc.Config{ClientID: a.Config.ClientID, SupportedSigningAlgs: []string{"RS256"}})
	verified, e := verifier.Verify(ctx, raw)
	if e != nil || verified.Subject == "" || verified.IssuedAt.IsZero() || verified.IssuedAt.After(now().Add(30*time.Second)) {
		return oidcIdentity{}, fail("OIDC_INVALID_ID_TOKEN", 401)
	}
	var claims struct {
		Nonce             string          `json:"nonce"`
		AZP               string          `json:"azp"`
		PreferredUsername json.RawMessage `json:"preferred_username"`
	}
	if verified.Claims(&claims) != nil {
		return oidcIdentity{}, fail("OIDC_INVALID_ID_TOKEN", 401)
	}
	if (len(verified.Audience) > 1 && claims.AZP != a.Config.ClientID) || (claims.AZP != "" && claims.AZP != a.Config.ClientID) {
		return oidcIdentity{}, fail("OIDC_INVALID_ID_TOKEN", 401)
	}
	if nonce != "" && subtle.ConstantTimeCompare([]byte(nonce), []byte(claims.Nonce)) != 1 {
		return oidcIdentity{}, fail("OIDC_NONCE_MISMATCH", 401)
	}
	identity := oidcIdentity{Subject: verified.Subject}
	// An unusable optional claim must not invalidate an existing subject binding.
	_ = json.Unmarshal(claims.PreferredUsername, &identity.PreferredUsername)
	return identity, nil
}
func secureCookie(name, value string, maxAge int, httponly bool) *http.Cookie {
	return &http.Cookie{Name: name, Value: value, Path: "/", Secure: true, HttpOnly: httponly, SameSite: http.SameSiteLaxMode, MaxAge: maxAge}
}
func (a *App) oidcPublic(pattern string, h func(*http.Request) (any, error)) {
	a.Mux.HandleFunc(pattern, func(w http.ResponseWriter, r *http.Request) {
		result, e := h(r)
		if e != nil {
			a.error(w, e)
			return
		}
		a.respond(w, result)
	})
}
func (a *App) registerOIDC() {
	a.oidcPublic("GET /api/core/v1/auth/login", a.oidcLogin)
	a.oidcPublic("GET /api/core/v1/auth/callback", a.oidcCallback)
	a.oidcPublic("POST /api/core/v1/auth/refresh", a.oidcRefresh)
	a.oidcPublic("POST /api/core/v1/auth/logout", a.oidcLogout)
	a.Auth("POST /api/core/v1/identity-mappings", a.identityMapping)
}

// Identical valid-length state values correlate observations, even if the
// callback lacks its cookie. This ID is diagnostic and proves no identity.
func loginCorrelation(state string) string {
	if len(state) != 64 {
		return ""
	}
	return digest([]string{"ops-core:login-diagnostic:v1", state})[:32]
}

func (a *App) reportLogin(r *http.Request, d *logging.LoginDetail) {
	if a.OnLoginDiagnostic != nil {
		a.OnLoginDiagnostic(serverRequestID(r), *d)
	}
}

func (a *App) oidcLogin(r *http.Request) (any, error) {
	diag := logging.LoginDetail{Stage: "start", Reason: "discovery_failed"}
	defer a.reportLogin(r, &diag)
	d, e := a.discoverOIDC(a.oidcContext(r))
	if e != nil {
		return nil, e
	}
	origin, oe := url.Parse(a.Config.PublicOrigin)
	redirect, re := url.Parse(a.Config.RedirectURI)
	if oe != nil || re != nil || origin.Scheme != "https" || origin.Host == "" || origin.User != nil || origin.RawQuery != "" || origin.Fragment != "" || origin.Path != "" || redirect.Scheme != origin.Scheme || redirect.Host != origin.Host || redirect.User != nil || redirect.Fragment != "" {
		diag.Reason = "origin_rejected"
		return nil, fail("OIDC_CALLBACK_NOT_APPROVED", 503)
	}
	diag.Reason = "client_unavailable"
	cfg, e := a.oauthConfig(d)
	if e != nil {
		return nil, e
	}
	state, browser, nonce, verifier := newID()+newID(), newID()+newID(), newID()+newID(), newID()+newID()
	diag.Correlation = loginCorrelation(state)
	ref := "oauth-" + newID()
	transient, _ := json.Marshal(oauthTransient{nonce, verifier})
	diag.Reason = "secret_write_failed"
	if e = a.vaultWithContext(r.Context()).Put(ref, string(transient)); e != nil {
		return nil, fail("SECRET_UNAVAILABLE", 503)
	}
	attempt := OAuthAttempt{StateHash: textHash(state), BrowserHash: textHash(browser), SecretRef: ref, ExpiresAt: now().Add(loginAttemptTTL)}
	diag.Reason = "attempt_write_failed"
	if e = a.DB.WithContext(r.Context()).Create(&attempt).Error; e != nil {
		a.cleanupTransientCredential(r, ref)
		return nil, e
	}
	sum := sha256.Sum256([]byte(verifier))
	challenge := base64.RawURLEncoding.EncodeToString(sum[:])
	location := cfg.AuthCodeURL(state, oauth2.SetAuthURLParam("nonce", nonce), oauth2.SetAuthURLParam("code_challenge", challenge), oauth2.SetAuthURLParam("code_challenge_method", "S256"))
	diag.Reason = "redirect_issued"
	return Result{Status: 302, Headers: map[string]string{"Location": location}, Cookies: []*http.Cookie{secureCookie(browserCookie, browser, int(loginAttemptTTL.Seconds()), true)}}, nil
}
func (a *App) oidcCallback(r *http.Request) (any, error) {
	state, code := r.URL.Query().Get("state"), r.URL.Query().Get("code")
	browser, e := r.Cookie(browserCookie)
	diag := logging.LoginDetail{Stage: "callback", Correlation: loginCorrelation(state)}
	defer a.reportLogin(r, &diag)
	switch {
	case state == "":
		diag.Reason = "state_missing"
	case len(state) > 256:
		diag.Reason = "state_too_long"
	case len(code) > 4096:
		diag.Reason = "code_too_long"
	case e != nil:
		diag.Reason = "cookie_missing"
	}
	if diag.Reason != "" {
		return nil, fail("OIDC_INVALID_CALLBACK", 401)
	}
	diag.Reason = "attempt_store_failed"
	var attempt OAuthAttempt
	e = coreTransaction(a.DB.WithContext(r.Context()), func(tx *gorm.DB) error {
		if err := lock(tx).First(&attempt, "state_hash = ?", textHash(state)).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				diag.Reason = "state_unknown"
				return fail("OIDC_INVALID_STATE", 401)
			}
			return err
		}
		// Legacy attempts also use the same five-minute validity window.
		age := now().Sub(attempt.ExpiresAt.Add(-loginAttemptTTL)).Milliseconds()
		if age >= 0 {
			diag.AttemptAgeMS = &age
		}
		switch {
		case attempt.Consumed:
			diag.Reason = "state_consumed"
			return fail("OIDC_INVALID_STATE", 401)
		case !attempt.ExpiresAt.After(now()):
			diag.Reason = "state_expired"
			return fail("OIDC_INVALID_STATE", 401)
		case subtle.ConstantTimeCompare([]byte(attempt.BrowserHash), []byte(textHash(browser.Value))) != 1:
			diag.Reason = "browser_mismatch"
			return fail("OIDC_INVALID_STATE", 401)
		}
		result := tx.Model(&OAuthAttempt{}).Where("state_hash = ? AND consumed = ?", attempt.StateHash, false).Update("consumed", true)
		if result.Error != nil {
			return result.Error
		}
		if result.RowsAffected != 1 {
			diag.Reason = "consume_conflict"
			return fail("OIDC_INVALID_STATE", 401)
		}
		return nil
	})
	if e != nil {
		return nil, e
	}
	// Only a consumed browser-bound attempt can produce a failure event.
	// Unknown commits may already have a success event.
	defer func() {
		if diag.Reason == "created" || diag.Reason == "commit_unknown" {
			return
		}
		if err := writeAudit(a.DB.WithContext(r.Context()), "AUTHENTICATION", Principal{}, "identity.login.failed", "", "", "failed", map[string]any{"request_id": serverRequestID(r), "stage": diag.Stage}); err != nil {
			a.reportMaintenanceFailure(MaintenanceFailure{Operation: "login_failure_audit", Cause: err})
		}
	}()
	diag.Reason = "transient_unavailable"
	transientJSON, e := a.vaultWithContext(r.Context()).Get(attempt.SecretRef)
	a.cleanupTransientCredential(r, attempt.SecretRef)
	if e != nil {
		return nil, e
	}
	var transient oauthTransient
	if json.Unmarshal([]byte(transientJSON), &transient) != nil {
		diag.Reason = "transient_invalid"
		return nil, fail("OIDC_INVALID_STATE", 401)
	}
	if code == "" || r.URL.Query().Get("error") != "" {
		diag.Reason = "authorization_denied"
		if code == "" && r.URL.Query().Get("error") == "" {
			diag.Reason = "code_missing"
		}
		return nil, fail("OIDC_AUTHORIZATION_REJECTED", 401)
	}
	diag.Stage = "identity"
	diag.Reason = "discovery_failed"
	ctx := a.oidcContext(r)
	d, e := a.discoverOIDC(ctx)
	if e != nil {
		return nil, e
	}
	diag.Reason = "client_unavailable"
	cfg, e := a.oauthConfig(d)
	if e != nil {
		return nil, e
	}
	diag.Reason = "code_exchange_failed"
	token, e := cfg.Exchange(ctx, code, oauth2.SetAuthURLParam("code_verifier", transient.Verifier))
	if e != nil {
		return nil, fail("OIDC_CODE_EXCHANGE_FAILED", 401)
	}
	raw, _ := token.Extra("id_token").(string)
	diag.Reason = "id_token_invalid"
	identity, e := a.verifyIDToken(ctx, d, raw, transient.Nonce)
	if e != nil {
		var api *APIError
		if errors.As(e, &api) && api.Code == "OIDC_NONCE_MISMATCH" {
			diag.Reason = "nonce_mismatch"
		}
		return nil, e
	}
	if token.AccessToken == "" || !strings.EqualFold(token.TokenType, "Bearer") {
		diag.Reason = "access_token_invalid"
		return nil, fail("OIDC_INVALID_TOKEN_RESPONSE", 401)
	}
	diag.Reason = "userinfo_failed"
	profile, e := a.oidcRequest(ctx, "GET", d.Userinfo, nil, token.AccessToken, false)
	if e != nil {
		return nil, e
	}
	if profile["sub"] != identity.Subject {
		diag.Reason = "subject_mismatch"
		return nil, fail("OIDC_USERINFO_SUB_MISMATCH", 401)
	}
	diag.Stage = "employee"
	diag.Reason = "lookup_failed"
	var mapping IdentityMapping
	var employee Employee
	db := a.DB.WithContext(r.Context())
	matchMethod := "issuer_sub"
	err := db.First(&mapping, "subject_key = ?", IdentityKey(a.Config.Issuer, identity.Subject)).Error
	switch {
	case errors.Is(err, gorm.ErrRecordNotFound):
		employee, err = a.matchUACDomainAccount(db, identity, profile, &diag, &matchMethod)
	case err == nil:
		lookupErr := db.First(&employee, "id = ?", mapping.EmployeeID).Error
		if errors.Is(lookupErr, gorm.ErrRecordNotFound) {
			diag.Reason = "employee_missing"
		}
		err = authorizationLookup(lookupErr, "EMPLOYEE_NOT_PROVISIONED", 403)
	}
	if err != nil {
		return nil, err
	}
	diag.EmployeeResolved = true
	if employee.Status != "ACTIVE" {
		diag.Reason = "employee_inactive"
		return nil, fail("EMPLOYEE_NOT_PROVISIONED", 403)
	}
	diag.Stage = "session"
	diag.Reason = "secret_write_failed"
	rawSession, csrf := newID()+newID(), newID()+newID()
	ref := "session-" + newID()
	tokens, _ := json.Marshal(sessionTokens{token.AccessToken, token.RefreshToken, raw, identity.Subject})
	if e = a.vaultWithContext(r.Context()).Put(ref, string(tokens)); e != nil {
		return nil, fail("SECRET_UNAVAILABLE", 503)
	}
	ttl := a.Config.SessionTTL
	if ttl <= 0 {
		ttl = 3600
	}
	s := LoginSession{SessionHash: textHash(rawSession), EmployeeID: employee.ID, CSRFHash: textHash(csrf), TokenRef: ref, ExpiresAt: now().Add(time.Duration(ttl) * time.Second), Active: true}
	diag.Reason = "session_write_failed"
	e = coreTransaction(db, func(tx *gorm.DB) error {
		if err := tx.Create(&s).Error; err != nil {
			return err
		}
		if err := a.recordVerifiedLogin(tx, employee.ID, identity, profile); err != nil {
			return err
		}
		if err := writeAudit(tx, "AUTHENTICATION", Principal{Kind: "employee", EmployeeID: employee.ID}, "identity.login.success", "", "", "success", map[string]any{"employee_id": employee.ID, "request_id": serverRequestID(r), "match_method": matchMethod}); err != nil {
			diag.Reason = "audit_write_failed"
			return err
		}
		return nil
	})
	if e != nil {
		var outcome *APIError
		if errors.As(e, &outcome) && outcome.Outcome == "UNKNOWN" {
			diag.Reason = "commit_unknown"
		}
		// No session cookie has been issued, even if the commit receipt was lost.
		a.cleanupTransientCredential(r, ref)
		return nil, e
	}
	if err := a.linkFeishuAfterLogin(r.Context(), employee.ID, a.lookupEmployeeNumber); err != nil {
		a.reportMaintenanceFailure(MaintenanceFailure{Operation: "feishu_identity_login", Cause: err})
	}
	diag.Reason = "created"
	return Result{Status: 302, Headers: map[string]string{"Location": a.Config.PublicOrigin + "/"}, Cookies: []*http.Cookie{secureCookie(sessionCookie, rawSession, ttl, true), secureCookie(csrfCookie, csrf, ttl, false), secureCookie(browserCookie, "", -1, true)}}, nil
}

// disableSession commits before any remote token operation; rollback cannot make an old refresh reusable.
func (a *App) disableSession(r *http.Request) (LoginSession, error) {
	s, e := a.readLoginSession(r)
	if e != nil {
		return s, e
	}
	if e = a.checkCSRF(r, s); e != nil {
		return s, e
	}
	e = coreTransaction(a.DB.WithContext(r.Context()), func(tx *gorm.DB) error {
		result := tx.Model(&LoginSession{}).Where("session_hash = ? AND active = ? AND revoked = ? AND expires_at > ?", s.SessionHash, true, false, now()).Update("active", false)
		if result.Error != nil {
			return result.Error
		}
		if result.RowsAffected != 1 {
			return fail("UNAUTHENTICATED", 401)
		}
		return nil
	})
	return s, e
}
func (a *App) oidcRefresh(r *http.Request) (any, error) {
	s, e := a.disableSession(r)
	if e != nil {
		return nil, e
	}
	success := false
	defer func() {
		if !success {
			a.cleanupTransientCredential(r, s.TokenRef)
		}
	}()
	var employee Employee
	if err := a.DB.WithContext(r.Context()).First(&employee, "id = ?", s.EmployeeID).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, fail("UNAUTHENTICATED", 401)
		}
		return nil, err
	}
	if employee.Status != "ACTIVE" {
		return nil, fail("UNAUTHENTICATED", 401)
	}
	raw, e := a.vaultWithContext(r.Context()).Get(s.TokenRef)
	var old sessionTokens
	if e != nil {
		return nil, e
	}
	if json.Unmarshal([]byte(raw), &old) != nil || old.Refresh == "" {
		return nil, fail("OIDC_REAUTHENTICATION_REQUIRED", 401)
	}
	ctx := a.oidcContext(r)
	d, e := a.discoverOIDC(ctx)
	if e != nil {
		return nil, e
	}
	cfg, e := a.oauthConfig(d)
	if e != nil {
		return nil, e
	}
	// Expired input forces the mature oauth2 token source to exchange once. There is no retry on unknown.
	oldToken := &oauth2.Token{AccessToken: old.Access, RefreshToken: old.Refresh, Expiry: time.Now().Add(-time.Hour)}
	token, e := cfg.TokenSource(ctx, oldToken).Token()
	if e != nil || token.RefreshToken == "" || token.RefreshToken == old.Refresh || token.AccessToken == "" || !strings.EqualFold(token.TokenType, "Bearer") {
		return nil, fail("OIDC_REAUTHENTICATION_REQUIRED", 401)
	}
	rawID, _ := token.Extra("id_token").(string)
	if rawID != "" {
		identity, ve := a.verifyIDToken(ctx, d, rawID, "")
		if ve != nil || identity.Subject != old.Subject {
			return nil, fail("OIDC_REAUTHENTICATION_REQUIRED", 401)
		}
	}
	replacement, _ := json.Marshal(sessionTokens{token.AccessToken, token.RefreshToken, rawID, old.Subject})
	if e = a.vaultWithContext(r.Context()).Put(s.TokenRef, string(replacement)); e != nil {
		return nil, fail("SECRET_UNAVAILABLE", 503)
	}
	// Activate only a fresh cookie value. If the commit reply is lost, the
	// browser knows neither a usable old value nor the replacement.
	rawSession := newID() + newID()
	e = coreTransaction(a.DB.WithContext(r.Context()), func(tx *gorm.DB) error {
		var employee Employee
		if err := tx.First(&employee, "id = ?", s.EmployeeID).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return fail("UNAUTHENTICATED", 401)
			}
			return err
		}
		if employee.Status != "ACTIVE" {
			return fail("UNAUTHENTICATED", 401)
		}
		result := tx.Model(&LoginSession{}).
			Where("session_hash = ? AND active = ? AND revoked = ? AND expires_at > ?", s.SessionHash, false, false, now()).
			Updates(map[string]any{"session_hash": textHash(rawSession), "active": true})
		if result.Error != nil {
			return result.Error
		}
		if result.RowsAffected != 1 {
			return fail("OIDC_REAUTHENTICATION_REQUIRED", 401)
		}
		return nil
	})
	if e != nil {
		// Logout may have revoked the row while the provider was rotating tokens.
		// Never reactivate it or retain credentials minted after logout.
		_ = a.revokeOIDC(ctx, d, token.RefreshToken)
		return nil, e
	}
	success = true
	cookie := secureCookie(sessionCookie, rawSession, 0, true)
	cookie.Expires = s.ExpiresAt
	return Result{Body: map[string]any{"refreshed": true}, Cookies: []*http.Cookie{cookie}}, nil
}
func (a *App) revokeOIDC(ctx context.Context, d oidcDiscovery, token string) bool {
	if token == "" || d.Revocation == "" || a.oidcEndpoint(d.Revocation) != nil {
		return false
	}
	secret, e := a.Vault.Get(a.Config.ClientSecretRef)
	if e != nil {
		return false
	}
	req, e := http.NewRequestWithContext(ctx, "POST", d.Revocation, strings.NewReader(url.Values{"token": {token}}.Encode()))
	if e != nil {
		return false
	}
	req.SetBasicAuth(a.Config.ClientID, secret)
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	response, e := a.oidcHTTP().Do(req)
	if e != nil {
		return false
	}
	defer response.Body.Close()
	return response.StatusCode >= 200 && response.StatusCode < 300
}
func (a *App) IntrospectAccessToken(ctx context.Context, token string) (map[string]any, error) {
	d, e := a.discoverOIDC(ctx)
	if e != nil {
		return nil, e
	}
	if d.Introspection == "" {
		return nil, fail("OIDC_INTROSPECTION_ENDPOINT_REQUIRED", 503)
	}
	result, e := a.oidcRequest(ctx, "POST", d.Introspection, url.Values{"token": {token}}, "", true)
	if e != nil {
		return nil, e
	}
	if result["active"] != true {
		return map[string]any{"active": false}, nil
	}
	return result, nil
}
func (a *App) oidcLogout(r *http.Request) (any, error) {
	// Logout is terminal, including while refresh temporarily has Active=false.
	var s LoginSession
	cookie, e := r.Cookie(sessionCookie)
	if e != nil || len(cookie.Value) > 256 {
		return nil, fail("UNAUTHENTICATED", 401)
	}
	e = coreTransaction(a.DB.WithContext(r.Context()), func(tx *gorm.DB) error {
		if err := lock(tx).First(&s, "session_hash = ?", textHash(cookie.Value)).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return fail("UNAUTHENTICATED", 401)
			}
			return err
		}
		if !s.ExpiresAt.After(now()) {
			return fail("UNAUTHENTICATED", 401)
		}
		if err := a.checkCSRF(r, s); err != nil {
			return err
		}
		if err := revokeScheduledDevices(tx, s.EmployeeID); err != nil {
			return err
		}
		return tx.Model(&LoginSession{}).Where("session_hash = ?", s.SessionHash).Updates(map[string]any{"active": false, "revoked": true}).Error
	})
	if e != nil {
		return nil, e
	}
	raw, ve := a.vaultWithContext(r.Context()).Get(s.TokenRef)
	a.cleanupTransientCredential(r, s.TokenRef)
	revoked := false
	logoutURL := ""
	var tokens sessionTokens
	if ve == nil && json.Unmarshal([]byte(raw), &tokens) == nil {
		ctx := a.oidcContext(r)
		if d, de := a.discoverOIDC(ctx); de == nil {
			target := tokens.Refresh
			if target == "" {
				target = tokens.Access
			}
			revoked = a.revokeOIDC(ctx, d, target)
			post, pe := url.Parse(a.Config.PostLogoutURI)
			origin, _ := url.Parse(a.Config.PublicOrigin)
			if d.Logout != "" && pe == nil && post.Scheme == "https" && post.Host == origin.Host && post.User == nil && post.Fragment == "" {
				logoutURL = d.Logout + "?" + url.Values{"client_id": {a.Config.ClientID}, "post_logout_redirect_uri": {a.Config.PostLogoutURI}, "state": {newID()}}.Encode()
			}
		}
	}
	status := "NOT_EXECUTED"
	if logoutURL != "" {
		status = "BROWSER_REDIRECT_REQUIRED"
	}
	return Result{Body: map[string]any{"logged_out": true, "upstream_revoked": revoked, "upstream_logout": status, "logout_url": logoutURL}, Cookies: []*http.Cookie{secureCookie(sessionCookie, "", -1, true), secureCookie(csrfCookie, "", -1, false)}}, nil
}
func (a *App) identityMapping(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	if e := requireAdmin(tx, p); e != nil {
		return nil, e
	}
	var input struct {
		Ref        string `json:"verified_identity_ref"`
		EmployeeID string `json:"employee_id"`
		Revision   int64  `json:"expected_revision"`
	}
	if e := decode(r, &input); e != nil {
		return nil, e
	}
	if !validID(input.Ref) || !validID(input.EmployeeID) || input.Revision < 1 {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	if a.VerifiedIdentity == nil || (a.Config.Mode == "production" && a.VerifiedIdentity.Synthetic()) {
		return nil, fail("VERIFIED_IDENTITY_PROVIDER_REQUIRED", 503)
	}
	key, e := a.VerifiedIdentity.Resolve(input.Ref)
	if e != nil || len(key) != 64 || strings.Trim(key, "0123456789abcdef") != "" { // gitleaks:allow -- Hexadecimal validation alphabet, not a credential.
		return nil, fail("VERIFIED_IDENTITY_REFERENCE_INVALID", 422)
	}
	var employee Employee
	if err := lock(tx).First(&employee, "id = ?", input.EmployeeID).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, fail("RESOURCE_NOT_FOUND", 404)
		}
		return nil, err
	}
	if employee.Status != "ACTIVE" {
		return nil, fail("EMPLOYEE_DISABLED", 403)
	}
	return idem(tx, p, r.Header.Get("Idempotency-Key"), "identity-mappings", input, func() (any, error) {
		var mapping IdentityMapping
		e := lock(tx).First(&mapping, "subject_key = ?", key).Error
		if e == nil {
			if mapping.EmployeeID != employee.ID {
				return nil, fail("REVISION_CONFLICT", 409)
			}
			if e = revision(mapping.Revision, input.Revision); e != nil {
				return nil, e
			}
		} else if errors.Is(e, gorm.ErrRecordNotFound) {
			if e = revision(employee.Revision, input.Revision); e != nil {
				return nil, e
			}
			mapping = IdentityMapping{ID: newID(), SubjectKey: key, EmployeeID: employee.ID, Revision: 1}
			if e = tx.Create(&mapping).Error; e != nil {
				return nil, e
			}
		} else {
			return nil, e
		}
		if e = audit(tx, p, "identity.mapping.manage", "", "", "success", map[string]any{"employee_id": employee.ID}); e != nil {
			return nil, e
		}
		return mapping, nil
	})
}

// Temporary credentials still need cleanup after browser cancellation.
func (a *App) cleanupTransientCredential(r *http.Request, ref string) {
	cleanup, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), 5*time.Second)
	defer cancel()
	if err := a.vaultWithContext(cleanup).Delete(ref); err != nil && a.OnCredentialCleanupFailure != nil {
		a.OnCredentialCleanupFailure(serverRequestID(r))
	}
}
