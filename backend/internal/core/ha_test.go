package core

import (
	"context"
	"encoding/base64"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"gorm.io/gorm"
)

func haFixture(t *testing.T) (*App, Config, *MemoryVault) {
	t.Helper()
	a := testApp(t)
	v := &MemoryVault{Values: map[string]string{"ha-sign": base64.StdEncoding.EncodeToString([]byte(strings.Repeat("S", 32))), "ha-encrypt": base64.StdEncoding.EncodeToString([]byte(strings.Repeat("E", 32))), "uac-static": "synthetic-client"}}
	c := a.Config
	fingerprint, err := DatabaseFingerprint(c)
	if err != nil {
		t.Fatal(err)
	}
	c.HA = &HAConfig{Replicas: 2, ClusterID: "synthetic-cluster", ConfigVersion: "v1", SourceVersion: RuntimeSourceVersion, SigningSecretRef: "ha-sign", EncryptionSecretRef: "ha-encrypt", SharedStorageID: "synthetic-shared-storage", ExpectedDatabaseFingerprint: fingerprint}
	return a, c, v
}

func haNode(t *testing.T, base *App, c Config, v SecretStore) *App {
	t.Helper()
	node, err := NewApp(c, base.DB, v, base.Identity)
	if err != nil {
		t.Fatal(err)
	}
	return node
}

func TestHAExplicitContractAndMismatchGuards(t *testing.T) {
	base, c, v := haFixture(t)
	if _, err := NewApp(c, base.DB, v, base.Identity); err == nil {
		t.Fatal("startup auto-enrolled unknown database")
	}
	var count int64
	if err := base.DB.Model(&HAContract{}).Count(&count).Error; err != nil || count != 0 {
		t.Fatal("startup changed contract", count, err)
	}
	if err := InitializeHAContract(c, base.DB, v); err != nil {
		t.Fatal(err)
	}
	if err := InitializeHAContract(c, base.DB, v); err == nil {
		t.Fatal("existing enrollment overwritten")
	}
	node1 := haNode(t, base, c, v)
	node2 := haNode(t, base, c, v)
	if string(node1.cursorKey) != string(node2.cursorKey) || len(node1.cursorKey) != 32 {
		t.Fatal("unshared signing configuration")
	}
	for _, mode := range []string{"config", "source", "db-pin", "db-target", "storage", "replicas", "sign-key", "enc-key"} {
		t.Run(mode, func(t *testing.T) {
			changed := c
			h := *c.HA
			changed.HA = &h
			keys := &MemoryVault{Values: map[string]string{}}
			for k, val := range v.Values {
				keys.Values[k] = val
			}
			switch mode {
			case "config":
				h.ConfigVersion = "v2"
			case "source":
				h.SourceVersion = "wrong-source"
			case "db-pin":
				h.ExpectedDatabaseFingerprint = strings.Repeat("0", 64)
			case "db-target":
				changed.DatabaseDSN = "file:another-synthetic-database"
			case "storage":
				h.SharedStorageID = "other-storage"
			case "replicas":
				h.Replicas = 1
			case "sign-key":
				keys.Values["ha-sign"] = base64.StdEncoding.EncodeToString([]byte(strings.Repeat("X", 32)))
			case "enc-key":
				keys.Values["ha-encrypt"] = base64.StdEncoding.EncodeToString([]byte(strings.Repeat("Y", 32)))
			}
			if _, err := NewApp(changed, base.DB, keys, base.Identity); err == nil {
				t.Fatal("mismatched node admitted", mode)
			}
		})
	}
	if err := base.DB.Model(&HAContract{}).Where("id = ?", "core").Update("config_digest", "changed").Error; err != nil {
		t.Fatal(err)
	}
	if err := node1.haCheck(context.Background()); err == nil {
		t.Fatal("runtime contract mutation accepted")
	}
	if err := node2.haCheck(context.Background()); err == nil {
		t.Fatal("second node contract mutation accepted")
	}
}

func TestHASharedEncryptedReferences(t *testing.T) {
	base, c, v := haFixture(t)
	if err := InitializeHAContract(c, base.DB, v); err != nil {
		t.Fatal(err)
	}
	first, second := haNode(t, base, c, v), haNode(t, base, c, v)
	ref := "session-" + newID()
	if err := first.Vault.Put(ref, "synthetic-token-material"); err != nil {
		t.Fatal(err)
	}
	value, err := second.Vault.Get(ref)
	if err != nil || value != "synthetic-token-material" {
		t.Fatal("shared secret not readable", err)
	}
	var row HASecret
	if err := base.DB.First(&row, "ref = ?", ref).Error; err != nil {
		t.Fatal(err)
	}
	if strings.Contains(row.Ciphertext, "synthetic-token-material") {
		t.Fatal("plaintext persisted")
	}
	oldCiphertext := row.Ciphertext
	if err := first.Vault.Put(ref, "synthetic-token-material"); err != nil {
		t.Fatal(err)
	}
	if err := base.DB.First(&row, "ref = ?", ref).Error; err != nil {
		t.Fatal(err)
	}
	if row.Ciphertext == oldCiphertext {
		t.Fatal("nonce reused")
	}
	otherRef := "session-" + newID()
	if err := base.DB.Create(&HASecret{Ref: otherRef, Ciphertext: row.Ciphertext}).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := second.Vault.Get(otherRef); err == nil {
		t.Fatal("reference substitution accepted")
	}
	if err := base.DB.Model(&HASecret{}).Where("ref = ?", ref).Update("ciphertext", "corrupt").Error; err != nil {
		t.Fatal(err)
	}
	if _, err := second.Vault.Get(ref); err == nil {
		t.Fatal("ciphertext corruption accepted")
	}
	if err := first.Vault.Delete(ref); err != nil {
		t.Fatal(err)
	}
	if _, err := second.Vault.Get(ref); err == nil {
		t.Fatal("deleted transient credential fell back")
	}
	if err := v.Put(ref, "node-local-fallback"); err != nil {
		t.Fatal(err)
	}
	if _, err := second.Vault.Get(ref); err == nil {
		t.Fatal("missing shared reference read node-local fallback")
	}
	if value, err := second.Vault.Get("uac-static"); err != nil || value != "synthetic-client" {
		t.Fatal("static provider configuration lost", err)
	}
	if err := second.Vault.Put("uac-static", "forbidden"); err == nil {
		t.Fatal("transient store changed static configuration")
	}
}

