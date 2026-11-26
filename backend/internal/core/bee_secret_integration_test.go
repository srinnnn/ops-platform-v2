package core

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"gorm.io/gorm"
)

// Only synthetic values are injected. No test reads the developer's OS vault
// or inherits a BEE configuration, and the SQLite file belongs to t.TempDir.
func beeIntegrationConfig(t *testing.T, c Config) Config {
	t.Helper()
	c.Mode, c.DatabaseDriver = "test", "sqlite"
	c.DatabaseDSN = "file:" + filepath.ToSlash(filepath.Join(t.TempDir(), "bee.db")) + "?_pragma=busy_timeout(5000)"
	c.EnableLocal = false
	fingerprint, err := DatabaseFingerprint(c)
	if err != nil {
		t.Fatal(err)
	}
	c.HA = &HAConfig{Replicas: 1, DeploymentEnvironment: "sit", ClusterID: "synthetic-bee", ConfigVersion: "v1", SourceVersion: RuntimeSourceVersion,
		SigningSecretRef: "bee-sign", EncryptionSecretRef: "bee-encrypt", SharedStorageID: "synthetic-storage", ExpectedDatabaseFingerprint: fingerprint}
	c.SecretProvider = &SecretProviderConfig{Type: "bee-env", Bindings: map[string]string{
		"bee-sign": "OPS_CORE_SIGNING_KEY_V1", "bee-encrypt": "OPS_CORE_ENCRYPTION_KEY_V1",
	}}
	for _, name := range []string{"OPS_CORE_SIGNING_KEY_V1", "OPS_CORE_ENCRYPTION_KEY_V1"} {
		key := make([]byte, 32)
		if _, err := rand.Read(key); err != nil {
			t.Fatal(err)
		}
		t.Setenv(name, base64.StdEncoding.EncodeToString(key))
	}
	if c.ClientSecretRef != "" {
		c.SecretProvider.Bindings[c.ClientSecretRef] = "OPS_CORE_OIDC_CLIENT_SECRET"
		t.Setenv("OPS_CORE_OIDC_CLIENT_SECRET", "synthetic-secret")
	}
	return c
}

func beeIntegrationDB(t *testing.T, c Config, initialize bool) *gorm.DB {
	t.Helper()
	v, err := NewSecretStore(c)
	if err != nil {
		t.Fatal(err)
	}
	db, err := OpenDB(c, v)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { raw, _ := db.DB(); _ = raw.Close() })
	if initialize {
		if err := Migrate(db); err != nil {
			t.Fatal(err)
		}
		if _, err := NewApp(c, db, nil, nil); err == nil {
			t.Fatal("unenrolled BEE application started")
		}
		var count int64
		if err := db.Model(&HAContract{}).Count(&count).Error; err != nil || count != 0 {
			t.Fatal("startup changed enrollment", err)
		}
		if err := InitializeHAContract(c, db, v); err != nil {
			t.Fatal(err)
		}
	}
	return db
}

