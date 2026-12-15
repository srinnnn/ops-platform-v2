package core

import (
	"encoding/json"
	"reflect"
	"slices"
	"strings"
	"testing"

	"gorm.io/gorm"
)

func reviewEnrollmentFixture(t *testing.T) (Config, *beeEnvVault) {
	t.Helper()
	previousRuntime := RuntimeSourceVersion
	RuntimeSourceVersion = strings.Repeat("a", 40)
	t.Cleanup(func() { RuntimeSourceVersion = previousRuntime })
	c := Config{Mode: "test", DatabaseDriver: "postgres", DatabaseDSN: "postgres://synthetic@127.0.0.1:5432/synthetic?sslmode=require",
		DatabaseSecretRef: "synthetic-db", StorageRoot: t.TempDir(), PublicOrigin: "https://portal.synthetic.invalid",
		PortableReviewSessions: true,
		HA: &HAConfig{DeploymentEnvironment: "sit", Replicas: 2, ClusterID: "rsc-1zu-ops-core-sit", ConfigVersion: "synthetic-af-review",
			SourceVersion: RuntimeSourceVersion, SigningSecretRef: "bee-sign-v1", EncryptionSecretRef: "bee-encrypt-v1", SharedStorageID: "synthetic-storage"},
		SecretProvider: &SecretProviderConfig{Type: "bee-env", Bindings: map[string]string{
			"synthetic-db": "OPS_CORE_DB_PASSWORD", "bee-sign-v1": "OPS_CORE_SIGNING_KEY_V1", "bee-encrypt-v1": "OPS_CORE_ENCRYPTION_KEY_V1",
			"bee-biore-task-v1": "OPS_CORE_SHARED_TASK_KEY_V1", "bee-biore-verifier-v1": "OPS_CORE_BUSINESS_WORKLOAD_SECRET_SHA256",
			"bee-pilot-anf": "OPS_CORE_TASK_WORKSPACE_ANF_SECRET_SHA256", "bee-pilot-hco": "OPS_CORE_TASK_WORKSPACE_HCO_SECRET_SHA256"}},
		SharedWorkload: &SharedWorkloadConfig{ServiceID: "synthetic-service", SigningKeyRef: "bee-biore-task-v1", VerifierRef: "bee-biore-verifier-v1"}}
	c.SharedNASRoot = c.StorageRoot
	fingerprint, err := DatabaseFingerprint(c)
	if err != nil {
		t.Fatal(err)
	}
	c.HA.ExpectedDatabaseFingerprint = fingerprint
	c.SharedWorkload.WorkspaceScopes = slices.Clone(approvedReviewWorkspaces[:2])
	c.SharedWorkload.ReviewPilots = nil
	c.PortableReviewClosureScopes = nil
	for _, scope := range c.SharedWorkload.WorkspaceScopes {
		p := ReviewPilotScope{BrandID: scope.BrandID, ApplicationID: scope.ApplicationID}
		c.SharedWorkload.ReviewPilots = append(c.SharedWorkload.ReviewPilots, p)
		c.PortableReviewClosureScopes = append(c.PortableReviewClosureScopes, p)
	}
	if basePlatformDelivery {
		c.ReleasedReviewScopes = slices.Clone(c.SharedWorkload.ReviewPilots)
	}
	delete(c.SecretProvider.Bindings, "bee-pilot-bape")
	delete(c.SecretProvider.Bindings, "bee-pilot-biore-p1")
	v := sitWorkspaceTestVault()
	for ref, env := range c.SecretProvider.Bindings {
		if v.values[ref] == "" {
			v.values[ref] = textHash(ref)
		}
		t.Setenv(env, v.values[ref])
	}
	for ref, env := range approvedReviewVerifierBindings {
		v.values[ref] = textHash(ref)
		t.Setenv(env, v.values[ref])
	}
	if err := c.Validate(); err != nil {
		t.Fatal(err)
	}
	return c, v
}

