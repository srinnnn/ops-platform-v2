package core

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func bundledBEETestConfig(t *testing.T) Config {
	t.Helper()
	b, err := os.ReadFile("../../config/bee-sit.json")
	if os.IsNotExist(err) {
		t.Skip("controlled company deployment profile is not in the public checkout")
	}
	if err != nil {
		t.Fatal(err)
	}
	var c Config
	if err := json.Unmarshal(b, &c); err != nil {
		t.Fatal(err)
	}
	c.HA.SourceVersion = RuntimeSourceVersion
	return c
}

// Exercise generic runtime checks with the public examples when the
// deployment file is absent. Tests of an installed profile still require it.
func beeRuntimeTestConfig(t *testing.T) Config {
	t.Helper()
	if _, err := os.Stat("../../config/bee-sit.json"); !os.IsNotExist(err) {
		return bundledBEETestConfig(t)
	}
	t.Log("using local fixtures for configuration validation only")
	var c Config
	for _, name := range []string{"bee-sit.fragment.example.json", "logging.fragment.example.json"} {
		raw, err := os.ReadFile(filepath.Join("../../config", name))
		if err != nil {
			t.Fatal(err)
		}
		if err := json.Unmarshal(raw, &c); err != nil {
			t.Fatal(err)
		}
	}
	c.BEEPublicOriginEnv = beePublicOriginVariable
	c.DatabaseDriver, c.DatabaseDSN = "postgres", "postgres://fixture@127.0.0.1/fixture?sslmode=require"
	c.Issuer, c.ClientID = "https://issuer.example.invalid", "fixture"
	c.StorageRoot, c.SharedNASRoot = "/fixture/storage", "/fixture/storage"
	c.OperationReceipts, c.OperationReceiptUploads = true, true
	c.SharedWorkload = &SharedWorkloadConfig{ServiceID: "fixture", SigningKeyRef: "shared-test", VerifierRef: "verifier-test"}
	c.SecretProvider.Bindings["shared-test"] = "OPS_CORE_SHARED_TASK_KEY_V1"
	c.SecretProvider.Bindings["verifier-test"] = "OPS_CORE_BUSINESS_WORKLOAD_SECRET_SHA256"
	c.HA.ClusterID, c.HA.ConfigVersion, c.HA.SharedStorageID = "fixture", "fixture-v1", "fixture-storage"
	c.HA.SourceVersion = RuntimeSourceVersion
	fp, err := DatabaseFingerprint(c)
	if err != nil {
		t.Fatal(err)
	}
	c.HA.ExpectedDatabaseFingerprint = fp
	return c
}

// Generic origin derivation is independent of the optional SIT-only acceptance
// module, whose fixed-origin restriction is checked with the full profile below.
func bundledBEEOriginTestConfig(t *testing.T) Config {
	c := beeRuntimeTestConfig(t)
	return isolatedBEEOriginTestConfig(c)
}

func isolatedBEEOriginTestConfig(c Config) Config {
	c.PlatformValidation = nil
	c.EmployeeDeviceBindings = false
	c.ReviewAcceptanceTasks = nil
	return c
}

func TestBEEBundledProfilePreservesSITValidationBoundary(t *testing.T) {
	c := bundledBEETestConfig(t)
	t.Setenv(beePublicOriginVariable, "https://rscsiyu-sit.baozun.com")
	got, err := loadBundledBEETestConfig(t, c)
	if err != nil {
		t.Fatal(err)
	}
	if (got.PlatformValidation == nil) != (c.PlatformValidation == nil) {
		t.Fatal("loading the bundled profile changed its acceptance scope")
	}
	if got.EmployeeDeviceBindings != c.EmployeeDeviceBindings {
		t.Fatal("loading the full profile changed its device-binding boundary")
	}
	if digest(got.ReviewAcceptanceTasks) != digest(c.ReviewAcceptanceTasks) {
		t.Fatal("loading the full profile changed its exact device acceptance tasks")
	}
	if c.SharedNASRoot != "" {
		c.HA.Replicas = 2
		if _, err := loadBundledBEETestConfig(t, c); err != nil {
			t.Fatal("shared-NAS SIT profile rejected its two-replica topology", err)
		}
	}
	if c.PlatformValidation != nil || c.EmployeeDeviceBindings {
		t.Setenv(beePublicOriginVariable, "https://other.example.invalid")
		if _, err := loadBundledBEETestConfig(t, c); err == nil {
			t.Fatal("SIT-only validation accepted another origin")
		}
	}
}

