package core

import (
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

func beeProviderKey(t *testing.T) string {
	t.Helper()
	var key [32]byte
	if _, err := rand.Read(key[:]); err != nil {
		t.Fatal(err)
	}
	return base64.StdEncoding.EncodeToString(key[:])
}

func beeProviderFixture(t *testing.T) (Config, map[string]string) {
	t.Helper()
	c := Config{
		Mode: "test", DatabaseDriver: "sqlite", DatabaseDSN: "file:bee-provider-fixture?mode=memory&cache=shared",
		Issuer: "https://provider.example.invalid", ClientID: "isolated-client", RedirectURI: "https://portal.example.invalid/callback", ClientSecretRef: "oidc-static",
		UACDomainAccountMapping: true, UACDomainAccountActiveKey: "v1", UACDomainAccountKeyRefs: map[string]string{"v1": "domain-v1"},
		AuditDashboard: &AuditDashboardConfig{ActiveCursorKey: "v1", CursorKeyRefs: map[string]string{"v1": "cursor-v1"}},
		HA:             &HAConfig{Replicas: 2, ClusterID: "isolated-cluster", ConfigVersion: "v1", SourceVersion: RuntimeSourceVersion, SigningSecretRef: "ha-sign", EncryptionSecretRef: "ha-encrypt", SharedStorageID: "isolated-storage"},
		SecretProvider: &SecretProviderConfig{Type: "bee-env", Bindings: map[string]string{
			"oidc-static": "OPS_CORE_OIDC_CLIENT_SECRET", "ha-sign": "OPS_CORE_SIGNING_KEY_V1", "ha-encrypt": "OPS_CORE_ENCRYPTION_KEY_V1", "domain-v1": "OPS_CORE_DOMAIN_HMAC_KEY_V1", "cursor-v1": "OPS_CORE_AUDIT_CURSOR_KEY_V1",
		}},
	}
	fingerprint, err := DatabaseFingerprint(c)
	if err != nil {
		t.Fatal(err)
	}
	c.HA.ExpectedDatabaseFingerprint = fingerprint
	values := map[string]string{"oidc-static": " synthetic fixture with preserved spaces "}
	for ref, name := range c.SecretProvider.Bindings {
		if ref != "oidc-static" {
			values[ref] = beeProviderKey(t)
		}
		t.Setenv(name, values[ref])
	}
	return c, values
}

func TestBEESecretProviderSnapshotAndRedaction(t *testing.T) {
	c, values := beeProviderFixture(t)
	vault, err := NewSecretStore(c)
	if err != nil || vault == nil {
		t.Fatal("constructor", err)
	}
	if vault.Synthetic() {
		t.Fatal("production provider reported synthetic")
	}
	for ref, want := range values {
		got, err := vault.Get(ref)
		if err != nil || got != want {
			t.Fatal("bound secret not preserved exactly")
		}
		if err := vault.Put(ref, "replacement"); err == nil {
			t.Fatal("static credential write accepted")
		}
		if err := vault.Delete(ref); err == nil {
			t.Fatal("static credential delete accepted")
		}
	}
	t.Setenv("OPS_CORE_OIDC_CLIENT_SECRET", "new synthetic value")
	got, err := vault.Get("oidc-static")
	if err != nil || got != values["oidc-static"] {
		t.Fatal("runtime environment change altered initialized snapshot")
	}
	newVault, err := NewSecretStore(c)
	if err != nil {
		t.Fatal(err)
	}
	got, err = newVault.Get("oidc-static")
	if err != nil || got != "new synthetic value" {
		t.Fatal("new process snapshot did not read new value")
	}
	for _, ref := range []string{"", "unmapped", "OPS_CORE_OIDC_CLIENT_SECRET", "oauth-" + newID(), "session-" + newID()} {
		got, err := vault.Get(ref)
		if err == nil || got != "" || err.Error() != "SECRET_UNAVAILABLE" {
			t.Fatal("unbound read did not fail closed")
		}
	}
	encoded, err := json.Marshal(vault)
	if err != nil {
		t.Fatal(err)
	}
	configJSON, err := json.Marshal(c)
	if err != nil {
		t.Fatal(err)
	}
	for _, output := range []string{fmt.Sprintf("%v %+v %#v %s %q %x", vault, vault, vault, vault, vault, vault), string(encoded), string(configJSON)} {
		for _, secret := range values {
			if strings.Contains(output, secret) {
				t.Fatal("credential disclosure in formatted provider/configuration")
			}
		}
	}
	var wg sync.WaitGroup
	for i := 0; i < 16; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := 0; j < 20; j++ {
				if got, err := vault.Get("ha-sign"); err != nil || got != values["ha-sign"] {
					t.Error("immutable concurrent read failed")
				}
			}
		}()
	}
	wg.Wait()
}