func beeIntegrationNode(t *testing.T, c Config, db *gorm.DB) *App {
	t.Helper()
	// The production constructor must select the configured provider itself.
	a, err := NewApp(c, db, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if a.Vault.Synthetic() {
		t.Fatal("BEE selected a synthetic secret provider")
	}
	return a
}

func beeAssertCiphertext(t *testing.T, db *gorm.DB, ref, plaintext string) string {
	t.Helper()
	var row HASecret
	if err := db.First(&row, "ref = ?", ref).Error; err != nil {
		t.Fatal(err)
	}
	sealed, err := base64.StdEncoding.Strict().DecodeString(row.Ciphertext)
	if err != nil {
		t.Fatal("stored ciphertext is not canonical encoding")
	}
	if len(sealed) == 0 || strings.Contains(row.Ciphertext, plaintext) || bytes.Contains(sealed, []byte(plaintext)) {
		t.Fatal("transient material was not encrypted")
	}
	return row.Ciphertext
}

func beeAssertNoPlaintextOnDisk(t *testing.T, c Config, values ...string) {
	t.Helper()
	path, _, _ := strings.Cut(strings.TrimPrefix(c.DatabaseDSN, "file:"), "?")
	paths, err := filepath.Glob(path + "*") // Includes SQLite WAL/journal, if present.
	if err != nil || len(paths) == 0 {
		t.Fatal("test database files unavailable", err)
	}
	for _, path := range paths {
		data, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		for _, value := range values {
			if value == "" || bytes.Contains(data, []byte(value)) {
				t.Fatal("plaintext authentication material reached SQLite storage")
			}
		}
	}
}

func TestBEESecretOIDCAcrossRestarts(t *testing.T) {
	f := oidcTestFixture(t) // Reuse the real synthetic TLS discovery/JWKS/token server.
	f.server.Close()
	var active atomic.Pointer[App]
	f.server = httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		active.Load().ServeHTTP(w, r)
	}))
	t.Cleanup(f.server.Close)
	c := beeIntegrationConfig(t, f.app.Config)
	c.PublicOrigin = f.server.URL
	c.RedirectURI = f.server.URL + "/api/core/v1/auth/callback"
	c.PostLogoutURI = f.server.URL + "/logged-out"
	db := beeIntegrationDB(t, c, true)
	if err := db.Create(&Employee{ID: "synthetic-employee", Name: "Synthetic", Status: "ACTIVE", Revision: 1}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&IdentityMapping{ID: newID(), SubjectKey: IdentityKey(c.Issuer, f.subject), EmployeeID: "synthetic-employee", Revision: 1}).Error; err != nil {
		t.Fatal(err)
	}
	install := func() {
		f.app = beeIntegrationNode(t, c, db)
		f.app.HTTPClient = f.issuer.Client()
		active.Store(f.app)
	}
	install()
	f.browser = f.server.Client()
	f.browser.Jar, _ = cookiejar.New(nil)
	f.browser.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	restart := func() {
		// Every replacement has a new SQL pool, EnvVault snapshot and App. The
		// TLS front door stays fixed, as a deployment's external origin would.
		raw, _ := db.DB()
		if err := raw.Close(); err != nil {
			t.Fatal(err)
		}
		db = beeIntegrationDB(t, c, false)
		install()
	}

	state := f.start(t)
	var attempt OAuthAttempt
	if err := db.First(&attempt, "state_hash = ?", textHash(state)).Error; err != nil {
		t.Fatal(err)
	}
	transient, err := f.app.Vault.Get(attempt.SecretRef)
	if err != nil {
		t.Fatal(err)
	}
	beeAssertCiphertext(t, db, attempt.SecretRef, transient)
	beeAssertNoPlaintextOnDisk(t, c, transient, f.nonce, "synthetic-secret", os.Getenv("OPS_CORE_SIGNING_KEY_V1"), os.Getenv("OPS_CORE_ENCRYPTION_KEY_V1"))
	restart()
	if got, err := f.app.Vault.Get(attempt.SecretRef); err != nil || got != transient {
		t.Fatal("restart lost the PKCE/nonce material", err)
	}
	if status := f.callback(t, state); status != http.StatusFound {
		t.Fatalf("callback after restart: %d", status)
	}
	if _, err := f.app.Vault.Get(attempt.SecretRef); err == nil {
		t.Fatal("consumed OAuth secret remained readable")
	}
	if status := f.callback(t, state); status != http.StatusUnauthorized || f.tokens != 1 {
		t.Fatal("consumed state was exchanged again")
	}
	var session LoginSession
	if err := db.First(&session).Error; err != nil {
		t.Fatal(err)
	}
	firstCiphertext := beeAssertCiphertext(t, db, session.TokenRef, "synthetic-access")
	restart()
	response, err := f.browser.Get(f.server.URL + "/api/core/v1/me")
	if err != nil {
		t.Fatal(err)
	}
	body, err := io.ReadAll(response.Body)
	response.Body.Close()
	if err != nil || response.StatusCode != http.StatusOK || !strings.Contains(string(body), "synthetic-employee") || strings.Contains(string(body), "synthetic-access") {
		t.Fatal("session identity did not survive restart, or tokens escaped")
	}
	if status, _ := f.post(t, "/api/core/v1/auth/refresh", false); status != http.StatusForbidden {
		t.Fatalf("missing CSRF accepted: %d", status)
	}
	if status, result := f.post(t, "/api/core/v1/auth/refresh", true); status != http.StatusOK || result["refreshed"] != true || f.refreshes != 1 {
		t.Fatalf("refresh after restart: %d", status)
	}
	if after := beeAssertCiphertext(t, db, session.TokenRef, "synthetic-access"); after == firstCiphertext {
		t.Fatal("refresh did not replace encrypted token material")
	}
	beeAssertNoPlaintextOnDisk(t, c, "synthetic-access", "synthetic-refresh", "synthetic-secret")
	restart()
	origin, err := url.Parse(f.server.URL)
	if err != nil {
		t.Fatal(err)
	}
	priorCookies := f.browser.Jar.Cookies(origin)
	if status, result := f.post(t, "/api/core/v1/auth/logout", true); status != http.StatusOK || result["upstream_revoked"] != true {
		t.Fatalf("logout after restart: %d", status)
	}
	restart()
	if _, err := f.app.Vault.Get(session.TokenRef); err == nil {
		t.Fatal("logout token reappeared after restart")
	}
	request, err := http.NewRequest(http.MethodGet, f.server.URL+"/api/core/v1/me", nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, cookie := range priorCookies {
		request.AddCookie(cookie)
	}
	response, err = f.browser.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	response.Body.Close()
	if response.StatusCode != http.StatusUnauthorized {
		t.Fatalf("logout session accepted: %d", response.StatusCode)
	}
	var audit []AuditEvent
	if err := db.Find(&audit).Error; err != nil {
		t.Fatal(err)
	}
	encoded, err := json.Marshal(audit)
	if err != nil || strings.Contains(string(encoded), "synthetic-access") || strings.Contains(string(encoded), "synthetic-refresh") || strings.Contains(string(encoded), "synthetic-secret") {
		t.Fatal("authentication material escaped into audit")
	}
}

