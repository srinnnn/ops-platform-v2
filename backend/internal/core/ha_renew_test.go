package core

import (
	"strings"
	"testing"
)

func TestSITNASRenewalRequiresExactEnrolledPredecessor(t *testing.T) {
	current := Config{
		StorageRoot: "/service/data/ops-core/files",
		HA: &HAConfig{
			DeploymentEnvironment: "sit",
			ClusterID:             "rsc-1zu-ops-core-sit",
			ConfigVersion:         "bee-sit-v1",
			SourceVersion:         sitNASPredecessorSource,
			SharedStorageID:       "sit-files-unconfigured",
		},
	}
	enrolled := HAContract{SourceVersion: current.HA.SourceVersion, SchemaVersion: CurrentSchemaVersion}
	enrolled.ConfigDigest = haConfigDigest(current, enrolled, nil, nil)

	candidate := current
	nextHA := *current.HA
	nextHA.SourceVersion = strings.Repeat("b", 40)
	nextHA.ConfigVersion = "bee-sit-nas-v1"
	nextHA.SharedStorageID = "rsc-1zu-ops-core-sit-nas"
	candidate.HA = &nextHA
	candidate.SharedNASRoot = candidate.StorageRoot
	next := HAContract{SourceVersion: nextHA.SourceVersion, SchemaVersion: CurrentSchemaVersion}
	next.ConfigDigest = haConfigDigest(candidate, next, nil, nil)

	if got := contractAtSource(candidate, next, sitNASPredecessorSource, nil, nil); got != enrolled {
		t.Fatal("NAS rollout did not reproduce the enrolled predecessor")
	}
	if next.ConfigDigest != haConfigDigest(candidate, next, nil, nil) {
		t.Fatal("predecessor calculation modified the candidate")
	}
	wrongRoot := candidate
	wrongRoot.SharedNASRoot += "-other"
	wrongConfig := candidate
	wrongConfig.MaxFileBytes++
	for _, attempt := range []Config{wrongRoot, wrongConfig} {
		if got := contractAtSource(attempt, next, sitNASPredecessorSource, nil, nil); got == enrolled {
			t.Fatal("accepted a different storage path or unrelated configuration change")
		}
	}
	laterSource := strings.Repeat("c", 40)
	later := candidate
	laterHA := nextHA
	laterHA.SourceVersion = laterSource
	later.HA = &laterHA
	laterRow := HAContract{SourceVersion: laterSource, SchemaVersion: CurrentSchemaVersion}
	laterRow.ConfigDigest = haConfigDigest(later, laterRow, nil, nil)
	if got := contractAtSource(candidate, next, laterSource, nil, nil); got != laterRow {
		t.Fatal("a later release must preserve the enrolled NAS settings")
	}
}

func TestRenewHAContractUpgradesExistingEnrollment(t *testing.T) {
	base, c, v := haFixture(t)
	if err := RenewHAContract(c, base.DB, v); err == nil {
		t.Fatal("renewed a missing enrollment")
	}
	if err := InitializeHAContract(c, base.DB, v); err != nil {
		t.Fatal(err)
	}
	stale := HAContract{SchemaVersion: "0003_brand_master", ConfigDigest: "stale"}
	if err := base.DB.Model(&HAContract{}).Where("id = ?", "core").Updates(stale).Error; err != nil {
		t.Fatal(err)
	}
	if err := RenewHAContract(c, base.DB, v); err != nil {
		t.Fatal(err)
	}
	expected, err := ExpectedHAContract(c, v)
	if err != nil {
		t.Fatal(err)
	}
	var row HAContract
	if err := base.DB.First(&row, "id = ?", "core").Error; err != nil {
		t.Fatal(err)
	}
	if row.SchemaVersion != expected.SchemaVersion || row.ConfigDigest != expected.ConfigDigest {
		t.Fatal("contract was not renewed", row)
	}
	if _, err := NewApp(c, base.DB, v, base.Identity); err != nil {
		t.Fatalf("renewed enrollment rejected at startup: %v", err)
	}
	var count int64
	if err := base.DB.Model(&HAContract{}).Count(&count).Error; err != nil || count != 1 {
		t.Fatalf("renewal changed the enrollment count: %d %v", count, err)
	}
}

func TestRenewHAContractRejectsRepointing(t *testing.T) {
	base, c, v := haFixture(t)
	if err := InitializeHAContract(c, base.DB, v); err != nil {
		t.Fatal(err)
	}
	clustered := c
	clusterHA := *c.HA
	clusterHA.ClusterID = "other-synthetic-cluster"
	clustered.HA = &clusterHA
	if err := RenewHAContract(clustered, base.DB, v); err == nil {
		t.Fatal("renewal repointed the cluster")
	}
	moved := c
	movedHA := *c.HA
	moved.DatabaseDSN = "file:another-synthetic-database"
	fingerprint, err := DatabaseFingerprint(moved)
	if err != nil {
		t.Fatal(err)
	}
	movedHA.ExpectedDatabaseFingerprint = fingerprint
	moved.HA = &movedHA
	if err := RenewHAContract(moved, base.DB, v); err == nil {
		t.Fatal("renewal repointed the database")
	}
}