func TestBEESecretProviderExplicitSelectionAndPureValidation(t *testing.T) {
	c, _ := beeProviderFixture(t)
	for _, name := range c.SecretProvider.Bindings {
		t.Setenv(name, "")
	}
	if err := c.Validate(); err != nil {
		t.Fatal("pure config validation accessed secrets", err)
	}
	path := filepath.Join(t.TempDir(), "config.json")
	data, err := json.Marshal(c)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := LoadConfig(path); err != nil {
		t.Fatal("loading nonsecret config accessed environment values", err)
	}
	if _, err := NewSecretStore(c); err == nil || err.Error() != "SECRET_UNAVAILABLE" {
		t.Fatal("missing BEE values did not fail at explicit initialization")
	}
	c.SecretProvider = nil
	vault, err := NewSecretStore(c)
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := vault.(OSVault); !ok {
		t.Fatal("environment implicitly selected a different provider")
	}
	data, err = json.Marshal(c)
	if err != nil || strings.Contains(string(data), "secret_provider") {
		t.Fatal("legacy configuration serialization changed")
	}
}

func TestBEESecretProviderRejectsInvalidMappings(t *testing.T) {
	cases := map[string]func(*Config){
		"unknown-provider":             func(c *Config) { c.SecretProvider.Type = "env" },
		"empty-provider":               func(c *Config) { c.SecretProvider.Type = "" },
		"no-dynamic-store":             func(c *Config) { c.HA = nil },
		"local-mode":                   func(c *Config) { c.Mode = "local" },
		"missing-binding":              func(c *Config) { delete(c.SecretProvider.Bindings, "ha-sign") },
		"extra-binding":                func(c *Config) { c.SecretProvider.Bindings["unused"] = "OPS_CORE_SIGNING_KEY_V2" },
		"arbitrary-env":                func(c *Config) { c.SecretProvider.Bindings["oidc-static"] = "PATH" },
		"wrong-role":                   func(c *Config) { c.SecretProvider.Bindings["ha-sign"] = "OPS_CORE_ENCRYPTION_KEY_V2" },
		"invalid-version-zero":         func(c *Config) { c.SecretProvider.Bindings["ha-sign"] = "OPS_CORE_SIGNING_KEY_V0" },
		"invalid-version-leading-zero": func(c *Config) { c.SecretProvider.Bindings["ha-sign"] = "OPS_CORE_SIGNING_KEY_V01" },
		"invalid-version-long":         func(c *Config) { c.SecretProvider.Bindings["ha-sign"] = "OPS_CORE_SIGNING_KEY_V10000" },
		"env-with-newline":             func(c *Config) { c.SecretProvider.Bindings["ha-sign"] += "\n" },
		"same-reference":               func(c *Config) { c.HA.EncryptionSecretRef = c.HA.SigningSecretRef },
		"transient-reference": func(c *Config) {
			c.HA.SigningSecretRef = "oauth-" + newID()
			c.SecretProvider.Bindings[c.HA.SigningSecretRef] = c.SecretProvider.Bindings["ha-sign"]
			delete(c.SecretProvider.Bindings, "ha-sign")
		},
		"path-reference":             func(c *Config) { c.HA.SigningSecretRef = "../ha-sign" },
		"missing-oidc-reference":     func(c *Config) { c.ClientSecretRef = "" },
		"missing-db-reference":       func(c *Config) { c.Mode, c.DatabaseDriver = "production", "postgres" },
		"disabled-domain-extra":      func(c *Config) { c.UACDomainAccountMapping = false },
		"missing-domain-version":     func(c *Config) { c.UACDomainAccountActiveKey = "v2" },
		"duplicate-domain-reference": func(c *Config) { c.UACDomainAccountKeyRefs["v2"] = "domain-v1" },
		"duplicate-domain-env": func(c *Config) {
			c.UACDomainAccountKeyRefs["v2"] = "domain-v2"
			c.SecretProvider.Bindings["domain-v2"] = "OPS_CORE_DOMAIN_HMAC_KEY_V1"
		},
		"domain-vs-cursor-reference": func(c *Config) { c.AuditDashboard.CursorKeyRefs["v1"] = "domain-v1" },
		"missing-cursor-version":     func(c *Config) { c.AuditDashboard.ActiveCursorKey = "v2" },
		"invalid-cursor-version": func(c *Config) {
			c.AuditDashboard.CursorKeyRefs["v.2"] = "cursor-v2"
			c.SecretProvider.Bindings["cursor-v2"] = "OPS_CORE_AUDIT_CURSOR_KEY_V2"
		},
	}
	for name, change := range cases {
		t.Run(name, func(t *testing.T) {
			c, _ := beeProviderFixture(t)
			change(&c)
			if err := c.validateSecretProvider(); err == nil || err.Error() != "SECRET_PROVIDER_CONFIGURATION_INVALID" {
				t.Fatal("unsafe mapping accepted or input included in error")
			}
			if vault, err := NewSecretStore(c); err == nil || vault != nil {
				t.Fatal("invalid mapping produced usable credential store")
			}
		})
	}
}

