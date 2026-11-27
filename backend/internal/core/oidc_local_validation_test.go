package core

import (
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha512"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"
	"time"
)

// These tests use only the existing synthetic TLS provider, MemoryVault and
// isolated SQLite fixture. They do not establish real UAC interoperability.
func validationBrowserBinding(t *testing.T, f *oidcFixture) (*url.URL, string) {
	t.Helper()
	origin, err := url.Parse(f.server.URL)
	if err != nil {
		t.Fatal("synthetic portal URL invalid")
	}
	for _, cookie := range f.browser.Jar.Cookies(origin) {
		if cookie.Name == browserCookie && cookie.Value != "" {
			return origin, cookie.Value
		}
	}
	t.Fatal("login did not issue browser binding")
	return nil, ""
}

func validationSessionCount(t *testing.T, f *oidcFixture) int64 {
	t.Helper()
	var count int64
	if err := f.app.DB.Model(&LoginSession{}).Count(&count).Error; err != nil {
		t.Fatal("cannot inspect isolated login sessions")
	}
	return count
}

func validationConsumedAttempt(t *testing.T, f *oidcFixture, state string) {
	t.Helper()
	var attempt OAuthAttempt
	if err := f.app.DB.First(&attempt, "state_hash = ?", textHash(state)).Error; err != nil {
		t.Fatal("cannot inspect isolated OAuth attempt")
	}
	if !attempt.Consumed {
		t.Fatal("OAuth attempt consumption was not durably committed")
	}
}

func TestOIDCLocalValidationConsumedStateRejectsOriginalBrowserReplay(t *testing.T) {
	f := oidcTestFixture(t)
	state := f.start(t)
	origin, binding := validationBrowserBinding(t, f)
	if status := f.callback(t, state); status != http.StatusFound {
		t.Fatalf("initial callback status %d", status)
	}
	validationConsumedAttempt(t, f, state)
	if f.tokens != 1 || validationSessionCount(t, f) != 1 {
		t.Fatal("initial callback did not create exactly one exchange and session")
	}
	// Restore the original binding intentionally: the replay must be rejected
	// because its state is consumed, rather than because the cookie is absent.
	f.browser.Jar.SetCookies(origin, []*http.Cookie{secureCookie(browserCookie, binding, 300, true)})
	_, restored := validationBrowserBinding(t, f)
	if restored != binding {
		t.Fatal("original browser binding was not restored")
	}
	if status := f.callback(t, state); status != http.StatusUnauthorized {
		t.Fatalf("consumed state replay status %d", status)
	}
	if f.tokens != 1 || validationSessionCount(t, f) != 1 {
		t.Fatal("replay exchanged another code or created another session")
	}
}

func TestOIDCLocalValidationCodeFailureKeepsStateConsumed(t *testing.T) {
	f := oidcTestFixture(t)
	state := f.start(t)
	origin, binding := validationBrowserBinding(t, f)
	f.tokenFailure = true
	if status := f.callback(t, state); status != http.StatusUnauthorized {
		t.Fatalf("synthetic code exchange failure status %d", status)
	}
	validationConsumedAttempt(t, f, state)
	if f.tokens != 1 || validationSessionCount(t, f) != 0 {
		t.Fatal("failed code exchange created a session or exchanged more than once")
	}
	// Make the provider healthy again, but keep the same original state and
	// browser binding. Recovering the provider cannot resurrect that attempt.
	f.tokenFailure = false
	f.browser.Jar.SetCookies(origin, []*http.Cookie{secureCookie(browserCookie, binding, 300, true)})
	if status := f.callback(t, state); status != http.StatusUnauthorized {
		t.Fatalf("failed attempt replay status %d", status)
	}
	validationConsumedAttempt(t, f, state)
	if f.tokens != 1 || validationSessionCount(t, f) != 0 {
		t.Fatal("failed attempt was replayed after provider recovery")
	}
}