func TestBEESecretCleanupAndFailureGuards(t *testing.T) {
	c := beeIntegrationConfig(t, Config{})
	db := beeIntegrationDB(t, c, true)
	a := beeIntegrationNode(t, c, db)
	expiredRef, expiredSessionRef, currentRef := "oauth-"+newID(), "session-"+newID(), "session-"+newID()
	for _, ref := range []string{expiredRef, expiredSessionRef, currentRef} {
		if err := a.Vault.Put(ref, "synthetic-transient"); err != nil {
			t.Fatal(err)
		}
	}
	if err := db.Create(&OAuthAttempt{StateHash: textHash(newID()), SecretRef: expiredRef, ExpiresAt: now().Add(-time.Minute)}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&LoginSession{SessionHash: textHash(newID()), TokenRef: currentRef, ExpiresAt: now().Add(time.Hour), Active: true}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&LoginSession{SessionHash: textHash(newID()), TokenRef: expiredSessionRef, ExpiresAt: now().Add(-time.Minute), Active: true}).Error; err != nil {
		t.Fatal(err)
	}
	if err := a.CleanupAuth(); err != nil {
		t.Fatal(err)
	}
	if _, err := a.Vault.Get(expiredRef); err == nil {
		t.Fatal("expired OAuth secret retained")
	}
	if _, err := a.Vault.Get(expiredSessionRef); err == nil {
		t.Fatal("expired session secret retained")
	}
	if value, err := a.Vault.Get(currentRef); err != nil || value != "synthetic-transient" {
		t.Fatal("cleanup removed unexpired material", err)
	}
	var attempts int64
	if err := db.Model(&OAuthAttempt{}).Count(&attempts).Error; err != nil || attempts != 0 {
		t.Fatal("expired attempt retained", err)
	}
	var sessions int64
	if err := db.Model(&LoginSession{}).Count(&sessions).Error; err != nil || sessions != 1 {
		t.Fatal("cleanup did not preserve exactly the unexpired session", err)
	}

	ciphertext := beeAssertCiphertext(t, db, currentRef, "synthetic-transient")
	otherRef := "session-" + newID()
	if err := db.Create(&HASecret{Ref: otherRef, Ciphertext: ciphertext}).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := a.Vault.Get(otherRef); err == nil || err.Error() != "SECRET_UNAVAILABLE" {
		t.Fatal("cross-reference ciphertext substitution accepted")
	}
	if err := db.Model(&HASecret{}).Where("ref = ?", currentRef).Update("ciphertext", "corrupt").Error; err != nil {
		t.Fatal(err)
	}
	if _, err := a.Vault.Get(currentRef); err == nil || err.Error() != "SECRET_UNAVAILABLE" {
		t.Fatal("corrupt ciphertext accepted")
	}
	originalKey := os.Getenv("OPS_CORE_ENCRYPTION_KEY_V1")
	changed := make([]byte, 32)
	if _, err := rand.Read(changed); err != nil {
		t.Fatal(err)
	}
	t.Setenv("OPS_CORE_ENCRYPTION_KEY_V1", base64.StdEncoding.EncodeToString(changed))
	if _, err := NewApp(c, db, nil, nil); err == nil {
		t.Fatal("changed encryption key admitted")
	}
	wrongVault, err := NewSecretStore(c)
	if err != nil {
		t.Fatal(err)
	}
	if err := RenewHAContract(c, db, wrongVault); err == nil || err.Error() != "HA_ENCRYPTION_KEY_ROTATION_UNSUPPORTED" {
		t.Fatal("renewal replaced the key protecting old ciphertext")
	}
	t.Setenv("OPS_CORE_ENCRYPTION_KEY_V1", originalKey)
	if err := db.Model(&HAContract{}).Where("id = ?", "core").Update("config_digest", "different").Error; err != nil {
		t.Fatal(err)
	}
	w := httptest.NewRecorder()
	a.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/health/ready", nil))
	if w.Code != http.StatusServiceUnavailable || !strings.Contains(w.Body.String(), "HA_CONTRACT_MISMATCH") {
		t.Fatal("running app ignored changed enrollment")
	}
	raw, _ := db.DB()
	_ = raw.Close()
	if _, err := a.Vault.Get(currentRef); err == nil || err.Error() != "SECRET_UNAVAILABLE" {
		t.Fatal("closed database did not fail closed")
	}
	if err := a.CleanupAuth(); err == nil {
		t.Fatal("cleanup masked database failure")
	}
}

