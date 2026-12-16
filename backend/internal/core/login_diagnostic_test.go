package core

import (
	"encoding/json"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/srinnnn/ops-core/internal/logging"
)

func TestLoginCallbackDiagnostics(t *testing.T) {
	f := oidcTestFixture(t)
	type observed struct {
		id     string
		detail logging.LoginDetail
	}
	events := make(chan observed, 4)
	f.app.OnLoginDiagnostic = func(id string, d logging.LoginDetail) { events <- observed{id, d} }
	state := f.start(t)
	start := <-events
	if start.detail.Reason != "redirect_issued" || start.detail.Correlation != loginCorrelation(state) || start.detail.Correlation == "" {
		t.Fatal(start)
	}
	origin, binding := validationBrowserBinding(t, f)
	callback := func(state, code, reason string, status int) {
		t.Helper()
		resp, err := f.browser.Get(f.server.URL + "/api/core/v1/auth/callback?" + url.Values{"state": {state}, "code": {code}}.Encode())
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		got := <-events
		if resp.StatusCode != status || got.detail.Reason != reason || got.id == "" || got.id != resp.Header.Get("X-Request-ID") {
			t.Fatalf("callback status %d diagnostic %+v", resp.StatusCode, got)
		}
		if got.detail.Correlation != loginCorrelation(state) {
			t.Fatal("attempt correlation mismatch")
		}
		if status == 401 {
			var body struct {
				Error struct {
					RequestID string `json:"request_id"`
					Code      string
				}
			}
			if json.NewDecoder(resp.Body).Decode(&body) != nil || body.Error.RequestID != got.id {
				t.Fatal("unrelated diagnostic")
			}
			want := "OIDC_INVALID_STATE"
			switch reason {
			case "cookie_missing", "state_missing", "state_too_long", "code_too_long":
				want = "OIDC_INVALID_CALLBACK"
			}
			if body.Error.Code != want || got.detail.EmployeeResolved {
				t.Fatal("changed rejection contract")
			}
		} else if status == 302 {
			var ev AuditEvent
			if got.detail.AttemptAgeMS == nil || !got.detail.EmployeeResolved || f.app.DB.Where("action = ?", "identity.login.success").First(&ev).Error != nil || ev.ActorID != "synthetic-employee" || ev.Category != "AUTHENTICATION" || ev.Details["request_id"] != got.id || ev.Details["match_method"] != "issuer_sub" {
				t.Fatal("missing committed audit linkage")
			}
		}
	}
	callback("", "x", "state_missing", 401)
	callback(strings.Repeat("a", 257), "x", "state_too_long", 401)
	callback(state, strings.Repeat("x", 4097), "code_too_long", 401)
	set := func(value string, age int) {
		f.browser.Jar.SetCookies(origin, []*http.Cookie{secureCookie(browserCookie, value, age, true)})
	}
	set("", -1)
	callback(state, "x", "cookie_missing", 401)
	set("different", 300)
	callback(state, "x", "browser_mismatch", 401)
	set(binding, 300)
	callback(strings.Repeat("a", 64), "x", "state_unknown", 401)
	callback(state, "synthetic-code", "created", 302)
	set(binding, 300)
	callback(state, "x", "state_consumed", 401)
	state = f.start(t)
	<-events
	if err := f.app.DB.Model(&OAuthAttempt{}).Where("state_hash = ?", textHash(state)).Update("expires_at", now().Add(-time.Second)).Error; err != nil {
		t.Fatal(err)
	}
	callback(state, "x", "state_expired", 401)
	var logins []AuditEvent
	if err := f.app.DB.Where("category = ? AND action = ?", "AUTHENTICATION", "identity.login.success").Find(&logins).Error; err != nil || len(logins) != 1 {
		t.Fatal("expected only the authenticated callback", err, len(logins))
	}
	date := logins[0].OccurredAt.In(auditShanghai).Format(time.DateOnly)
	raw, err := dailyAuditUsage(f.app.DB, "date="+date, true)
	if err != nil {
		t.Fatal(err)
	}
	page := raw.(map[string]any)
	if page["login_employee_count"] != 1 || page["business_employee_count"] != 0 || page["business_execute_count"] != int64(0) {
		t.Fatal("login and business usage must remain separate")
	}
}