func cloneReviewConfig(t *testing.T, c Config) Config {
	t.Helper()
	raw, err := json.Marshal(c)
	if err != nil {
		t.Fatal(err)
	}
	var out Config
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatal(err)
	}
	return out
}

func TestApprovedReviewEnrollmentExactSymmetricProfiles(t *testing.T) {
	c, _ := reviewEnrollmentFixture(t)
	before := cloneReviewConfig(t, c)
	next, err := ApprovedReviewEnrollmentPeer(c)
	if err != nil {
		t.Fatal(err)
	}
	back, err := ApprovedReviewEnrollmentPeer(next)
	if err != nil || !reflect.DeepEqual(c, back) || !reflect.DeepEqual(c, before) {
		t.Fatal("profile mutation or asymmetric rollback", err)
	}
	if !reflect.DeepEqual(next.ReleasedReviewScopes, c.ReleasedReviewScopes) {
		t.Fatal("AF-only release table was changed by three-brand enrollment")
	}
	for _, alter := range []func(*Config){
		func(c *Config) { c.SharedWorkload.ReviewPilots = c.SharedWorkload.ReviewPilots[:3] },
		func(c *Config) { c.PortableReviewClosureScopes = c.PortableReviewClosureScopes[:3] },
		func(c *Config) { c.SharedWorkload.WorkspaceScopes[0].BrandID = "changed-af" },
		func(c *Config) { c.SharedWorkload.WorkspaceScopes[0].VerifierRef = "changed-af-ref" },
		func(c *Config) { c.SharedWorkload.WorkspaceScopes[2].ModuleID = "P1" },
		func(c *Config) { c.SharedWorkload.WorkspaceScopes[3].ApplicationID = "p4-rituals-review" },
		func(c *Config) { c.SharedWorkload.ReviewPilots[2].ApplicationID = "p3-bape" },
		func(c *Config) { c.SharedWorkload.WorkspaceScopes[3] = c.SharedWorkload.WorkspaceScopes[2] },
		func(c *Config) {
			c.SecretProvider.Bindings["bee-rapido-workspace"] = "OPS_CORE_TASK_WORKSPACE_OTHER_SECRET_SHA256"
		},
		func(c *Config) { delete(c.SecretProvider.Bindings, "bee-columbia-workspace") },
		func(c *Config) { c.SharedWorkload.WorkspaceScopes = c.SharedWorkload.WorkspaceScopes[1:] },
		func(c *Config) { c.PortableReviewSessions = false },
	} {
		bad := cloneReviewConfig(t, next)
		alter(&bad)
		if _, err := ApprovedReviewEnrollmentPeer(bad); err == nil {
			t.Fatal("accepted altered/partial/foreign review scope")
		}
	}
}

func ritualsEnrollmentTarget(t *testing.T, five Config) Config {
	t.Helper()
	next := cloneReviewConfig(t, five)
	scope := TaskWorkspaceScope{ModuleID: "P4", BrandID: ritualsPriceAuditBrand, ApplicationID: ritualsPriceAuditApp, VerifierRef: "bee-rituals-workspace"}
	pilot := ReviewPilotScope{BrandID: scope.BrandID, ApplicationID: scope.ApplicationID}
	next.SharedWorkload.WorkspaceScopes = append(next.SharedWorkload.WorkspaceScopes, scope)
	next.SharedWorkload.ReviewPilots = append(next.SharedWorkload.ReviewPilots, pilot)
	next.PortableReviewClosureScopes = append(next.PortableReviewClosureScopes, pilot)
	next.SecretProvider.Bindings[scope.VerifierRef] = "OPS_CORE_TASK_WORKSPACE_RITUALS_SECRET_SHA256"
	return next
}

