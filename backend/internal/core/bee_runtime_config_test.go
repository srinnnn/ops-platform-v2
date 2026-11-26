package core

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/srinnnn/ops-core/internal/logging"
)

func syntheticBEERuntimeConfig(t *testing.T) Config {
	t.Helper()
	c := Config{
		Mode:                      "production",
		DatabaseDriver:            "postgres",
		DatabaseDSN:               "postgres://fixture_user@127.0.0.1:1/ops_core_test_fixture?sslmode=disable",
		DatabaseSecretRef:         "fixture-db",
		BEEPublicOriginEnv:        beePublicOriginVariable,
		Issuer:                    "https://issuer.example.invalid",
		ClientID:                  "fixture-client",
		ClientSecretRef:           "fixture-oidc",
		UACDomainAccountMapping:   true,
		UACDomainAccountActiveKey: "v1",
		UACDomainAccountKeyRefs:   map[string]string{"v1": "fixture-domain"},
		AuditDashboard: &AuditDashboardConfig{
			ActiveCursorKey: "v1",
			CursorKeyRefs:   map[string]string{"v1": "fixture-cursor"},
		},
		StorageRoot:   "/fixtures/core/files",
		SharedNASRoot: "/fixtures/core/files",
		Logging: &logging.Config{
			Root:        "/service/logs/app",
			ArchiveDir:  "/service/logs/archive/sit/core-fixture/core",
			Env:         "sit",
			ProjectName: "core-fixture",
			AppName:     "core",
			Timezone:    "UTC",
			MaxBytes:    65536,
		},
		HA: &HAConfig{
			DeploymentEnvironment: "sit",
			Replicas:              1,
			ClusterID:             "isolated-cluster",
			ConfigVersion:         "v1",
			SourceVersion:         RuntimeSourceVersion,
			SigningSecretRef:      "fixture-sign",
			EncryptionSecretRef:   "fixture-encrypt",
			SharedStorageID:       "isolated-storage",
		},
		SecretProvider: &SecretProviderConfig{
			Type: "bee-env",
			Bindings: map[string]string{
				"fixture-db":      "OPS_CORE_DB_PASSWORD",
				"fixture-oidc":    "OPS_CORE_OIDC_CLIENT_SECRET",
				"fixture-sign":    "OPS_CORE_SIGNING_KEY_V1",
				"fixture-encrypt": "OPS_CORE_ENCRYPTION_KEY_V1",
				"fixture-domain":  "OPS_CORE_DOMAIN_HMAC_KEY_V1",
				"fixture-cursor":  "OPS_CORE_AUDIT_CURSOR_KEY_V1",
			},
		},
	}
	fingerprint, err := DatabaseFingerprint(c)
	if err != nil {
		t.Fatal(err)
	}
	c.HA.ExpectedDatabaseFingerprint = fingerprint
	return c
}

func loadBEERuntimeTestConfig(t *testing.T, c Config) (Config, error) {
	t.Helper()
	b, err := json.Marshal(c)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "config.json")
	if err := os.WriteFile(path, b, 0600); err != nil {
		t.Fatal(err)
	}
	return LoadConfig(path)
}

func TestBEEBundledConfigResolvesOriginWithoutSecrets(t *testing.T) {
	c := syntheticBEERuntimeConfig(t)
	for _, name := range c.SecretProvider.Bindings {
		t.Setenv(name, "")
	}
	for _, origin := range []string{"https://portal.example.invalid", "https://portal.example.invalid:8443"} {
		t.Setenv(beePublicOriginVariable, origin)
		got, err := loadBEERuntimeTestConfig(t, c)
		if err != nil {
			t.Fatal(err)
		}
		if got.PublicOrigin != origin || got.RedirectURI != origin+"/api/core/v1/auth/callback" || got.PostLogoutURI != origin+"/" {
			t.Fatal("effective URLs differ")
		}
		fingerprint, err := DatabaseFingerprint(got)
		if err != nil || fingerprint != got.HA.ExpectedDatabaseFingerprint {
			t.Fatal("bundled database fingerprint differs", err)
		}
		if got.EnableLocal || got.Mode != "production" || got.HA.Replicas != 1 || got.Logging.Env != "sit" {
			t.Fatal("runtime safety settings changed")
		}
		if _, err := NewSecretStore(got); err == nil {
			t.Fatal("missing secrets must still prevent startup")
		}
	}
}

