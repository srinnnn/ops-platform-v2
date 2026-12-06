package core

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"gorm.io/gorm"
)

func TestBioreMaintenanceSelectsOnlyActiveSITWorkspace(t *testing.T) {
	base := bundledSITWorkspaceConfig(t)
	if base.SharedWorkload != nil {
		t.Fatal("expected bundled configuration before workspace derivation")
	}
	for _, mode := range []string{"pilot-active", "portable-active", FiveScopeActive} {
		next, err := BioreRuleMaintenanceProfile(base, mode, sitWorkspaceDBFingerprint)
		if err != nil || !next.BioreReportRuleScopeEnabled() {
			t.Fatal("failed to derive registered scope", err)
		}
	}
	for _, mode := range []string{"", "active", "pilot-bridge", "portable-bridge", FiveScopeBridge, FiveScopeRestore, "production"} {
		if _, err := BioreRuleMaintenanceProfile(base, mode, sitWorkspaceDBFingerprint); err == nil {
			t.Fatal("accepted inactive scope", mode)
		}
	}
	if _, err := BioreRuleMaintenanceProfile(base, "portable-active", "wrong-db"); err == nil {
		t.Fatal("accepted wrong database fingerprint")
	}
	bad := base
	ha := *base.HA
	ha.DeploymentEnvironment = "production"
	bad.HA = &ha
	if _, err := BioreRuleMaintenanceProfile(bad, "portable-active", sitWorkspaceDBFingerprint); err == nil {
		t.Fatal("accepted production configuration")
	}
}

func testBioreRuleMaintenance(t *testing.T, db *gorm.DB, c Config, vault *MemoryVault) func(*BioreRuleChange) (string, error) {
	t.Helper()
	exe := os.Getenv("BIORE_RULES_TEST_CORE_EXE")
	if exe == "" {
		return func(change *BioreRuleChange) (string, error) {
			return (BioreRuleMaintenanceTarget{Config: c}).ManageBioreReportRules(db, vault, change)
		}
	}
	fp, err := DatabaseFingerprint(c)
	if err != nil {
		t.Fatal(err)
	}
	c.HA = &HAConfig{DeploymentEnvironment: "sit", Replicas: 1, ClusterID: "synthetic", ConfigVersion: "synthetic", SourceVersion: "unversioned", ExpectedDatabaseFingerprint: fp, SigningSecretRef: "synthetic-sign", EncryptionSecretRef: "synthetic-encrypt", SharedStorageID: "synthetic-storage"}
	c.SecretProvider = &SecretProviderConfig{Type: "bee-env", Bindings: map[string]string{
		c.DatabaseSecretRef: "OPS_CORE_DB_PASSWORD", "daily-verify": "OPS_CORE_TASK_WORKSPACE_SYNTHETIC_SECRET_SHA256", "archive-verify": "OPS_CORE_BUSINESS_WORKLOAD_SECRET_SHA256",
		"synthetic-sign": "OPS_CORE_SIGNING_KEY_V1", "synthetic-encrypt": "OPS_CORE_ENCRYPTION_KEY_V1", "archive-sign": "OPS_CORE_SHARED_TASK_KEY_V1",
	}}
	foreign := c
	foreign.Mode = "production"
	if _, err := BioreRuleMaintenanceProfile(foreign, "portable-active", fp); err == nil {
		t.Fatal("accepted production profile with fixture target")
	}
	path := filepath.Join(t.TempDir(), "synthetic-config.json")
	raw, err := json.Marshal(c)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, raw, 0600); err != nil {
		t.Fatal(err)
	}
	values := mapsForBioreCLIFixture(c, vault)
	t.Log("Using the built Core CLI for explicit migration and rule publication")
	return func(change *BioreRuleChange) (string, error) {
		args := []string{"-config", path, "-expected-database-fingerprint", fp}
		if change == nil {
			args = append(args, "-command", "migrate-biore-report-rules")
		} else {
			args = append(args, "-command", "publish-biore-report-rules", "-rules-directory", change.Directory, "-rules-version", change.Version, "-expected-active-version", change.ExpectedActive, "-reason", change.Reason)
		}
		cmd := exec.Command(exe, args...)
		for _, key := range []string{"SystemRoot", "PATH", "TEMP", "TMP"} {
			if value, exists := os.LookupEnv(key); exists {
				cmd.Env = append(cmd.Env, key+"="+value)
			}
		}
		for key, value := range values {
			cmd.Env = append(cmd.Env, key+"="+value)
		}
		raw, err := cmd.CombinedOutput()
		if err != nil {
			return "", fmt.Errorf("fixture Core CLI failed: %v (%s)", err, raw)
		}
		var receipt map[string]string
		if err := json.Unmarshal(raw, &receipt); err != nil {
			return "", err
		}
		if change == nil && receipt["schema"] != bioreRulesSchema {
			return "", fmt.Errorf("invalid migration receipt")
		}
		if change != nil && (receipt["version"] != change.Version || !validSHA256(receipt["sha256"])) {
			return "", fmt.Errorf("invalid publication receipt")
		}
		return receipt["sha256"], nil
	}
}

func mapsForBioreCLIFixture(c Config, vault *MemoryVault) map[string]string {
	values := map[string]string{}
	for i, ref := range []string{"synthetic-sign", "synthetic-encrypt", "archive-sign"} {
		values[c.SecretProvider.Bindings[ref]] = base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{byte(i + 21)}, 32))
	}
	for _, ref := range []string{c.DatabaseSecretRef, "daily-verify", "archive-verify"} {
		values[c.SecretProvider.Bindings[ref]] = vault.Values[ref]
	}
	return values
}
