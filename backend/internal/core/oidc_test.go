package core

import (
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"
)

type oidcFixture struct {
	app                                        *App
	browser                                    *http.Client
	server, issuer                             *httptest.Server
	nonce, subject, userinfo, claimIssuer, kid string
	preferredUsername, userinfoUsername        string
	expired, tokenFailure                      bool
	tokens, refreshes                          int
	key                                        *rsa.PrivateKey
	refreshEntered, refreshRelease             chan struct{}
}

func oidcTestFixture(t *testing.T) *oidcFixture {
	t.Helper()
	key, e := rsa.GenerateKey(rand.Reader, 2048)
	if e != nil {
		t.Fatal(e)
	}
	f := &oidcFixture{subject: "synthetic-sub", userinfo: "synthetic-sub", kid: "synthetic-key", key: key}
	f.issuer = httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		base := f.issuer.URL
		switch r.URL.Path {
		case "/.well-known/openid-configuration":
			_ = json.NewEncoder(w).Encode(map[string]any{"issuer": base, "authorization_endpoint": base + "/authorize", "token_endpoint": base + "/token", "jwks_uri": base + "/jwks", "userinfo_endpoint": base + "/userinfo", "revocation_endpoint": base + "/revoke", "introspection_endpoint": base + "/introspect", "end_session_endpoint": base + "/logout"})
		case "/jwks":
			_ = json.NewEncoder(w).Encode(map[string]any{"keys": []map[string]any{{"kty": "RSA", "kid": "synthetic-key", "use": "sig", "alg": "RS256", "n": base64.RawURLEncoding.EncodeToString(key.N.Bytes()), "e": "AQAB"}}})
		case "/userinfo":
			profile := map[string]any{"sub": f.userinfo}
			if f.userinfoUsername != "" {
				profile["preferred_username"] = f.userinfoUsername
			}
			_ = json.NewEncoder(w).Encode(profile)
		case "/introspect":
			_ = json.NewEncoder(w).Encode(map[string]any{"active": false, "sub": "must-not-trust"})
		case "/revoke":
			w.WriteHeader(200)
		case "/token":
			f.tokens++
			if f.tokenFailure {
				w.WriteHeader(503)
				return
			}
			_ = r.ParseForm()
			if id, secret, ok := r.BasicAuth(); !ok || id != "synthetic-app" || secret != "synthetic-secret" {
				w.WriteHeader(401)
				return
			}
			refresh := r.Form.Get("grant_type") == "refresh_token"
			if refresh {
				f.refreshes++
				if f.refreshEntered != nil {
					close(f.refreshEntered)
					select {
					case <-f.refreshRelease:
					case <-r.Context().Done():
						return
					}
				}
			} else if len(r.Form.Get("code_verifier")) < 43 {
				w.WriteHeader(400)
				return
			}
			iss := base
			if f.claimIssuer != "" {
				iss = f.claimIssuer
			}
			expiry := time.Now().Add(time.Minute).Unix()
			if f.expired {
				expiry = time.Now().Add(-time.Hour).Unix()
			}
			claims := map[string]any{"iss": iss, "sub": f.subject, "aud": "synthetic-app", "iat": time.Now().Unix(), "exp": expiry}
			if f.preferredUsername != "" {
				claims["preferred_username"] = f.preferredUsername
			}
			if !refresh {
				claims["nonce"] = f.nonce
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"access_token": "synthetic-access", "refresh_token": "synthetic-refresh-" + strings.Repeat("x", f.refreshes+1), "token_type": "Bearer", "expires_in": 900, "id_token": f.sign(t, claims)})
		default:
			w.WriteHeader(404)
		}
	}))
	t.Cleanup(f.issuer.Close)
	config := Config{Mode: "test", DatabaseDriver: "sqlite", DatabaseDSN: "file:" + newID() + "?mode=memory&cache=shared", StorageRoot: t.TempDir(), Issuer: f.issuer.URL, ClientID: "synthetic-app", ClientSecretRef: "synthetic-client-secret", PublicOrigin: "https://initial.example", RedirectURI: "https://initial.example/api/core/v1/auth/callback", EnableLocal: true}
	vault := &MemoryVault{}
	_ = vault.Put(config.ClientSecretRef, "synthetic-secret")
	db, e := OpenDB(config, vault)
	if e != nil {
		t.Fatal(e)
	}
	if e = Migrate(db); e != nil {
		t.Fatal(e)
	}
	t.Cleanup(func() { raw, _ := db.DB(); _ = raw.Close() })
	f.app, e = NewApp(config, db, vault, nil)
	if e != nil {
		t.Fatal(e)
	}
	f.app.HTTPClient = f.issuer.Client()
	f.server = httptest.NewTLSServer(f.app)
	t.Cleanup(f.server.Close)
	f.app.Config.PublicOrigin = f.server.URL
	f.app.Config.RedirectURI = f.server.URL + "/api/core/v1/auth/callback"
	f.app.Config.PostLogoutURI = f.server.URL + "/logged-out"
	f.browser = f.server.Client()
	f.browser.Jar, _ = cookiejar.New(nil)
	f.browser.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	if e = db.Create(&Employee{ID: "synthetic-employee", Name: "Synthetic", Status: "ACTIVE", Revision: 1}).Error; e != nil {
		t.Fatal(e)
	}
	if e = db.Create(&IdentityMapping{ID: newID(), SubjectKey: IdentityKey(config.Issuer, "synthetic-sub"), EmployeeID: "synthetic-employee", Revision: 1}).Error; e != nil {
		t.Fatal(e)
	}
	return f
}

