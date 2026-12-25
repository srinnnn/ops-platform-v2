package core

import (
	"encoding/json"
	"os"
	"reflect"
	"slices"
	"strings"
	"testing"

	"gorm.io/gorm"
)

func setReviewEnrollmentRegistry(t *testing.T) {
	t.Helper()
	var profiles []reviewProfile
	for _, role := range []string{"primary", "partner", "export", "coupon", "workbook", "document"} {
		profiles = append(profiles, reviewProfiles[role])
	}
	t.Setenv("OPS_CORE_REVIEW_PROFILES", string(mustJSON(profiles)))
	pair := []string{"primary", "partner"}
	five := []string{"primary", "partner", "export", "coupon", "workbook"}
	six := append(slices.Clone(five), "document")
	t.Setenv("OPS_CORE_REVIEW_TRANSITIONS", string(mustJSON([]map[string]any{
		{"from": pair, "to": five, "base_only": false},
		{"from": five, "to": pair, "base_only": false},
		{"from": five, "to": six, "base_only": true},
	})))
}

func reviewEnrollmentFixture(t *testing.T) (Config, *beeEnvVault) {
	t.Helper()
	setReviewEnrollmentRegistry(t)
	previousRuntime := RuntimeSourceVersion
	RuntimeSourceVersion = strings.Repeat("a", 40)
	t.Cleanup(func() { RuntimeSourceVersion = previousRuntime })
	c := Config{Mode: "test", DatabaseDriver: "postgres", DatabaseDSN: "postgres://synthetic@127.0.0.1:5432/synthetic?sslmode=require",
		DatabaseSecretRef: "synthetic-db", StorageRoot: t.TempDir(), PublicOrigin: "https://portal.synthetic.invalid",
		PortableReviewSessions: true,
		HA: &HAConfig{DeploymentEnvironment: "sit", Replicas: 2, ClusterID: "rsc-1zu-ops-core-sit", ConfigVersion: "synthetic-paired-review",
			SourceVersion: RuntimeSourceVersion, SigningSecretRef: "bee-sign-v1", EncryptionSecretRef: "bee-encrypt-v1", SharedStorageID: "synthetic-storage"},
		SecretProvider: &SecretProviderConfig{Type: "bee-env", Bindings: map[string]string{
			"synthetic-db": "OPS_CORE_DB_PASSWORD", "bee-sign-v1": "OPS_CORE_SIGNING_KEY_V1", "bee-encrypt-v1": "OPS_CORE_ENCRYPTION_KEY_V1",
			"bee-legacy-task-v1": "OPS_CORE_SHARED_TASK_KEY_V1", "bee-legacy-verifier-v1": "OPS_CORE_BUSINESS_WORKLOAD_SECRET_SHA256",
			"bee-pilot-primary": "OPS_CORE_TASK_WORKSPACE_PRIMARY_SECRET_SHA256", "bee-pilot-partner": "OPS_CORE_TASK_WORKSPACE_PARTNER_SECRET_SHA256"}},
		SharedWorkload: &SharedWorkloadConfig{ServiceID: "synthetic-service", SigningKeyRef: "bee-legacy-task-v1", VerifierRef: "bee-legacy-verifier-v1"}}
	c.SharedNASRoot = c.StorageRoot
	fingerprint, err := DatabaseFingerprint(c)
	if err != nil {
		t.Fatal(err)
	}
	c.HA.ExpectedDatabaseFingerprint = fingerprint
	c.SharedWorkload.WorkspaceScopes = []TaskWorkspaceScope{reviewProfiles["primary"].workspace(), reviewProfiles["partner"].workspace()}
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
	v := sitWorkspaceTestVault()
	for ref, env := range c.SecretProvider.Bindings {
		if v.values[ref] == "" {
			v.values[ref] = textHash(ref)
		}
		t.Setenv(env, v.values[ref])
	}
	for _, role := range []string{"export", "coupon", "workbook"} {
		p := reviewProfiles[role]
		v.values[p.VerifierRef] = textHash(p.VerifierRef)
		t.Setenv(p.Environment, v.values[p.VerifierRef])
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
		t.Fatal("initial release table was changed during enrollment")
	}
	for _, alter := range []func(*Config){
		func(c *Config) { c.SharedWorkload.ReviewPilots = c.SharedWorkload.ReviewPilots[:3] },
		func(c *Config) { c.PortableReviewClosureScopes = c.PortableReviewClosureScopes[:3] },
		func(c *Config) { c.SharedWorkload.WorkspaceScopes[0].BrandID = "changed-primary" },
		func(c *Config) { c.SharedWorkload.WorkspaceScopes[0].VerifierRef = "changed-primary-ref" },
		func(c *Config) { c.SharedWorkload.WorkspaceScopes[2].ModuleID = "P1" },
		func(c *Config) { c.SharedWorkload.WorkspaceScopes[3].ApplicationID = "p4-other-review" },
		func(c *Config) { c.SharedWorkload.ReviewPilots[2].ApplicationID = "p3-export" },
		func(c *Config) { c.SharedWorkload.WorkspaceScopes[3] = c.SharedWorkload.WorkspaceScopes[2] },
		func(c *Config) {
			c.SecretProvider.Bindings["bee-coupon-workspace"] = "OPS_CORE_TASK_WORKSPACE_OTHER_SECRET_SHA256"
		},
		func(c *Config) { delete(c.SecretProvider.Bindings, "bee-workbook-workspace") },
		func(c *Config) { c.SharedWorkload.WorkspaceScopes = c.SharedWorkload.WorkspaceScopes[1:] },
		func(c *Config) { c.PortableReviewSessions = false },
		func(c *Config) { c.SharedWorkload.CouponCollection = &c.SharedWorkload.ReviewPilots[3] },
		func(c *Config) { delete(c.SecretProvider.Bindings, "bee-pilot-primary") },
		func(c *Config) {
			c.SecretProvider.Bindings["bee-pilot-partner"] = c.SecretProvider.Bindings["bee-pilot-primary"]
		},
		func(c *Config) { c.SecretProvider.Bindings["foreign"] = "OPS_CORE_TASK_WORKSPACE_OTHER_SECRET_SHA256" },
		func(c *Config) {
			c.SecretProvider.Bindings[reviewProfiles["document"].VerifierRef] = "OPS_CORE_DB_PASSWORD"
		},
		func(c *Config) {
			c.SharedWorkload.ReviewRegistrations = []ReviewPilotRegistration{{
				ReviewPilotScope: c.SharedWorkload.ReviewPilots[2], ShopID: reviewProfiles["export"].ShopID, Tool: "fixture", Operations: []string{"price"},
			}}
		},
	} {
		bad := cloneReviewConfig(t, next)
		alter(&bad)
		if _, err := ApprovedReviewEnrollmentPeer(bad); err == nil {
			t.Fatal("accepted altered/partial/foreign review scope")
		}
	}
}