func TestOIDCLocalValidationExpiredOAuthAttemptNeverExchangesCode(t *testing.T) {
	f := oidcTestFixture(t)
	state := f.start(t)
	_, _ = validationBrowserBinding(t, f)
	changed := f.app.DB.Model(&OAuthAttempt{}).Where("state_hash = ?", textHash(state)).Update("expires_at", now().Add(-time.Minute))
	if changed.Error != nil || changed.RowsAffected != 1 {
		t.Fatal("cannot expire isolated OAuth attempt")
	}
	if status := f.callback(t, state); status != http.StatusUnauthorized {
		t.Fatalf("expired OAuth attempt callback status %d", status)
	}
	if f.tokens != 0 || validationSessionCount(t, f) != 0 {
		t.Fatal("expired OAuth attempt exchanged a code or created a session")
	}
}

func validationRS512Token(t *testing.T, f *oidcFixture, claims map[string]any) string {
	t.Helper()
	header, err := json.Marshal(map[string]any{"alg": "RS512", "kid": f.kid})
	if err != nil {
		t.Fatal("cannot encode synthetic JWT header")
	}
	body, err := json.Marshal(claims)
	if err != nil {
		t.Fatal("cannot encode synthetic JWT claims")
	}
	encoded := base64.RawURLEncoding.EncodeToString(header) + "." + base64.RawURLEncoding.EncodeToString(body)
	sum := sha512.Sum512([]byte(encoded))
	signature, err := rsa.SignPKCS1v15(rand.Reader, f.key, crypto.SHA512, sum[:])
	if err != nil {
		t.Fatal("cannot sign synthetic RS512 token")
	}
	return encoded + "." + base64.RawURLEncoding.EncodeToString(signature)
}

func TestOIDCLocalValidationAudienceSignatureAndAlgorithmRejected(t *testing.T) {
	for _, scenario := range []string{"wrong-audience", "wrong-signature-same-kid", "disallowed-rs512"} {
		t.Run(scenario, func(t *testing.T) {
			f := oidcTestFixture(t)
			r := httptest.NewRequest(http.MethodGet, f.server.URL+"/synthetic-verifier-check", nil)
			ctx := f.app.oidcContext(r)
			discovery, err := f.app.discoverOIDC(ctx)
			if err != nil {
				t.Fatal("synthetic provider discovery failed")
			}
			nonce := "synthetic-local-validation-nonce"
			claims := map[string]any{"iss": f.issuer.URL, "sub": f.subject, "aud": f.app.Config.ClientID,
				"iat": now().Unix(), "exp": now().Add(time.Minute).Unix(), "nonce": nonce}
			// A positive control proves that fixture trust and the JWKS endpoint
			// work before testing one deliberately invalid property.
			if identity, err := f.app.verifyIDToken(ctx, discovery, f.sign(t, claims), nonce); err != nil || identity.Subject != f.subject {
				t.Fatal("valid synthetic control token was rejected")
			}
			var raw string
			switch scenario {
			case "wrong-audience":
				claims["aud"] = "different-synthetic-client"
				raw = f.sign(t, claims)
			case "wrong-signature-same-kid":
				otherKey, err := rsa.GenerateKey(rand.Reader, 2048)
				if err != nil {
					t.Fatal("cannot generate alternate synthetic key")
				}
				signer := *f
				signer.key = otherKey
				// Keep the known kid; only the RSA signature is now wrong for
				// the key advertised by the unchanged provider fixture.
				raw = signer.sign(t, claims)
			case "disallowed-rs512":
				raw = validationRS512Token(t, f, claims)
			}
			_, err = f.app.verifyIDToken(ctx, discovery, raw, nonce)
			var apiError *APIError
			if !errors.As(err, &apiError) || apiError.Status != http.StatusUnauthorized || apiError.Code != "OIDC_INVALID_ID_TOKEN" {
				t.Fatal("invalid synthetic JWT was not rejected by the configured verifier")
			}
			if f.tokens != 0 || validationSessionCount(t, f) != 0 {
				t.Fatal("verifier-only negative test exchanged a code or created a session")
			}
		})
	}
}
