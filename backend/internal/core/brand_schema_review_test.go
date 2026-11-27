package core

import (
	"database/sql"
	"gorm.io/gorm"
	"gorm.io/gorm/migrator"
	"testing"
)

// These DDL corruptions are confined to a fresh synthetic SQLite test database.
// They do not stand in for MySQL/PostgreSQL catalog integration tests.
func TestBrandSchemaReviewPrimaryKey(t *testing.T) {
	for _, tc := range []struct {
		name, ddl string
		valid     bool
	}{
		{"single-key-primary", "CREATE TABLE brand_search_claims (key_hash TEXT PRIMARY KEY, owner TEXT)", true},
		{"named-key-primary", "CREATE TABLE brand_search_claims (key_hash TEXT, owner TEXT, CONSTRAINT claim_primary PRIMARY KEY (key_hash))", true},
		{"no-unique", "CREATE TABLE brand_search_claims (key_hash TEXT, owner TEXT)", false},
		{"owner-primary", "CREATE TABLE brand_search_claims (key_hash TEXT, owner TEXT PRIMARY KEY)", false},
		{"owner-unique", "CREATE TABLE brand_search_claims (key_hash TEXT, owner TEXT UNIQUE)", false},
		{"composite-primary", "CREATE TABLE brand_search_claims (key_hash TEXT, owner TEXT, PRIMARY KEY (key_hash, owner))", false},
		{"composite-unique", "CREATE TABLE brand_search_claims (key_hash TEXT, owner TEXT, UNIQUE (key_hash, owner))", false},
		{"unique-key-is-not-expected-primary", "CREATE TABLE brand_search_claims (key_hash TEXT UNIQUE, owner TEXT)", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			a := testApp(t)
			if err := a.DB.Migrator().DropTable(&BrandSearchClaim{}); err != nil {
				t.Fatal(err)
			}
			if err := a.DB.Exec(tc.ddl).Error; err != nil {
				t.Fatal(err)
			}
			if err := a.DB.Exec("CREATE INDEX idx_brand_search_claims_owner ON brand_search_claims(owner)").Error; err != nil {
				t.Fatal(err)
			}
			if err := validateBrandMasterSchema(a.DB); (err == nil) != tc.valid {
				t.Fatalf("brand schema accepted=%t want=%t: %v", err == nil, tc.valid, err)
			}
			if err := checkHASchema(a.DB); (err == nil) != tc.valid {
				t.Fatalf("HA schema accepted=%t want=%t: %v", err == nil, tc.valid, err)
			}
			// Validation must not repair the catalog or populate the reservation table.
			var count int64
			if err := a.DB.Model(&BrandSearchClaim{}).Count(&count).Error; err != nil || count != 0 {
				t.Fatal("validation wrote claims", count, err)
			}
		})
	}
}

// Metadata-level cases exercise the driver contract without pretending to open
// MySQL/PostgreSQL. Real catalog queries remain a separate integration gate.
func TestBrandSchemaReviewPrimaryMetadata(t *testing.T) {
	column := func(name string, value, known bool) gorm.ColumnType {
		return migrator.ColumnType{NameValue: sql.NullString{String: name, Valid: true}, PrimaryKeyValue: sql.NullBool{Bool: value, Valid: known}}
	}
	for _, tc := range []struct {
		name    string
		columns []gorm.ColumnType
		valid   bool
	}{
		{"mysql-catalog", []gorm.ColumnType{column("key_hash", true, true), column("owner", false, true)}, true},
		{"postgres-catalog", []gorm.ColumnType{column("owner", false, true), column("key_hash", true, true)}, true},
		{"unknown-key", []gorm.ColumnType{column("key_hash", true, false), column("owner", false, true)}, false},
		{"unknown-other-membership", []gorm.ColumnType{column("key_hash", true, true), column("owner", false, false)}, false},
		{"composite", []gorm.ColumnType{column("key_hash", true, true), column("owner", true, true)}, false},
		{"duplicate-metadata", []gorm.ColumnType{column("key_hash", true, true), column("key_hash", false, true)}, false},
		{"no-primary", []gorm.ColumnType{column("key_hash", false, true), column("owner", false, true)}, false},
		{"nil-column", []gorm.ColumnType{nil}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := brandClaimPrimaryKey(tc.columns); got != tc.valid {
				t.Fatalf("got %t want %t", got, tc.valid)
			}
		})
	}
	index := func(columns []string, primary, unique, known bool) gorm.Index {
		return migrator.Index{ColumnList: columns, PrimaryKeyValue: sql.NullBool{Bool: primary, Valid: known}, UniqueValue: sql.NullBool{Bool: unique, Valid: known}}
	}
	for _, tc := range []struct {
		name    string
		indexes []gorm.Index
		valid   bool
	}{
		{"mysql-primary", []gorm.Index{index([]string{"key_hash"}, true, true, true), index([]string{"owner"}, false, false, true)}, true},
		{"mysql-unique-without-primary", []gorm.Index{index([]string{"key_hash"}, false, true, true)}, false},
		{"mysql-wrong-primary", []gorm.Index{index([]string{"owner"}, true, true, true)}, false},
		{"mysql-composite-primary", []gorm.Index{index([]string{"key_hash", "owner"}, true, true, true)}, false},
		{"unknown-index", []gorm.Index{index([]string{"key_hash"}, true, true, false)}, false},
		{"nil-index", []gorm.Index{nil}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := brandClaimPrimaryIndex(tc.indexes); got != tc.valid {
				t.Fatalf("got %t want %t", got, tc.valid)
			}
		})
	}
}