func TestLoginFailureAuditOnlyCountsConsumedAttempt(t *testing.T) {
	f := oidcTestFixture(t)
	state := f.start(t)
	for i := 0; i < 2; i++ {
		res, err := f.browser.Get(f.server.URL + "/api/core/v1/auth/callback?state=" + state + "&error=access_denied")
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		if res.StatusCode < 400 {
			t.Fatal(res.StatusCode)
		}
	}
	var events []AuditEvent
	if err := f.app.DB.Where("action = ?", "identity.login.failed").Find(&events).Error; err != nil || len(events) != 1 {
		t.Fatal(err, len(events))
	}
	ev := events[0]
	if ev.Status != "failed" || ev.ActorID != "" || ev.Category != "AUTHENTICATION" || len(ev.Details) != 2 || ev.Details["stage"] != "callback" || ev.Details["request_id"] == nil {
		t.Fatal("unexpected login failure details", ev.Details)
	}
}

func TestLoginAuditFailureRollsBackSession(t *testing.T) {
	f := oidcTestFixture(t)
	enableDomainAccountFixture(t, f.app)
	f.preferredUsername = "fixture.login"
	if err := f.app.DB.Exec("CREATE TRIGGER block_login_audit BEFORE INSERT ON audit_events WHEN NEW.action='identity.login.success' BEGIN SELECT RAISE(ABORT,'fixture'); END").Error; err != nil {
		t.Fatal(err)
	}
	if status := f.callback(t, f.start(t)); status != 503 || validationSessionCount(t, f) != 0 {
		t.Fatalf("unexpected session after failed audit: %d", status)
	}
	if got, err := f.app.adminLoginRegistration(f.app.DB, "synthetic-employee"); err != nil || len(got) != 2 {
		t.Fatal("login identifiers were not rolled back with the session", err)
	}
}

func TestLoginUnknownCommitCleansUndeliveredCredential(t *testing.T) {
	for _, mode := range []string{"committed", "rolled-back"} {
		t.Run(mode, func(t *testing.T) {
			f := oidcTestFixture(t)
			state := f.start(t)
			fault := installUploadCommitFault(t, f.app, mode)
			events := make(chan logging.LoginDetail, 1)
			f.app.OnLoginDiagnostic = func(_ string, d logging.LoginDetail) { events <- d }
			response, err := f.browser.Get(f.server.URL + "/api/core/v1/auth/callback?" + url.Values{"state": {state}, "code": {"synthetic-code"}}.Encode())
			if err != nil {
				t.Fatal(err)
			}
			defer response.Body.Close()
			var envelope struct{ Error struct{ Outcome string } }
			if err := json.NewDecoder(response.Body).Decode(&envelope); err != nil {
				t.Fatal(err)
			}
			select {
			case diag := <-events:
				if diag.Reason != "commit_unknown" {
					t.Fatalf("unexpected diagnostic %q", diag.Reason)
				}
			default:
				t.Fatal("missing commit diagnostic")
			}
			if response.StatusCode != http.StatusServiceUnavailable || envelope.Error.Outcome != "UNKNOWN" || fault.begins != 2 {
				t.Fatal("expected lost session commit receipt")
			}
			if len(response.Cookies()) != 0 {
				t.Fatal("unexpected cookie issued after unknown commit")
			}
			vault := f.app.Vault.(*MemoryVault)
			vault.mu.Lock()
			defer vault.mu.Unlock()
			for ref := range vault.Values {
				if strings.HasPrefix(ref, "session-") {
					t.Fatal("undelivered session credential retained")
				}
			}
		})
	}
}
