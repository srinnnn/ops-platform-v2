package core

import (
	"context"
	"net/http/httptest"
	"strings"
	"time"

	"errors"
	"gorm.io/gorm"
	"net/http"
	"net/url"
	"testing"
)

type failingCleanupVault struct{ SecretStore }

func (failingCleanupVault) Delete(string) error {
	return errors.New("synthetic-private-credential-reference")
}

func TestOIDCCleanupFailureReportsServerRequestID(t *testing.T) {
	fixture := oidcTestFixture(t)
	fixture.app.Vault = failingCleanupVault{fixture.app.Vault}
	reported := make(chan string, 1)
	fixture.app.OnCredentialCleanupFailure = func(id string) { reported <- id }
	state := fixture.start(t)
	req, err := http.NewRequest(http.MethodGet, fixture.server.URL+"/api/core/v1/auth/callback?code=synthetic-code&state="+url.QueryEscape(state), nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("X-Request-ID", "client-value")
	resp, err := fixture.browser.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusFound {
		t.Fatalf("cleanup failure changed callback outcome: %d", resp.StatusCode)
	}
	select {
	case id := <-reported:
		if id == "" || id == "client-value" || id != resp.Header.Get("X-Request-ID") {
			t.Fatalf("diagnostic lost the server request ID: %q", id)
		}
	default:
		t.Fatal("cleanup failure did not emit a diagnostic")
	}
}

func TestOIDCCanceledRequestStillAttemptsBoundedCleanupAndReportsFailure(t *testing.T) {
	fixture := oidcTestFixture(t)
	app := fixture.app
	_, template, keys := haFixture(t)
	ha := *template.HA
	fingerprint, err := DatabaseFingerprint(app.Config)
	if err != nil {
		t.Fatal(err)
	}
	ha.ExpectedDatabaseFingerprint = fingerprint
	app.Config.HA = &ha
	for _, ref := range []string{ha.SigningSecretRef, ha.EncryptionSecretRef} {
		value, err := keys.Get(ref)
		if err != nil {
			t.Fatal(err)
		}
		if err := app.Vault.Put(ref, value); err != nil {
			t.Fatal(err)
		}
	}
	if err := InitializeHAContract(app.Config, app.DB, app.Vault); err != nil {
		t.Fatal(err)
	}
	if err := setupHA(app); err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	if err := app.DB.Callback().Create().Before("gorm:create").Register("test:cancel_attempt_insert", func(tx *gorm.DB) {
		if tx.Statement.Table == app.DB.NamingStrategy.TableName("OAuthAttempt") {
			cancel()
		}
	}); err != nil {
		t.Fatal(err)
	}
	const privateDetail = "synthetic-private-cleanup-driver-detail"
	cleanupAttempts := 0
	if err := app.DB.Callback().Delete().Before("gorm:delete").Register("test:fail_ha_cleanup", func(tx *gorm.DB) {
		if tx.Statement.Table != app.DB.NamingStrategy.TableName("HASecret") {
			return
		}
		cleanupAttempts++
		cleanup := tx.Statement.Context
		deadline, ok := cleanup.Deadline()
		if !errors.Is(ctx.Err(), context.Canceled) || cleanup.Err() != nil || !ok || time.Until(deadline) <= 0 || time.Until(deadline) > 5*time.Second {
			t.Errorf("cleanup did not use an active five-second context after cancellation")
		}
		tx.AddError(errors.New(privateDetail))
	}); err != nil {
		t.Fatal(err)
	}
	var diagnosticIDs []string
	app.OnCredentialCleanupFailure = func(id string) {
		diagnosticIDs = append(diagnosticIDs, id)
	}
	req := httptest.NewRequest(http.MethodGet, "/api/core/v1/auth/login", nil).WithContext(ctx)
	req.Header.Set("X-Request-ID", "untrusted-client-id")
	response := httptest.NewRecorder()
	app.ServeHTTP(response, req)

	requestID := response.Header().Get("X-Request-ID")
	if cleanupAttempts != 1 || len(diagnosticIDs) != 1 || requestID == "" || requestID == "untrusted-client-id" || diagnosticIDs[0] != requestID {
		t.Fatalf("expected exactly one cleanup and one server-correlated diagnostic; cleanup=%d diagnostics=%d status=%d context=%v response=%s", cleanupAttempts, len(diagnosticIDs), response.Code, ctx.Err(), response.Body.String())
	}
	if response.Code != http.StatusServiceUnavailable || strings.Contains(response.Body.String(), privateDetail) {
		t.Fatalf("unexpected response status or sensitive details: %d", response.Code)
	}
	assertAuthError(t, response, "DEPENDENCY_UNAVAILABLE")
}