func TestApprovedReviewRitualsExactPredecessor(t *testing.T) {
	two, vault := reviewEnrollmentFixture(t)
	five, err := ApprovedReviewEnrollmentPeer(two)
	if err != nil {
		t.Fatal(err)
	}
	six := ritualsEnrollmentTarget(t, five)
	if !basePlatformDelivery {
		if _, err := ApprovedReviewEnrollmentPeer(six); err == nil {
			t.Fatal("non-base enrollment accepted")
		}
		return
	}
	vault.values[ritualsWorkspaceRef] = textHash("synthetic-rituals")
	t.Setenv(ritualsWorkspaceEnv, vault.values[ritualsWorkspaceRef])
	if err := six.Validate(); err != nil {
		t.Fatal(err)
	}
	prior, err := ApprovedReviewEnrollmentPeer(six)
	if err != nil || !reflect.DeepEqual(five, prior) {
		t.Fatal("exact five-scope predecessor required", err)
	}
	for _, change := range []func(*Config){
		func(c *Config) { c.SharedWorkload.WorkspaceScopes[5].BrandID = bapeToolkitBrand },
		func(c *Config) { c.SharedWorkload.WorkspaceScopes[5].ApplicationID = rapidoSITApplication },
		func(c *Config) { c.SharedWorkload.ReviewPilots[5].BrandID = bapeToolkitBrand },
		func(c *Config) { c.PortableReviewClosureScopes = c.PortableReviewClosureScopes[:5] },
		func(c *Config) { delete(c.SecretProvider.Bindings, ritualsWorkspaceRef) },
		func(c *Config) {
			c.SecretProvider.Bindings[ritualsWorkspaceRef] = "OPS_CORE_TASK_WORKSPACE_OTHER_SECRET_SHA256"
		},
		func(c *Config) { c.SharedWorkload.WorkspaceScopes[2].VerifierRef = "changed" },
		func(c *Config) {
			c.SharedWorkload.WorkspaceScopes = append(c.SharedWorkload.WorkspaceScopes, c.SharedWorkload.WorkspaceScopes[5])
		},
	} {
		bad := cloneReviewConfig(t, six)
		change(&bad)
		if _, err := ApprovedReviewEnrollmentPeer(bad); err == nil {
			t.Fatal("foreign or partial six-scope profile")
		}
	}
	next, err := ExpectedHAContract(six, vault)
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv(ritualsWorkspaceEnv, textHash("changed secret"))
	if _, err := approvedReviewEnrollmentContract(six, next, strings.Repeat("b", 40), vault, nil, nil); err == nil {
		t.Fatal("changed Rituals verifier snapshot accepted")
	}
}

