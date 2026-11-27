package core

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"gorm.io/gorm"
)

func TestOIDCHAQueryFailuresPreserveDependencyClassification(t *testing.T) {
	for _, mode := range []string{"callback_attempt", "logout_session", "refresh_employee", "mapping_employee"} {
		t.Run(mode, func(t *testing.T) {
			a := testApp(t)
			raw, csrf := "synthetic-session-"+newID(), "synthetic-csrf"
			ref := "session-" + newID()
			if err := a.Vault.Put(ref, "synthetic-refresh-material"); err != nil {
				t.Fatal(err)
			}
			if err := a.DB.Create(&LoginSession{SessionHash: textHash(raw), EmployeeID: "user", TokenRef: ref, CSRFHash: textHash(csrf), Active: true, ExpiresAt: now().Add(time.Hour)}).Error; err != nil {
				t.Fatal(err)
			}
			method, path, body, table := "GET", "/api/core/v1/auth/callback?state=synthetic-state&code=synthetic-code", "", "oauth_attempts"
			switch mode {
			case "logout_session":
				method, path, table = "POST", "/api/core/v1/auth/logout", "login_sessions"
			case "refresh_employee":
				method, path, table = "POST", "/api/core/v1/auth/refresh", "employees"
			case "mapping_employee":
				method, path, table = "POST", "/api/core/v1/identity-mappings", "employees"
				body = `{"verified_identity_ref":"verified-fixture","employee_id":"user","expected_revision":1}`
				a.VerifiedIdentity = oidcVerifiedFixture{key: strings.Repeat("a", 64)}
			}
			if mode == "callback_attempt" {
				table = a.DB.NamingStrategy.TableName("OAuthAttempt")
			}
			queries, hits := 0, 0
			if err := a.DB.Callback().Query().Before("gorm:query").Register("test:oidc_ha_dependency", func(tx *gorm.DB) {
				if tx.Statement.Table != table {
					return
				}
				queries++
				if mode == "mapping_employee" && queries < 3 {
					return
				}
				hits++
				tx.AddError(errors.New("synthetic-sensitive-driver-detail"))
			}); err != nil {
				t.Fatal(err)
			}
			r := httptest.NewRequest(method, path, strings.NewReader(body))
			r.AddCookie(&http.Cookie{Name: browserCookie, Value: "synthetic-browser"})
			r.AddCookie(&http.Cookie{Name: sessionCookie, Value: raw})
			r.AddCookie(&http.Cookie{Name: csrfCookie, Value: csrf})
			r.Header.Set("Origin", a.Config.PublicOrigin)
			r.Header.Set("X-CSRF-Token", csrf)
			r.Header.Set("X-Synthetic-Identity", "admin")
			r.Header.Set("Idempotency-Key", "synthetic-mapping")
			w := httptest.NewRecorder()
			a.ServeHTTP(w, r)
			var out struct {
				Error struct {
					Code, Message, RequestID, Outcome string
					Retryable                         bool
				} `json:"error"`
			}
			if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
				t.Fatal(err)
			}
			if hits != 1 || w.Code != 503 || out.Error.Code != "DEPENDENCY_UNAVAILABLE" || out.Error.Retryable || out.Error.Outcome != "NOT_APPLIED" || strings.Contains(w.Body.String(), "synthetic-sensitive-driver-detail") {
				t.Fatal("query fault misclassified", hits, w.Code, w.Body.String())
			}
			if mode == "refresh_employee" {
				var row LoginSession
				if err := a.DB.First(&row, "session_hash = ?", textHash(raw)).Error; err != nil || row.Active {
					t.Fatal("failed refresh reactivated consumed session", err)
				}
				if _, err := a.Vault.Get(ref); err == nil {
					t.Fatal("failed refresh retained credential")
				}
			}
		})
	}
}

func TestOIDCHAProviderVerifiedQueryFaultsRemainTerminal(t *testing.T) {
	for _, mode := range []string{"callback_mapping", "callback_employee", "refresh_reactivation_employee"} {
		t.Run(mode, func(t *testing.T) {
			f := oidcTestFixture(t)
			state := f.start(t)
			if mode == "refresh_reactivation_employee" && f.callback(t, state) != 302 {
				t.Fatal("synthetic login failed")
			}
			table := f.app.DB.NamingStrategy.TableName("Employee")
			if mode == "callback_mapping" {
				table = f.app.DB.NamingStrategy.TableName("IdentityMapping")
			}
			queries, hits := 0, 0
			if err := f.app.DB.Callback().Query().Before("gorm:query").Register("test:verified_oidc_failure", func(tx *gorm.DB) {
				if tx.Statement.Table != table {
					return
				}
				queries++
				if mode == "refresh_reactivation_employee" && queries < 2 {
					return
				}
				hits++
				tx.AddError(errors.New("synthetic-sensitive-driver-detail"))
			}); err != nil {
				t.Fatal(err)
			}
			status := 0
			if mode == "refresh_reactivation_employee" {
				var out map[string]any
				status, out = f.post(t, "/api/core/v1/auth/refresh", true)
				raw, _ := json.Marshal(out)
				if strings.Contains(string(raw), "synthetic-sensitive-driver-detail") {
					t.Fatal("driver detail leaked")
				}
			} else {
				status = f.callback(t, state)
			}
			if hits != 1 || status != 503 {
				t.Fatal("verified identity query fault was not dependency error", mode, hits, status)
			}
			if mode != "refresh_reactivation_employee" {
				count := f.tokens
				if f.callback(t, state) != 401 || f.tokens != count {
					t.Fatal("query failure revived consumed OAuth state")
				}
			} else {
				var sessions []LoginSession
				if err := f.app.DB.Find(&sessions).Error; err != nil || len(sessions) != 1 || sessions[0].Active {
					t.Fatal("reactivation query failure revived session", err)
				}
				if _, err := f.app.Vault.Get(sessions[0].TokenRef); err == nil {
					t.Fatal("failed reactivation retained rotated credential")
				}
			}
		})
	}
}

type failingSharedRead struct{ SecretStore }

func (v failingSharedRead) Get(ref string) (string, error) {
	if strings.HasPrefix(ref, "oauth-") || strings.HasPrefix(ref, "session-") {
		return "", fail("SECRET_UNAVAILABLE", 503)
	}
	return v.SecretStore.Get(ref)
}
func TestOIDCHASharedCredentialFaultIs503AndTerminal(t *testing.T) {
	for _, mode := range []string{"callback", "refresh"} {
		t.Run(mode, func(t *testing.T) {
			f := oidcTestFixture(t)
			state := f.start(t)
			if mode == "refresh" && f.callback(t, state) != 302 {
				t.Fatal("fixture login failed")
			}
			f.app.Vault = failingSharedRead{f.app.Vault}
			status := 0
			if mode == "callback" {
				status = f.callback(t, state)
			} else {
				status, _ = f.post(t, "/api/core/v1/auth/refresh", true)
			}
			if status != 503 {
				t.Fatal("shared credential store fault misclassified", status)
			}
			if mode == "callback" {
				if f.callback(t, state) != 401 {
					t.Fatal("state resurrected")
				}
			} else {
				var sessions []LoginSession
				if err := f.app.DB.Find(&sessions).Error; err != nil || len(sessions) != 1 || sessions[0].Active {
					t.Fatal("session resurrected", err)
				}
			}
		})
	}
}