// The enrollment can only be renewed after the database really reached the current version.
func TestRenewHAContractRequiresMigratedSchema(t *testing.T) {
	base, c, v := haFixture(t)
	if err := InitializeHAContract(c, base.DB, v); err != nil {
		t.Fatal(err)
	}
	var before HAContract
	if err := base.DB.First(&before, "id = ?", "core").Error; err != nil {
		t.Fatal(err)
	}
	if err := base.DB.Migrator().DropTable(&FileUploadIntent{}); err != nil {
		t.Fatal(err)
	}
	if err := base.DB.Delete(&SchemaMigration{}, "version = ?", CurrentSchemaVersion).Error; err != nil {
		t.Fatal(err)
	}
	if err := RenewHAContract(c, base.DB, v); err == nil {
		t.Fatal("renewed an enrollment on an incomplete database")
	}
	var after HAContract
	if err := base.DB.First(&after, "id = ?", "core").Error; err != nil {
		t.Fatal(err)
	}
	if after != before {
		t.Fatalf("renewal modified the enrollment before migrate: %+v", after)
	}
}

// A ledger that lists 0004 without the required table is still incomplete.
func TestRenewHAContractRequiresUploadIntentTable(t *testing.T) {
	base, c, v := haFixture(t)
	if err := InitializeHAContract(c, base.DB, v); err != nil {
		t.Fatal(err)
	}
	if err := base.DB.Migrator().DropTable(&FileUploadIntent{}); err != nil {
		t.Fatal(err)
	}
	if err := RenewHAContract(c, base.DB, v); err == nil {
		t.Fatal("renewed without the upload intent table")
	}
}

// The ledger and table alone are not enough: the upload schema must keep its
// unique storage key index and slot primary key.
func TestRenewHAContractRequiresUploadIntentKeys(t *testing.T) {
	base, c, v := haFixture(t)
	if err := InitializeHAContract(c, base.DB, v); err != nil {
		t.Fatal(err)
	}
	if err := base.DB.Exec("DROP INDEX IF EXISTS idx_file_upload_intents_storage_key").Error; err != nil {
		t.Fatal(err)
	}
	if err := RenewHAContract(c, base.DB, v); err == nil {
		t.Fatal("renewed without the storage key index")
	}
}

func TestHASchemaRequiresBootstrapGatePrimaryKey(t *testing.T) {
	base, config, vault := haFixture(t)
	if err := InitializeHAContract(config, base.DB, vault); err != nil {
		t.Fatal(err)
	}
	// Preserve the ledger and singleton data while removing the primary key.
	for _, statement := range []string{
		"CREATE TABLE bootstrap_gates_without_pk (id INTEGER NOT NULL, completed BOOLEAN NOT NULL)",
		"INSERT INTO bootstrap_gates_without_pk SELECT id, completed FROM bootstrap_gates",
		"DROP TABLE bootstrap_gates",
		"ALTER TABLE bootstrap_gates_without_pk RENAME TO bootstrap_gates",
	} {
		if err := base.DB.Exec(statement).Error; err != nil {
			t.Fatal(err)
		}
	}
	if err := validateBootstrapGate(base.DB); err != nil {
		t.Fatalf("singleton data must remain valid: %v", err)
	}
	if err := checkHASchema(base.DB); err == nil || err.Error() != "SCHEMA_INCOMPLETE" {
		t.Errorf("HA schema check without bootstrap primary key = %v, want SCHEMA_INCOMPLETE", err)
	}
	if err := RenewHAContract(config, base.DB, vault); err == nil || err.Error() != "SCHEMA_INCOMPLETE" {
		t.Errorf("HA renewal without bootstrap primary key = %v, want SCHEMA_INCOMPLETE", err)
	}
}

// Existing shared secrets stay encrypted under the enrolled key, so renewal
// must not accept a rotated signing or encryption key.
func TestRenewHAContractRejectsKeyRotation(t *testing.T) {
	encrypted, c, v := haFixture(t)
	if err := InitializeHAContract(c, encrypted.DB, v); err != nil {
		t.Fatal(err)
	}
	if err := encrypted.DB.Model(&HAContract{}).Where("id = ?", "core").Update("encryption_fingerprint", "rotated-key").Error; err != nil {
		t.Fatal(err)
	}
	if err := RenewHAContract(c, encrypted.DB, v); err == nil {
		t.Fatal("renewal accepted a rotated encryption key")
	}
	signing, c, v := haFixture(t)
	if err := InitializeHAContract(c, signing.DB, v); err != nil {
		t.Fatal(err)
	}
	if err := signing.DB.Model(&HAContract{}).Where("id = ?", "core").Update("signing_fingerprint", "rotated-key").Error; err != nil {
		t.Fatal(err)
	}
	if err := RenewHAContract(c, signing.DB, v); err == nil {
		t.Fatal("renewal accepted a rotated signing key")
	}
}