func (f *oidcFixture) sign(t *testing.T, claims map[string]any) string {
	t.Helper()
	header, _ := json.Marshal(map[string]any{"alg": "RS256", "kid": f.kid})
	body, _ := json.Marshal(claims)
	raw := base64.RawURLEncoding.EncodeToString(header) + "." + base64.RawURLEncoding.EncodeToString(body)
	sum := sha256.Sum256([]byte(raw))
	sig, e := rsa.SignPKCS1v15(rand.Reader, f.key, crypto.SHA256, sum[:])
	if e != nil {
		t.Fatal(e)
	}
	return raw + "." + base64.RawURLEncoding.EncodeToString(sig)
}
func (f *oidcFixture) start(t *testing.T) string {
	t.Helper()
	response, e := f.browser.Get(f.server.URL + "/api/core/v1/auth/login")
	if e != nil {
		t.Fatal(e)
	}
	defer response.Body.Close()
	if response.StatusCode != 302 {
		b, _ := io.ReadAll(response.Body)
		t.Fatalf("login status %d %s", response.StatusCode, b)
	}
	target, _ := url.Parse(response.Header.Get("Location"))
	f.nonce = target.Query().Get("nonce")
	if target.Query().Get("code_challenge_method") != "S256" || len(target.Query().Get("code_challenge")) != 43 {
		t.Fatal("PKCE missing")
	}
	return target.Query().Get("state")
}
func (f *oidcFixture) callback(t *testing.T, state string) int {
	t.Helper()
	response, e := f.browser.Get(f.server.URL + "/api/core/v1/auth/callback?" + url.Values{"state": {state}, "code": {"synthetic-code"}}.Encode())
	if e != nil {
		t.Fatal(e)
	}
	defer response.Body.Close()
	return response.StatusCode
}
func (f *oidcFixture) post(t *testing.T, path string, csrf bool) (int, map[string]any) {
	t.Helper()
	req, _ := http.NewRequest("POST", f.server.URL+path, nil)
	if csrf {
		req.Header.Set("Origin", f.server.URL)
		u, _ := url.Parse(f.server.URL)
		for _, c := range f.browser.Jar.Cookies(u) {
			if c.Name == csrfCookie {
				req.Header.Set("X-CSRF-Token", c.Value)
			}
		}
	}
	response, e := f.browser.Do(req)
	if e != nil {
		t.Fatal(e)
	}
	defer response.Body.Close()
	var body map[string]any
	_ = json.NewDecoder(response.Body).Decode(&body)
	return response.StatusCode, body
}