func TestBEEBundledConfigRejectsMissingInvalidOrConflictingOrigin(t *testing.T) {
	for _, origin := range []string{"https://portal.example.invalid:", "https://portal.example.invalid:0", "https://portal.example.invalid:65536", "", "http://portal.example.invalid", "https://portal.example.invalid/", "https://portal.example.invalid/path", "https://u:p@portal.example.invalid", "https://portal.example.invalid?q=1", "https://portal.example.invalid?", "https://portal.example.invalid#", "https://portal.example.invalid#x", "https://", " https://portal.example.invalid", "https://portal.example.invalid\n"} {
		t.Run(origin, func(t *testing.T) {
			t.Setenv(beePublicOriginVariable, origin)
			_, err := loadBEERuntimeTestConfig(t, syntheticBEERuntimeConfig(t))
			want := "BEE_PUBLIC_ORIGIN_INVALID"
			if origin == "" {
				want = "BEE_PUBLIC_ORIGIN_REQUIRED"
			}
			if err == nil || err.Error() != want {
				t.Fatal("unexpected error", err)
			}
		})
	}
	mutations := map[string]func(*Config){
		"other env":           func(c *Config) { c.BEEPublicOriginEnv = "OPS_CORE_DB_PASSWORD" },
		"test mode":           func(c *Config) { c.Mode = "test" },
		"local mode":          func(c *Config) { c.Mode = "local" },
		"local adapters":      func(c *Config) { c.EnableLocal = true },
		"no HA":               func(c *Config) { c.HA = nil },
		"production topology": func(c *Config) { c.HA.DeploymentEnvironment = "production" },
		"two replicas":        func(c *Config) { c.HA.Replicas = 2 },
		"OS provider":         func(c *Config) { c.SecretProvider = nil },
		"explicit origin":     func(c *Config) { c.PublicOrigin = "https://other.example.invalid" },
		"explicit callback":   func(c *Config) { c.RedirectURI = "https://other.example.invalid/callback" },
		"explicit logout":     func(c *Config) { c.PostLogoutURI = "https://other.example.invalid/" },
	}
	for name, mutate := range mutations {
		t.Run(name, func(t *testing.T) {
			t.Setenv(beePublicOriginVariable, "https://portal.example.invalid")
			c := syntheticBEERuntimeConfig(t)
			mutate(&c)
			_, err := loadBEERuntimeTestConfig(t, c)
			if err == nil || err.Error() != "BEE_PUBLIC_ORIGIN_CONFIGURATION_INVALID" {
				t.Fatal("unexpected error", err)
			}
		})
	}
}

func TestBEEBundledOriginEntersExistingHAContract(t *testing.T) {
	// Synthetic in-memory static keys only; ExpectedHAContract never opens a DB.
	previous := RuntimeSourceVersion
	RuntimeSourceVersion = strings.Repeat("a", 40)
	t.Cleanup(func() { RuntimeSourceVersion = previous })
	c := syntheticBEERuntimeConfig(t)
	v := &MemoryVault{}
	for _, ref := range []string{c.HA.SigningSecretRef, c.HA.EncryptionSecretRef, c.UACDomainAccountKeyRefs["v1"], c.AuditDashboard.CursorKeyRefs["v1"]} {
		if err := v.Put(ref, beeProviderKey(t)); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv(beePublicOriginVariable, "https://one.example.invalid")
	one, err := loadBEERuntimeTestConfig(t, c)
	if err != nil {
		t.Fatal(err)
	}
	first, err := ExpectedHAContract(one, v)
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv(beePublicOriginVariable, "https://two.example.invalid")
	two, err := loadBEERuntimeTestConfig(t, c)
	if err != nil {
		t.Fatal(err)
	}
	second, err := ExpectedHAContract(two, v)
	if err != nil {
		t.Fatal(err)
	}
	if first.ConfigDigest == second.ConfigDigest {
		t.Fatal("origin change bypassed HA identity")
	}
	if first.DatabaseFingerprint != second.DatabaseFingerprint {
		t.Fatal("origin altered database identity")
	}
	if one.PublicOrigin != "https://one.example.invalid" || one.Validate() != nil {
		t.Fatal("loaded configuration was not stable")
	}
	one.RedirectURI = two.RedirectURI
	if one.Validate() == nil {
		t.Fatal("conflicting derived callback accepted")
	}
}

func TestBEEOriginIsOptInAndDoesNotAlterLegacyConfig(t *testing.T) {
	c := syntheticBEERuntimeConfig(t)
	c.BEEPublicOriginEnv = ""
	c.PublicOrigin = "https://existing.example.invalid"
	c.RedirectURI = c.PublicOrigin + "/custom-callback"
	t.Setenv(beePublicOriginVariable, "ignored-invalid-value")
	got, err := loadBEERuntimeTestConfig(t, c)
	if err != nil || got.PublicOrigin != c.PublicOrigin || got.RedirectURI != c.RedirectURI {
		t.Fatal("legacy file configuration changed", err)
	}
	b, err := json.Marshal(got)
	if err != nil || strings.Contains(string(b), "bee_public_origin_env") {
		t.Fatal("new opt-in field changed legacy serialized HA input")
	}
}