// This entry exists only in the test binary. It does not add a runtime route or
// bypass authentication in the shipped service. The parent provides synthetic
// environment values and a test-owned SQLite configuration.
func TestBEESecretProcessNode(t *testing.T) {
	path := os.Getenv("OPS_CORE_TEST_BEE_NODE_CONFIG")
	if path == "" {
		t.Skip("subprocess fixture only")
	}
	c, err := LoadConfig(path)
	if err != nil || c.Mode != "test" || c.DatabaseDriver != "sqlite" || c.HA == nil || c.HA.DeploymentEnvironment != "sit" {
		t.Fatal("invalid synthetic process configuration")
	}
	db := beeIntegrationDB(t, c, false)
	a := beeIntegrationNode(t, c, db)
	ref := os.Getenv("OPS_CORE_TEST_BEE_NODE_REF")
	const value = "synthetic-independent-process-token"
	switch os.Getenv("OPS_CORE_TEST_BEE_NODE_ACTION") {
	case "write":
		err = a.Vault.Put(ref, value)
	case "read-delete":
		var got string
		got, err = a.Vault.Get(ref)
		if err == nil && got != value {
			err = errors.New("synthetic content mismatch")
		}
		if err == nil {
			err = a.Vault.Delete(ref)
		}
	case "verify-deleted":
		_, err = a.Vault.Get(ref)
		if err == nil || err.Error() != "SECRET_UNAVAILABLE" {
			t.Fatal("deleted material remained readable")
		}
		err = nil
	default:
		t.Fatal("unknown synthetic process operation")
	}
	if err != nil {
		t.Fatal("synthetic process operation failed")
	}
	fmt.Printf("BEE_SECRET_PROCESS_OK pid=%d\n", os.Getpid())
}

func TestBEESecretIndependentProcessPersistence(t *testing.T) {
	c := beeIntegrationConfig(t, Config{})
	db := beeIntegrationDB(t, c, true)
	config, err := json.Marshal(c)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "synthetic-config.json")
	if err := os.WriteFile(path, config, 0600); err != nil {
		t.Fatal(err)
	}
	ref := "session-" + newID()
	seen := make(map[string]bool)
	for _, action := range []string{"write", "read-delete", "verify-deleted"} {
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestBEESecretProcessNode$", "-test.count=1", "-test.timeout=15s", "-test.v")
		for _, entry := range os.Environ() {
			if !strings.HasPrefix(strings.ToUpper(entry), "OPS_CORE_") {
				cmd.Env = append(cmd.Env, entry)
			}
		}
		cmd.Env = append(cmd.Env,
			"OPS_CORE_SIGNING_KEY_V1="+os.Getenv("OPS_CORE_SIGNING_KEY_V1"),
			"OPS_CORE_ENCRYPTION_KEY_V1="+os.Getenv("OPS_CORE_ENCRYPTION_KEY_V1"),
			"OPS_CORE_TEST_BEE_NODE_CONFIG="+path, "OPS_CORE_TEST_BEE_NODE_REF="+ref, "OPS_CORE_TEST_BEE_NODE_ACTION="+action)
		output, err := cmd.CombinedOutput()
		cancel()
		if err != nil {
			t.Fatalf("synthetic process %s failed: %v\n%s", action, err, output)
		}
		marker := "BEE_SECRET_PROCESS_OK pid="
		start := strings.Index(string(output), marker)
		if start < 0 {
			t.Fatal("missing process completion")
		}
		pid := strings.Fields(string(output)[start+len(marker):])[0]
		if seen[pid] {
			t.Fatal("process did not change")
		}
		seen[pid] = true
		t.Logf("%s completed in process %s", action, pid)
		if action == "write" {
			beeAssertCiphertext(t, db, ref, "synthetic-independent-process-token")
		}
	}
	var count int64
	if err := db.Model(&HASecret{}).Count(&count).Error; err != nil || count != 0 {
		t.Fatal("deleted process secret remained persisted", err)
	}
}