func TestBEESecretProviderMissingAndMalformedMaterial(t *testing.T) {
	for _, ref := range []string{"oidc-static", "ha-sign", "ha-encrypt", "domain-v1", "cursor-v1"} {
		t.Run("missing-"+ref, func(t *testing.T) {
			c, _ := beeProviderFixture(t)
			if err := os.Unsetenv(c.SecretProvider.Bindings[ref]); err != nil {
				t.Fatal(err)
			}
			if vault, err := NewSecretStore(c); err == nil || vault != nil || err.Error() != "SECRET_UNAVAILABLE" {
				t.Fatal("missing required value did not fail closed")
			}
		})
	}
	for name, value := range map[string]string{
		"empty": "", "blank": " \t", "unicode-blank": "\u2003", "newline": "synthetic\nvalue",
	} {
		t.Run(name, func(t *testing.T) {
			c, _ := beeProviderFixture(t)
			t.Setenv("OPS_CORE_OIDC_CLIENT_SECRET", value)
			if vault, err := NewSecretStore(c); err == nil || vault != nil || err.Error() != "SECRET_UNAVAILABLE" {
				t.Fatal("malformed value accepted or value appeared in error")
			}
		})
	}
	for name, value := range map[string]string{
		"not-base64": "synthetic-invalid-key", "short-key": base64.StdEncoding.EncodeToString(make([]byte, 31)), "long-key": base64.StdEncoding.EncodeToString(make([]byte, 33)),
		"noncanonical": strings.Repeat("A", 42) + "B=", "newline-key": base64.StdEncoding.EncodeToString(make([]byte, 32)) + "\n",
	} {
		t.Run(name, func(t *testing.T) {
			c, _ := beeProviderFixture(t)
			t.Setenv("OPS_CORE_ENCRYPTION_KEY_V1", value)
			if vault, err := NewSecretStore(c); err == nil || vault != nil || err.Error() != "SECRET_UNAVAILABLE" {
				t.Fatal("malformed cryptographic key accepted")
			}
		})
	}
	for _, reused := range []string{"ha-encrypt", "domain-v1", "cursor-v1"} {
		t.Run("reuse-"+reused, func(t *testing.T) {
			c, values := beeProviderFixture(t)
			t.Setenv(c.SecretProvider.Bindings[reused], values["ha-sign"])
			if vault, err := NewSecretStore(c); err == nil || vault != nil {
				t.Fatal("key material reused across roles")
			}
		})
	}
}