func TestOIDCCodePKCEAndRefresh(t *testing.T) {
	f := oidcTestFixture(t)
	state := f.start(t)
	if status := f.callback(t, state); status != 302 {
		t.Fatalf("callback %d", status)
	}
	if status, _ := f.post(t, "/api/core/v1/auth/refresh", false); status != 403 {
		t.Fatalf("CSRF %d", status)
	}
	var before LoginSession
	if err := f.app.DB.First(&before).Error; err != nil {
		t.Fatal(err)
	}
	origin, _ := url.Parse(f.server.URL)
	var oldCookie *http.Cookie
	for _, cookie := range f.browser.Jar.Cookies(origin) {
		if cookie.Name == sessionCookie {
			oldCookie = cookie
		}
	}
	if oldCookie == nil {
		t.Fatal("login did not issue a session cookie")
	}
	if status, _ := f.post(t, "/api/core/v1/auth/refresh", true); status != 200 {
		t.Fatalf("refresh %d", status)
	}
	if f.refreshes != 1 {
		t.Fatal("expected one refresh")
	}
	var after LoginSession
	if err := f.app.DB.First(&after).Error; err != nil || before.SessionHash == after.SessionHash ||
		!before.ExpiresAt.Equal(after.ExpiresAt) || before.CSRFHash != after.CSRFHash {
		t.Fatalf("refresh did not rotate the session while preserving its lifetime and CSRF binding: %v", err)
	}
	oldRequest := httptest.NewRequest(http.MethodGet, "/api/core/v1/me", nil)
	oldRequest.AddCookie(oldCookie)
	rejected := httptest.NewRecorder()
	f.app.ServeHTTP(rejected, oldRequest)
	if rejected.Code != http.StatusUnauthorized {
		t.Fatalf("previous session cookie returned %d after refresh", rejected.Code)
	}
	current, err := f.browser.Get(f.server.URL + "/api/core/v1/me")
	if err != nil {
		t.Fatal(err)
	}
	current.Body.Close()
	if current.StatusCode != http.StatusOK {
		t.Fatalf("replacement session cookie returned %d", current.StatusCode)
	}
	if status, result := f.post(t, "/api/core/v1/auth/logout", true); status != 200 || result["upstream_revoked"] != true {
		t.Fatalf("logout %d %+v", status, result)
	}
}
func TestOIDCStateOneUse(t *testing.T) {
	f := oidcTestFixture(t)
	state := f.start(t)
	if f.callback(t, state) != 302 {
		t.Fatal("callback")
	}
	count := f.tokens
	if f.callback(t, state) != 401 || f.tokens != count {
		t.Fatal("code was replayed")
	}
}
func TestOIDCRejectsInvalidIdentity(t *testing.T) {
	for _, kind := range []string{"nonce", "issuer", "key", "expired", "unbound", "userinfo", "state", "browser"} {
		t.Run(kind, func(t *testing.T) {
			f := oidcTestFixture(t)
			state := f.start(t)
			switch kind {
			case "nonce":
				f.nonce = "incorrect"
			case "issuer":
				f.claimIssuer = "https://wrong.example"
			case "key":
				f.kid = "wrong-key"
			case "expired":
				f.expired = true
			case "unbound":
				f.subject = "unprovisioned"
				f.userinfo = "unprovisioned"
			case "userinfo":
				f.userinfo = "different"
			case "state":
				state = "wrong"
			case "browser":
				f.browser.Jar, _ = cookiejar.New(nil)
			}
			status := f.callback(t, state)
			if status != 401 && status != 403 {
				t.Fatalf("invalid %s accepted: %d", kind, status)
			}
		})
	}
}
func TestOIDCRefreshUnknownNeverReusesOldToken(t *testing.T) {
	f := oidcTestFixture(t)
	if f.callback(t, f.start(t)) != 302 {
		t.Fatal("callback")
	}
	f.tokenFailure = true
	if status, _ := f.post(t, "/api/core/v1/auth/refresh", true); status != 401 {
		t.Fatalf("refresh %d", status)
	}
	count := f.tokens
	if status, _ := f.post(t, "/api/core/v1/auth/refresh", true); status != 401 || f.tokens != count {
		t.Fatal("unsafe refresh replay")
	}
	var s LoginSession
	if e := f.app.DB.First(&s).Error; e != nil || s.Active {
		t.Fatal("session not durably disabled")
	}
	if _, e := f.app.Vault.Get(s.TokenRef); e == nil {
		t.Fatal("old token retained")
	}
}