func TestBEEBundledEmployeeDeviceProfilesKeepFullSITAndGenericOriginsSeparate(t *testing.T) {
	for _, enabled := range []bool{false, true} {
		name := "disabled"
		if enabled {
			name = "enabled"
		}
		t.Run(name, func(t *testing.T) {
			full := beeRuntimeTestConfig(t)
			full.EmployeeDeviceBindings = enabled
			t.Setenv(beePublicOriginVariable, employeeDeviceOrigin)
			got, err := loadBundledBEETestConfig(t, full)
			if err != nil {
				t.Fatal(err)
			}
			if got.EmployeeDeviceBindings != enabled || !got.OperationReceipts || !got.OperationReceiptUploads ||
				digest(got.SharedWorkload) != digest(full.SharedWorkload) || got.PortableReviewSessions != full.PortableReviewSessions ||
				digest(got.PortableReviewClosureScopes) != digest(full.PortableReviewClosureScopes) ||
				digest(got.ReleasedReviewScopes) != digest(full.ReleasedReviewScopes) ||
				digest(got.ReviewAcceptanceTasks) != digest(full.ReviewAcceptanceTasks) ||
				got.TaskDashboard != nil ||
				digest(got.PlatformValidation) != digest(full.PlatformValidation) || digest(got.TaskNotifications) != digest(full.TaskNotifications) ||
				digest(got.SecretProvider) != digest(full.SecretProvider) {
				t.Fatal("full SIT profile changed its supplied gates or reference-only integration inputs")
			}
			if full.SharedNASRoot != "" {
				shared := full
				h := *full.HA
				shared.HA = &h
				shared.HA.Replicas = 2
				loaded, err := loadBundledBEETestConfig(t, shared)
				if err != nil || loaded.EmployeeDeviceBindings != enabled {
					t.Fatal("shared-NAS full profile rejected", err)
				}
			}
			t.Setenv(beePublicOriginVariable, "https://other.example.invalid")
			if enabled {
				if _, err := loadBundledBEETestConfig(t, full); err == nil || err.Error() != "EMPLOYEE_DEVICE_CONFIGURATION_INVALID" {
					t.Fatal("enabled full device profile accepted another origin", err)
				}
			}
			generic := isolatedBEEOriginTestConfig(full)
			if full.EmployeeDeviceBindings != enabled || generic.EmployeeDeviceBindings || generic.PlatformValidation != nil || generic.ReviewAcceptanceTasks != nil {
				t.Fatal("generic test mutated the original full profile or retained a fixed-origin module")
			}
			if _, err := loadBundledBEETestConfig(t, generic); err != nil {
				t.Fatal("isolated generic origin rejected", err)
			}
		})
	}
}

func loadBundledBEETestConfig(t *testing.T, c Config) (Config, error) {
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
	c := bundledBEEOriginTestConfig(t)
	for _, name := range c.SecretProvider.Bindings {
		t.Setenv(name, "")
	}
	for _, origin := range []string{"https://portal.example.invalid", "https://portal.example.invalid:8443"} {
		t.Setenv(beePublicOriginVariable, origin)
		got, err := loadBundledBEETestConfig(t, c)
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
			_, err := loadBundledBEETestConfig(t, bundledBEEOriginTestConfig(t))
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
		"other env":                func(c *Config) { c.BEEPublicOriginEnv = "OPS_CORE_DB_PASSWORD" },
		"test mode":                func(c *Config) { c.Mode = "test" },
		"local mode":               func(c *Config) { c.Mode = "local" },
		"local adapters":           func(c *Config) { c.EnableLocal = true },
		"no HA":                    func(c *Config) { c.HA = nil },
		"production topology":      func(c *Config) { c.HA.DeploymentEnvironment = "production" },
		"two replicas without NAS": func(c *Config) { c.HA.Replicas = 2; c.SharedNASRoot = "" },
		"OS provider":              func(c *Config) { c.SecretProvider = nil },
		"explicit origin":          func(c *Config) { c.PublicOrigin = "https://other.example.invalid" },
		"explicit callback":        func(c *Config) { c.RedirectURI = "https://other.example.invalid/callback" },
		"explicit logout":          func(c *Config) { c.PostLogoutURI = "https://other.example.invalid/" },
	}
	for name, mutate := range mutations {
		t.Run(name, func(t *testing.T) {
			t.Setenv(beePublicOriginVariable, "https://portal.example.invalid")
			c := bundledBEEOriginTestConfig(t)
			mutate(&c)
			_, err := loadBundledBEETestConfig(t, c)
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
	c := bundledBEEOriginTestConfig(t)
	v := &MemoryVault{}
	for _, ref := range []string{c.HA.SigningSecretRef, c.HA.EncryptionSecretRef, "bee-domain-v1", "bee-cursor-v1"} {
		if err := v.Put(ref, beeProviderKey(t)); err != nil {
			t.Fatal(err)
		}
	}
	if workload := c.SharedWorkload; workload != nil {
		if err := v.Put(workload.SigningKeyRef, beeProviderKey(t)); err != nil {
			t.Fatal(err)
		}
		refs := []string{workload.VerifierRef, workload.WorkspaceVerifierRef}
		for _, scope := range workload.WorkspaceScopes {
			refs = append(refs, scope.VerifierRef)
		}
		for _, ref := range refs {
			if ref != "" {
				if err := v.Put(ref, textHash("synthetic-workspace-"+ref)); err != nil {
					t.Fatal(err)
				}
			}
		}
	}
	t.Setenv(beePublicOriginVariable, "https://one.example.invalid")
	one, err := loadBundledBEETestConfig(t, c)
	if err != nil {
		t.Fatal(err)
	}
	first, err := ExpectedHAContract(one, v)
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv(beePublicOriginVariable, "https://two.example.invalid")
	two, err := loadBundledBEETestConfig(t, c)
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
	c := bundledBEEOriginTestConfig(t)
	c.BEEPublicOriginEnv = ""
	c.PublicOrigin = "https://existing.example.invalid"
	c.RedirectURI = c.PublicOrigin + "/custom-callback"
	t.Setenv(beePublicOriginVariable, "ignored-invalid-value")
	got, err := loadBundledBEETestConfig(t, c)
	if err != nil || got.PublicOrigin != c.PublicOrigin || got.RedirectURI != c.RedirectURI {
		t.Fatal("legacy file configuration changed", err)
	}
	b, err := json.Marshal(got)
	if err != nil || strings.Contains(string(b), "bee_public_origin_env") {
		t.Fatal("new opt-in field changed legacy serialized HA input")
	}
}
