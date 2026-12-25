package core

import (
	"fmt"
	"os"
	"strconv"
	"strings"
	"testing"

	"gorm.io/driver/postgres"
	"gorm.io/gorm"
)

// The loopback cluster and this empty fixture database must be provisioned separately.
func TestPortableSourceOnlyRenewalPostgres(t *testing.T) {
	input := os.Getenv("OPS_CORE_TEST_PORTABLE_RENEWAL_PORT")
	if input == "" {
		t.Skip("local empty PostgreSQL fixture required")
	}
	port, err := strconv.Atoi(input)
	if err != nil || port < 1 || port > 65535 {
		t.Fatal("invalid loopback port")
	}
	dsn := fmt.Sprintf("postgres://source_release_fixture@127.0.0.1:%d/synthetic_source_release?sslmode=disable", port)
	db, err := gorm.Open(postgres.Open(dsn))
	if err != nil {
		t.Fatal("local fixture unavailable")
	}
	pool, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	tables, err := db.Migrator().GetTables()
	if err != nil || len(tables) != 0 {
		t.Fatal("empty local fixture required")
	}

	base := bundledSITWorkspaceConfig(t)
	pilot, portable, err := SITPortableReviewProfiles(base)
	if err != nil {
		t.Fatal(err)
	}
	vault := sitWorkspaceTestVault()
	for _, scope := range portable.SharedWorkload.WorkspaceScopes {
		vault.values[scope.VerifierRef] = textHash(scope.VerifierRef)
	}
	// Publish only the nonsecret fixture connection description in the enrolled fingerprint.
	for _, cfg := range []*Config{&pilot, &portable} {
		cfg.DatabaseDSN = strings.Replace(dsn, "sslmode=disable", "sslmode=require", 1)
		cfg.HA.ExpectedDatabaseFingerprint, err = DatabaseFingerprint(*cfg)
		if err != nil {
			t.Fatal(err)
		}
	}
	for _, migrate := range []func(*gorm.DB) error{Migrate, MigrateTaskBindings, MigrateTaskWorkspaces} {
		if err := migrate(db); err != nil {
			t.Fatal(err)
		}
	}
	previous := strings.Repeat("b", 40)
	nextSource := RuntimeSourceVersion
	old := portable
	oldHA := *old.HA
	oldHA.SourceVersion = previous
	old.HA = &oldHA
	RuntimeSourceVersion = previous
	prior, err := ExpectedHAContract(old, vault)
	RuntimeSourceVersion = nextSource
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&prior).Error; err != nil {
		t.Fatal(err)
	}
	expect := func(cfg Config, prev, want string) {
		t.Helper()
		code, e := RenewSITSource(cfg, db, vault, prev, "")
		if code != want || (e == nil) != (want == "SOURCE_RENEWED" || want == "SOURCE_ALREADY_RENEWED") {
			t.Fatalf("expected %s, got %s: %v", want, code, e)
		}
	}
	expect(portable, previous, "SOURCE_RENEW_SCHEMA_REQUIRES_REVIEW")
	if err := MigrateReviewSessions(db); err != nil {
		t.Fatal(err)
	}
	expect(pilot, previous, "SOURCE_RENEW_CONTRACT_MISMATCH")
	expect(portable, strings.Repeat("e", 40), "SOURCE_RENEW_CONTRACT_MISMATCH")
	var before HAContract
	if err := db.Take(&before, "id = ?", "core").Error; err != nil || before != prior {
		t.Fatal("refused request changed registry")
	}
	expect(portable, previous, "SOURCE_RENEWED")
	expect(portable, previous, "SOURCE_ALREADY_RENEWED")
	expected, err := ExpectedHAContract(portable, vault)
	if err != nil {
		t.Fatal(err)
	}
	var after HAContract
	if err := db.Take(&after, "id = ?", "core").Error; err != nil || after != expected {
		t.Fatal("incorrect activated configuration fingerprint")
	}
	RuntimeSourceVersion = previous
	expect(old, nextSource, "SOURCE_RENEWED")
	var restored HAContract
	if err := db.Take(&restored, "id = ?", "core").Error; err != nil || restored != prior {
		t.Fatal("source-only rollback changed capabilities")
	}
}