func TestOIDCRefreshUnknownActivationInvalidatesPreviousCookie(t *testing.T) {
	for _, mode := range []string{"committed", "rolled-back"} {
		t.Run(mode, func(t *testing.T) {
			f := oidcTestFixture(t)
			if f.callback(t, f.start(t)) != http.StatusFound {
				t.Fatal("fixture login failed")
			}
			originalDB := f.app.DB
			fault := installUploadCommitFault(t, f.app, mode)
			status, body := f.post(t, "/api/core/v1/auth/refresh", true)
			envelope, ok := body["error"].(map[string]any)
			if status != http.StatusServiceUnavailable || !ok || envelope["outcome"] != "UNKNOWN" || fault.begins != 2 {
				t.Fatalf("expected the activation commit to return UNKNOWN, got HTTP %d after %d transactions", status, fault.begins)
			}
			f.app.DB = originalDB
			var session LoginSession
			if err := originalDB.First(&session).Error; err != nil {
				t.Fatal(err)
			}
			if _, err := f.app.Vault.Get(session.TokenRef); err == nil {
				t.Fatal("rotated credential retained after failed refresh")
			}
			response, err := f.browser.Get(f.server.URL + "/api/core/v1/me")
			if err != nil {
				t.Fatal(err)
			}
			response.Body.Close()
			if response.StatusCode != http.StatusUnauthorized {
				t.Fatalf("old browser session returned %d after unknown activation", response.StatusCode)
			}
			if status, _ := f.post(t, "/api/core/v1/auth/refresh", true); status != http.StatusUnauthorized || f.refreshes != 1 {
				t.Fatalf("retry returned %d with %d upstream refreshes", status, f.refreshes)
			}
		})
	}
}

