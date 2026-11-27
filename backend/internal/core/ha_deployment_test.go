package core

import (
	"encoding/base64"
	"encoding/json"
	"strings"
	"testing"

	"github.com/srinnnn/ops-core/internal/logging"
)

func TestHADeploymentTopologyAndLegacyContract(t *testing.T) {
	base, original, vault := haFixture(t)
	for _, tc := range []struct {
		name, environment, loggingEnv string
		replicas                      int
		valid                         bool
	}{
		{"legacy", "", "", 2, true},
		{"legacy-one-refused", "", "", 1, false},
		{"production", "production", "", 2, true},
		{"production-one-refused", "production", "", 1, false},
		{"sit", "sit", "", 1, true},
		{"sit-logs", "sit", "sit", 1, true},
		{"sit-two-refused", "sit", "", 2, false},
		{"sit-production-logs-refused", "sit", "prod", 1, false},
		{"unknown-refused", "unknown", "", 1, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := original
			h := *original.HA
			c.HA = &h
			h.DeploymentEnvironment, h.Replicas = tc.environment, tc.replicas
			if tc.loggingEnv != "" {
				c.Logging = &logging.Config{Env: tc.loggingEnv}
			}
			if err := c.validateHATopology(); (err == nil) != tc.valid {
				t.Fatal("unexpected topology admission", err)
			}
		})
	}
	// Existing configurations retain the same serialized shape used by ConfigDigest.
	b, err := json.Marshal(original)
	if err != nil || strings.Contains(string(b), "secret_provider") || strings.Contains(string(b), "deployment_environment") {
		t.Fatal("legacy serialized configuration changed")
	}
	original.HA.DeploymentEnvironment, original.HA.Replicas = "sit", 1
	if _, err := NewApp(original, base.DB, vault, base.Identity); err == nil {
		t.Fatal("SIT silently enrolled a database")
	}
	if err := InitializeHAContract(original, base.DB, vault); err != nil {
		t.Fatal(err)
	}
	if _, err := NewApp(original, base.DB, vault, base.Identity); err != nil {
		t.Fatal("enrolled single SIT instance refused", err)
	}
	for _, ref := range []string{"ha-sign", "ha-encrypt"} {
		before := vault.Values[ref]
		vault.Values[ref] = base64.StdEncoding.EncodeToString([]byte(strings.Repeat("Z", 32)))
		if err := RenewHAContract(original, base.DB, vault); err == nil {
			t.Fatal("SIT allowed unsafe root-key rotation")
		}
		vault.Values[ref] = before
	}
}

func TestHASITKeepsProductionSecurityGuards(t *testing.T) {
	base, c, vault := haFixture(t)
	c.Mode = "production"
	c.HA.DeploymentEnvironment, c.HA.Replicas = "sit", 1
	if err := c.Validate(); err == nil || err.Error() != "UNSUPPORTED_DATABASE_DRIVER" {
		t.Fatal("SIT enabled production SQLite", err)
	}
	c.DatabaseDriver = "postgres"
	c.DatabaseDSN = "postgres://synthetic@localhost/ops_core_test_guard?sslmode=require"
	fingerprint, err := DatabaseFingerprint(c)
	if err != nil {
		t.Fatal(err)
	}
	c.HA.ExpectedDatabaseFingerprint = fingerprint
	c.EnableLocal = true
	if err := c.Validate(); err == nil || err.Error() != "LOCAL_ADAPTERS_FORBIDDEN" {
		t.Fatal("SIT enabled production local adapters", err)
	}
	c.EnableLocal = false
	if _, err := NewApp(c, base.DB, vault, base.Identity); err == nil || err.Error() != "SYNTHETIC_PROVIDER_FORBIDDEN" {
		t.Fatal("SIT enabled synthetic production authentication", err)
	}
}