func TestApprovedReviewEnrollmentExactContractsAndGuards(t *testing.T) {
	c, vault := reviewEnrollmentFixture(t)
	expanded, err := ApprovedReviewEnrollmentPeer(c)
	if err != nil {
		t.Fatal(err)
	}
	previous := strings.Repeat("b", 40)
	targets := []Config{expanded, c}
	if basePlatformDelivery {
		vault.values[ritualsWorkspaceRef] = textHash("synthetic-rituals")
		t.Setenv(ritualsWorkspaceEnv, vault.values[ritualsWorkspaceRef])
		targets = append(targets, ritualsEnrollmentTarget(t, expanded))
	}
	for _, target := range targets {
		next, err := ExpectedHAContract(target, vault)
		if err != nil {
			t.Fatal(err)
		}
		keys, err := loadUACDomainAccountKeys(target, vault)
		if err != nil {
			t.Fatal(err)
		}
		auditKeys, err := configuredAuditCursorKeys(target, vault, keys)
		if err != nil {
			t.Fatal(err)
		}
		prior, err := approvedReviewEnrollmentContract(target, next, previous, vault, keys, auditKeys)
		if err != nil {
			t.Fatal(err)
		}
		peer, _ := ApprovedReviewEnrollmentPeer(target)
		oldRuntime := RuntimeSourceVersion
		RuntimeSourceVersion = previous
		h := *peer.HA
		h.SourceVersion = previous
		peer.HA = &h
		expected, err := ExpectedHAContract(peer, vault)
		RuntimeSourceVersion = oldRuntime
		if err != nil || prior != expected {
			t.Fatal("wrong exact predecessor", err)
		}
		sourceOnly, err := withWorkloadConfigDigest(target, vault, contractAtSource(target, next, previous, keys, auditKeys))
		if err != nil {
			t.Fatal(err)
		}
		if !acceptedSITSourcePredecessor(prior, sourceOnly, next, prior, true) ||
			!acceptedSITSourcePredecessor(next, sourceOnly, next, prior, true) ||
			acceptedSITSourcePredecessor(sourceOnly, sourceOnly, next, prior, true) ||
			!acceptedSITSourcePredecessor(sourceOnly, sourceOnly, next, prior, false) {
			t.Fatal("entry/idempotency/legacy source-only boundary")
		}
		for _, alter := range []func(*HAContract){
			func(h *HAContract) { h.SourceVersion = strings.Repeat("c", 40) },
			func(h *HAContract) { h.DatabaseFingerprint = strings.Repeat("d", 64) },
			func(h *HAContract) { h.SigningFingerprint = "changed-key" },
			func(h *HAContract) { h.EncryptionFingerprint = "changed-key" },
			func(h *HAContract) { h.SchemaVersion = "wrong-schema" },
			func(h *HAContract) { h.ConfigDigest = "changed-af-or-config" },
		} {
			bad := prior
			alter(&bad)
			if acceptedSITSourcePredecessor(bad, sourceOnly, next, prior, true) {
				t.Fatal("unregistered predecessor accepted")
			}
		}
	}
	// Startup snapshots must not let a key/reference change ride the enrollment.
	t.Setenv(c.SecretProvider.Bindings[c.HA.SigningSecretRef], strings.Repeat("x", 44))
	next, err := ExpectedHAContract(c, vault)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := approvedReviewEnrollmentContract(c, next, previous, vault, nil, nil); err == nil {
		t.Fatal("changed key snapshot accepted")
	}
}

func TestApprovedReviewEnrollmentSQLiteCASAndAudit(t *testing.T) {
	a := testApp(t)
	if err := a.DB.AutoMigrate(&HAContract{}); err != nil {
		t.Fatal(err)
	}
	prior := HAContract{ID: "core", SourceVersion: "old", ConfigDigest: "old-digest"}
	next := prior
	next.SourceVersion, next.ConfigDigest = "new", "new-digest"
	if err := a.DB.Create(&prior).Error; err != nil {
		t.Fatal(err)
	}
	for _, pair := range [][2]HAContract{{prior, next}, {next, prior}} {
		if err := coreTransaction(a.DB, func(tx *gorm.DB) error { return persistSITSourceRenewal(tx, pair[0], pair[1], pair[0].SourceVersion) }); err != nil {
			t.Fatal(err)
		}
		if err := coreTransaction(a.DB, func(tx *gorm.DB) error { return persistSITSourceRenewal(tx, pair[0], pair[1], pair[0].SourceVersion) }); err == nil {
			t.Fatal("stale CAS accepted")
		}
	}
	var current HAContract
	if err := a.DB.First(&current, "id = ?", "core").Error; err != nil || current != prior {
		t.Fatal("rollback failed", err)
	}
	var count int64
	if err := a.DB.Model(&AuditEvent{}).Where("action = ?", "deployment.source.renew").Count(&count).Error; err != nil || count != 2 {
		t.Fatal("transition audit missing or stale CAS audited", count, err)
	}
}

func TestApprovedReviewEnrollmentProductionEntryRejectsSQLite(t *testing.T) {
	c, v := reviewEnrollmentFixture(t)
	a := testApp(t)
	code, err := RenewSITSource(c, a.DB, v, strings.Repeat("b", 40), "")
	if err == nil || code != "SOURCE_RENEW_REQUEST_INVALID" {
		t.Fatal("SQLite entered production transaction", code, err)
	}
}