func TestOIDCLogoutWinsAgainstInFlightRefresh(t *testing.T) {
	f := oidcTestFixture(t)
	if f.callback(t, f.start(t)) != 302 {
		t.Fatal("callback")
	}
	f.refreshEntered, f.refreshRelease = make(chan struct{}), make(chan struct{})
	defer func() {
		select {
		case <-f.refreshRelease:
		default:
			close(f.refreshRelease)
		}
	}()
	req, _ := http.NewRequest("POST", f.server.URL+"/api/core/v1/auth/refresh", nil)
	req.Header.Set("Origin", f.server.URL)
	u, _ := url.Parse(f.server.URL)
	for _, cookie := range f.browser.Jar.Cookies(u) {
		if cookie.Name == csrfCookie {
			req.Header.Set("X-CSRF-Token", cookie.Value)
		}
	}
	completed := make(chan int, 1)
	go func() {
		response, err := f.browser.Do(req)
		if err != nil {
			completed <- 0
			return
		}
		defer response.Body.Close()
		completed <- response.StatusCode
	}()
	select {
	case <-f.refreshEntered:
	case <-time.After(5 * time.Second):
		t.Fatal("refresh did not reach synthetic provider")
	}
	// Refresh has durably set Active=false; logout must still authenticate the cookie+CSRF.
	if status, _ := f.post(t, "/api/core/v1/auth/logout", true); status != 200 {
		t.Fatalf("logout during refresh: %d", status)
	}
	close(f.refreshRelease)
	select {
	case status := <-completed:
		if status != 401 {
			t.Fatalf("refresh resurrected logged-out session: %d", status)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("refresh did not finish")
	}
	var session LoginSession
	if e := f.app.DB.First(&session).Error; e != nil {
		t.Fatal(e)
	}
	if session.Active || !session.Revoked {
		t.Fatal("logout must leave a terminal revoked session")
	}
	if _, e := f.app.Vault.Get(session.TokenRef); e == nil {
		t.Fatal("rotated credentials retained after concurrent logout")
	}
}
func TestOIDCEndpointRestrictions(t *testing.T) {
	f := oidcTestFixture(t)
	if e := f.app.oidcEndpoint("https://other.example/jwks"); e == nil {
		t.Fatal("crosshost accepted")
	}
	if e := f.app.oidcEndpoint("http://127.0.0.1/jwks"); e == nil {
		t.Fatal("HTTP accepted")
	}
	result, e := f.app.IntrospectAccessToken(t.Context(), "synthetic-access")
	if e != nil || result["active"] != false || len(result) != 1 {
		t.Fatal("inactive claims trusted")
	}
}

type oidcVerifiedFixture struct{ key string }

func (p oidcVerifiedFixture) Synthetic() bool { return true }
func (p oidcVerifiedFixture) Resolve(ref string) (string, error) {
	if ref != "verified-fixture" {
		return "", fail("INVALID_REFERENCE", 422)
	}
	return p.key, nil
}

func TestOIDCIdentityMappingRequiresTrustedReference(t *testing.T) {
	f := oidcTestFixture(t)
	if f.callback(t, f.start(t)) != 302 {
		t.Fatal("callback")
	}
	if e := f.app.DB.Model(&Employee{}).Where("id = ?", "synthetic-employee").Update("superadmin", true).Error; e != nil {
		t.Fatal(e)
	}
	key := IdentityKey(f.issuer.URL, "another-verified-subject")
	f.app.VerifiedIdentity = oidcVerifiedFixture{key: key}
	u, _ := url.Parse(f.server.URL)
	invoke := func(body, idem string) int {
		req, _ := http.NewRequest("POST", f.server.URL+"/api/core/v1/identity-mappings", strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Origin", f.server.URL)
		req.Header.Set("Idempotency-Key", idem)
		for _, c := range f.browser.Jar.Cookies(u) {
			if c.Name == csrfCookie {
				req.Header.Set("X-CSRF-Token", c.Value)
			}
		}
		response, e := f.browser.Do(req)
		if e != nil {
			t.Fatal(e)
		}
		defer response.Body.Close()
		return response.StatusCode
	}
	body := `{"verified_identity_ref":"verified-fixture","employee_id":"synthetic-employee","expected_revision":1}`
	if status := invoke(body, "mapping-fixture"); status != 200 {
		t.Fatalf("mapping %d", status)
	}
	if status := invoke(body, "mapping-fixture"); status != 200 {
		t.Fatalf("mapping replay %d", status)
	}
	var count int64
	f.app.DB.Model(&IdentityMapping{}).Where("subject_key = ?", key).Count(&count)
	if count != 1 {
		t.Fatal("mapping duplicated")
	}
	if status := invoke(`{"issuer":"unverified","sub":"unverified","employee_id":"synthetic-employee","expected_revision":1}`, "mapping-invalid"); status != 422 {
		t.Fatalf("raw identity accepted: %d", status)
	}
	f.app.Config.Mode = "production"
	if status := invoke(body, "mapping-production-synthetic"); status != 503 {
		t.Fatalf("synthetic verified identity accepted in production: %d", status)
	}
	f.app.Config.Mode = "test"
	f.app.VerifiedIdentity = nil
	if status := invoke(body, "mapping-no-provider"); status != 503 {
		t.Fatalf("missing verifier accepted: %d", status)
	}
}