func TestHASchemaKeyAndSessionConsistency(t *testing.T) {
	base, c, v := haFixture(t)
	if err := InitializeHAContract(c, base.DB, v); err != nil {
		t.Fatal(err)
	}
	first, second := haNode(t, base, c, v), haNode(t, base, c, v)
	raw := "synthetic-session-" + newID()
	s := LoginSession{SessionHash: textHash(raw), EmployeeID: "user", CSRFHash: textHash("synthetic-csrf"), TokenRef: "session-" + newID(), ExpiresAt: now().Add(time.Hour), Active: true}
	if err := first.DB.Create(&s).Error; err != nil {
		t.Fatal(err)
	}
	request := httptest.NewRequest("GET", "https://core.example.test/api/core/v1/me", nil)
	request.AddCookie(&http.Cookie{Name: sessionCookie, Value: raw})
	provider := &SessionIdentity{}
	if p, err := provider.Authenticate(second, request); err != nil || p.EmployeeID != "user" {
		t.Fatal("session did not cross nodes", err)
	}
	restarted := haNode(t, base, c, v)
	if _, err := provider.Authenticate(restarted, request); err != nil {
		t.Fatal("restart lost database session", err)
	}
	if err := first.DB.Model(&LoginSession{}).Where("session_hash = ?", s.SessionHash).Update("revoked", true).Error; err != nil {
		t.Fatal(err)
	}
	for _, node := range []*App{first, second, restarted} {
		_, err := provider.Authenticate(node, request)
		var api *APIError
		if !errors.As(err, &api) || api.Status != 401 {
			t.Fatal("revoked session accepted", err)
		}
	}
	if err := base.DB.Delete(&SchemaMigration{}, "version = ?", CurrentSchemaVersion).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := NewApp(c, base.DB, v, base.Identity); err == nil {
		t.Fatal("wrong schema started")
	}
}

func TestSessionDependencyFailureIsNotUnauthenticated(t *testing.T) {
	for _, table := range []string{"login_sessions", "employees"} {
		t.Run(table, func(t *testing.T) {
			a := testApp(t)
			raw := "synthetic-session-" + newID()
			if err := a.DB.Create(&LoginSession{SessionHash: textHash(raw), EmployeeID: "user", ExpiresAt: now().Add(time.Hour), Active: true}).Error; err != nil {
				t.Fatal(err)
			}
			if err := a.DB.Callback().Query().Before("gorm:query").Register("test:session_failure", func(tx *gorm.DB) {
				if tx.Statement.Table == table {
					tx.AddError(errors.New("synthetic-private-detail"))
				}
			}); err != nil {
				t.Fatal(err)
			}
			r := httptest.NewRequest("GET", "https://core.example.test/api/core/v1/me", nil)
			r.AddCookie(&http.Cookie{Name: sessionCookie, Value: raw})
			a.Identity = &SessionIdentity{}
			w := httptest.NewRecorder()
			a.ServeHTTP(w, r)
			if w.Code != 503 || strings.Contains(w.Body.String(), "synthetic-private-detail") {
				t.Fatal("database failure became identity failure", w.Code, w.Body.String())
			}
		})
	}
}

func TestHADatabaseFingerprintCanonicalization(t *testing.T) {
	a := Config{Mode: "local", DatabaseDriver: "postgres", DatabaseDSN: "postgres://synthetic@localhost/ops_core_test_ha?sslmode=require&connect_timeout=2"}
	b := a
	b.DatabaseDSN = "postgresql://synthetic@localhost/ops_core_test_ha?connect_timeout=2&sslmode=require"
	x, err := DatabaseFingerprint(a)
	if err != nil {
		t.Fatal(err)
	}
	y, err := DatabaseFingerprint(b)
	if err != nil || x != y {
		t.Fatal("query ordering changed identity", err)
	}
	b.DatabaseDSN = "postgres://synthetic:forbidden@localhost/ops_core_test_ha"
	if _, err := DatabaseFingerprint(b); err == nil {
		t.Fatal("credential DSN accepted")
	}
}

func TestHARejectsFutureSchemaAtStartupAndRuntime(t *testing.T) {
	base, c, v := haFixture(t)
	if err := InitializeHAContract(c, base.DB, v); err != nil {
		t.Fatal(err)
	}
	node := haNode(t, base, c, v)
	if err := base.DB.Create(&SchemaMigration{Version: "future-0003", AppliedAt: now()}).Error; err != nil {
		t.Fatal(err)
	}
	if node.haCheck(context.Background()) == nil {
		t.Fatal("future schema passed running node")
	}
	if _, err := NewApp(c, base.DB, v, base.Identity); err == nil {
		t.Fatal("future schema passed startup")
	}
}