func TestBEESecretProviderRawValueValidation(t *testing.T) {
	// These raw byte sequences cannot all be round-tripped through Windows'
	// UTF-16 environment API. Exercise the same validation used by the factory
	// without allowing the OS to substitute characters or reject Setenv first.
	for name, value := range map[string]string{
		"invalid-utf8":    string([]byte{0xff}),
		"truncated-utf8":  string([]byte{0xe4, 0xb8}),
		"embedded-nul":    "synthetic\x00value",
		"too-large":       strings.Repeat("x", maxBEESecretBytes+1),
		"utf8-byte-limit": strings.Repeat("中", maxBEESecretBytes/3+1),
	} {
		t.Run(name, func(t *testing.T) {
			if validBEESecretValue(value) {
				t.Fatal("invalid raw secret value accepted")
			}
		})
	}
	for name, value := range map[string]string{
		"maximum-size":  strings.Repeat("x", maxBEESecretBytes),
		"valid-unicode": " 合成测试值 ",
	} {
		t.Run(name, func(t *testing.T) {
			if !validBEESecretValue(value) {
				t.Fatal("valid raw secret value rejected")
			}
		})
	}
}

func TestBEESecretProviderDatabaseAndHistoricalKeyBindings(t *testing.T) {
	c, _ := beeProviderFixture(t)
	c.Mode, c.DatabaseDriver = "production", "postgres"
	c.DatabaseSecretRef = "ops-core:database-sit"
	c.SecretProvider.Bindings[c.DatabaseSecretRef] = "OPS_CORE_DB_PASSWORD"
	t.Setenv("OPS_CORE_DB_PASSWORD", "synthetic password with literal space ")
	c.UACDomainAccountKeyRefs["v2"] = "domain-v2"
	c.UACDomainAccountActiveKey = "v2"
	c.SecretProvider.Bindings["domain-v2"] = "OPS_CORE_DOMAIN_HMAC_KEY_V2"
	t.Setenv("OPS_CORE_DOMAIN_HMAC_KEY_V2", beeProviderKey(t))
	c.AuditDashboard.CursorKeyRefs["v2"] = "cursor-v2"
	c.AuditDashboard.ActiveCursorKey = "v2"
	c.SecretProvider.Bindings["cursor-v2"] = "OPS_CORE_AUDIT_CURSOR_KEY_V2"
	t.Setenv("OPS_CORE_AUDIT_CURSOR_KEY_V2", beeProviderKey(t))
	vault, err := NewSecretStore(c)
	if err != nil {
		t.Fatal(err)
	}
	for _, ref := range []string{c.DatabaseSecretRef, "domain-v1", "domain-v2", "cursor-v1", "cursor-v2"} {
		if value, err := vault.Get(ref); err != nil || value == "" {
			t.Fatal("required or historical reference unavailable")
		}
	}
	if got, err := vault.Get(c.DatabaseSecretRef); err != nil || got != "synthetic password with literal space " {
		t.Fatal("database password was transformed")
	}
	t.Setenv("OPS_CORE_DOMAIN_HMAC_KEY_V1", "")
	if _, err := NewSecretStore(c); err == nil {
		t.Fatal("missing historical key silently ignored")
	}
}