func documentEnrollmentTarget(t *testing.T, five Config) Config {
	t.Helper()
	next := cloneReviewConfig(t, five)
	scope := reviewProfiles["document"].workspace()
	pilot := ReviewPilotScope{BrandID: scope.BrandID, ApplicationID: scope.ApplicationID}
	next.SharedWorkload.WorkspaceScopes = append(next.SharedWorkload.WorkspaceScopes, scope)
	next.SharedWorkload.ReviewPilots = append(next.SharedWorkload.ReviewPilots, pilot)
	next.PortableReviewClosureScopes = append(next.PortableReviewClosureScopes, pilot)
	next.SecretProvider.Bindings[scope.VerifierRef] = reviewProfiles["document"].Environment
	return next
}

func TestApprovedReviewDocumentExactPredecessor(t *testing.T) {
	two, vault := reviewEnrollmentFixture(t)
	five, err := ApprovedReviewEnrollmentPeer(two)
	if err != nil {
		t.Fatal(err)
	}
	six := documentEnrollmentTarget(t, five)
	if !basePlatformDelivery {
		if _, err := ApprovedReviewEnrollmentPeer(six); err == nil {
			t.Fatal("non-base enrollment accepted")
		}
		return
	}
	vault.values[reviewProfiles["document"].VerifierRef] = textHash("synthetic-document")
	t.Setenv(reviewProfiles["document"].Environment, vault.values[reviewProfiles["document"].VerifierRef])
	if err := six.Validate(); err != nil {
		t.Fatal(err)
	}
	prior, err := ApprovedReviewEnrollmentPeer(six)
	if err != nil || !reflect.DeepEqual(five, prior) {
		t.Fatal("exact five-scope predecessor required", err)
	}
	for _, change := range []func(*Config){
		func(c *Config) { c.SharedWorkload.WorkspaceScopes[5].BrandID = reviewProfiles["export"].BrandID },
		func(c *Config) {
			c.SharedWorkload.WorkspaceScopes[5].ApplicationID = reviewProfiles["coupon"].ApplicationID
		},
		func(c *Config) { c.SharedWorkload.ReviewPilots[5].BrandID = reviewProfiles["export"].BrandID },
		func(c *Config) { c.PortableReviewClosureScopes = c.PortableReviewClosureScopes[:5] },
		func(c *Config) { delete(c.SecretProvider.Bindings, reviewProfiles["document"].VerifierRef) },
		func(c *Config) {
			c.SecretProvider.Bindings[reviewProfiles["document"].VerifierRef] = "OPS_CORE_TASK_WORKSPACE_OTHER_SECRET_SHA256"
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
	t.Setenv(reviewProfiles["document"].Environment, textHash("changed secret"))
	if _, err := approvedReviewEnrollmentContract(six, next, strings.Repeat("b", 40), vault, nil, nil); err == nil {
		t.Fatal("changed document verifier snapshot accepted")
	}
}

func TestApprovedReviewEnrollmentRequiresUnambiguousRegistry(t *testing.T) {
	pair, _ := reviewEnrollmentFixture(t)
	reject := func(c Config) {
		t.Helper()
		if _, err := ApprovedReviewEnrollmentPeer(c); err == nil {
			t.Fatal("invalid or missing registration accepted")
		}
	}
	for _, key := range []string{"OPS_CORE_REVIEW_PROFILES", "OPS_CORE_REVIEW_TRANSITIONS"} {
		t.Run(key, func(t *testing.T) {
			for _, bad := range []string{"", "[]", "null", "{}", "["} {
				t.Setenv(key, bad)
				reject(pair)
			}
		})
	}
	t.Run("profile snapshot", func(t *testing.T) {
		raw := os.Getenv("OPS_CORE_REVIEW_PROFILES")
		p := reviewProfiles["partner"]
		for _, bad := range []string{
			strings.Replace(raw, p.ShopID, reviewProfiles["primary"].ShopID, 1),
			strings.Replace(raw, p.ShopID, "another-shop", 1),
			strings.Replace(raw, p.Environment, reviewProfiles["primary"].Environment, 1),
		} {
			t.Setenv("OPS_CORE_REVIEW_PROFILES", bad)
			reject(pair)
		}
	})
	const key = "OPS_CORE_REVIEW_TRANSITIONS"
	const edge = `{"from":["primary","partner","export"],"to":["primary","partner"],"base_only":false}`
	for _, bad := range []string{
		edge + "," + edge,
		edge + "," + strings.Replace(edge, "export", "coupon", 1),
		edge + "," + strings.Replace(edge, "export", "unknown", 1),
		strings.Replace(edge, "export", "primary", 1),
		strings.Replace(edge, `,"partner","export"`, `,"export"`, 1),
		strings.Replace(edge, `,"export"`, "", 1),
		strings.Replace(edge, `"base_only":false`, `"base_only":false,"base_only":true`, 1),
		strings.Replace(edge, `,"base_only":false`, "", 1),
		strings.Replace(edge, "false", "null", 1),
		strings.Replace(edge, "false", `false,"extra":true`, 1),
	} {
		t.Setenv(key, "["+bad+"]")
		reject(pair)
	}
	t.Setenv(key, "["+edge+"]")
	prior, err := ApprovedReviewEnrollmentPeer(pair)
	if err != nil || len(prior.SharedWorkload.WorkspaceScopes) != 3 || prior.SharedWorkload.WorkspaceScopes[2] != reviewProfiles["export"].workspace() {
		t.Fatal("registered predecessor not reconstructed", err)
	}
	reject(prior)
}

func TestApprovedReviewEnrollmentKeepsRegistrationsIndependent(t *testing.T) {
	pair, _ := reviewEnrollmentFixture(t)
	target, err := ApprovedReviewEnrollmentPeer(pair)
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("OPS_CORE_REVIEW_TRANSITIONS", `[{"from":["primary","partner","export"],"to":["primary","partner","export","coupon","workbook"],"base_only":false}]`)
	target.SharedWorkload.ReviewRegistrations = []ReviewPilotRegistration{{
		ReviewPilotScope: target.SharedWorkload.ReviewPilots[2], ShopID: reviewProfiles["export"].ShopID, Tool: "fixture", Operations: []string{"price"},
	}}
	prior, err := ApprovedReviewEnrollmentPeer(target)
	if err != nil || !reflect.DeepEqual(prior.SharedWorkload.ReviewRegistrations, target.SharedWorkload.ReviewRegistrations) {
		t.Fatal("existing registration changed", err)
	}
	prior.SharedWorkload.ReviewRegistrations[0].Operations[0] = "changed"
	if target.SharedWorkload.ReviewRegistrations[0].Operations[0] != "price" {
		t.Fatal("registration aliases target")
	}
	target.SharedWorkload.ReviewRegistrations[0].ShopID = "another-shop"
	if _, err := ApprovedReviewEnrollmentPeer(target); err == nil {
		t.Fatal("unregistered shop accepted")
	}
}

func TestApprovedReviewEnrollmentChecksEachVerifier(t *testing.T) {
	pair, vault := reviewEnrollmentFixture(t)
	five, err := ApprovedReviewEnrollmentPeer(pair)
	if err != nil {
		t.Fatal(err)
	}
	previous := strings.Repeat("b", 40)
	check := func(target Config) {
		t.Helper()
		next, err := ExpectedHAContract(target, vault)
		if err != nil {
			t.Fatal(err)
		}
		if _, err = approvedReviewEnrollmentContract(target, next, previous, vault, nil, nil); err == nil {
			t.Fatal("changed or repeated verifier accepted")
		}
	}
	for _, role := range []string{"export", "coupon", "workbook"} {
		t.Run(role, func(t *testing.T) {
			p := reviewProfiles[role]
			t.Setenv(p.Environment, textHash("changed"))
			check(five)
			t.Setenv(p.Environment, "")
			check(pair)
			t.Setenv(p.Environment, vault.values[reviewProfiles["primary"].VerifierRef])
			check(pair)
		})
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
		vault.values[reviewProfiles["document"].VerifierRef] = textHash("synthetic-document")
		t.Setenv(reviewProfiles["document"].Environment, vault.values[reviewProfiles["document"].VerifierRef])
		targets = append(targets, documentEnrollmentTarget(t, expanded))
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
			func(h *HAContract) { h.ConfigDigest = "changed-primary-or-config" },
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
