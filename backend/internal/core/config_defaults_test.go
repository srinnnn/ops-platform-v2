package core

import (
	"os"
	"path/filepath"
	"testing"
)

func TestConfigValidationPreservesInputAndLoaderAppliesDefaults(t *testing.T) {
	cfg := Config{Mode: "test", DatabaseDriver: "sqlite", DatabaseDSN: ":memory:"}
	if err := cfg.Validate(); err != nil {
		t.Fatal(err)
	}
	if cfg.SessionTTL != 0 || cfg.MaxFileBytes != 0 || cfg.LeaseSeconds != 0 || cfg.HeartbeatSeconds != 0 {
		t.Fatal("validation modified the original config")
	}
	file := filepath.Join(t.TempDir(), "config.json")
	if err := os.WriteFile(file, []byte(`{"mode":"test","database_driver":"sqlite","database_dsn":":memory:","lease_seconds":120}`), 0600); err != nil {
		t.Fatal(err)
	}
	loaded, err := LoadConfig(file)
	if err != nil {
		t.Fatal(err)
	}
	if loaded.SessionTTL != 3600 || loaded.MaxFileBytes != 10<<20 || loaded.LeaseSeconds != 120 || loaded.HeartbeatSeconds != 90 {
		t.Fatal("loader lost an explicit value or a default")
	}
}

func TestHAContractUsesSameDigestForExplicitAndImplicitDefaults(t *testing.T) {
	_, configured, vault := haFixture(t)
	explicit, err := ExpectedHAContract(configured, vault)
	if err != nil {
		t.Fatal(err)
	}
	implicit := configured
	implicit.SessionTTL, implicit.MaxFileBytes, implicit.LeaseSeconds, implicit.HeartbeatSeconds = 0, 0, 0, 0
	defaulted, err := ExpectedHAContract(implicit, vault)
	if err != nil {
		t.Fatal(err)
	}
	if explicit != defaulted {
		t.Fatal("equivalent runtime configuration produced a different HA contract")
	}
}
