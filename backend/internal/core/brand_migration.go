package core

import (
	"errors"
	"sort"

	"gorm.io/gorm"
)

var brandMasterColumns = []string{"OfficialName", "Aliases", "VerificationStatus"}

func validateBrandMasterSchema(db *gorm.DB) error {
	if !db.Migrator().HasTable(&BrandSearchClaim{}) {
		return errors.New("SCHEMA_INCOMPLETE")
	}
	for _, column := range []string{"Key", "Owner"} {
		if !db.Migrator().HasColumn(&BrandSearchClaim{}, column) {
			return errors.New("SCHEMA_INCOMPLETE")
		}
	}
	for _, column := range brandMasterColumns {
		if !db.Migrator().HasColumn(&Brand{}, column) {
			return errors.New("SCHEMA_INCOMPLETE")
		}
	}
	if !db.Migrator().HasIndex(&BrandSearchClaim{}, "idx_brand_search_claims_owner") {
		return errors.New("SCHEMA_INCOMPLETE")
	}
	if db.Dialector.Name() == "sqlite" {
		// The locked SQLite DDL parser can miss composite key columns separated
		// by whitespace. Read SQLite's authoritative primary-key ordinals.
		var columns []struct {
			Name string
			PK   int
		}
		if err := db.Raw("PRAGMA table_info('brand_search_claims')").Scan(&columns).Error; err != nil {
			return err
		}
		primary := []string{}
		for _, column := range columns {
			if column.PK > 0 {
				primary = append(primary, column.Name)
			}
		}
		if len(primary) != 1 || primary[0] != "key_hash" {
			return errors.New("SCHEMA_INCOMPLETE")
		}
	} else {
		columns, err := db.Migrator().ColumnTypes(&BrandSearchClaim{})
		if err != nil {
			return err
		}
		if !brandClaimPrimaryKey(columns) {
			return errors.New("SCHEMA_INCOMPLETE")
		}
	}
	// MySQL COLUMN_KEY metadata may classify a NOT NULL UNIQUE key as PRI
	// when no explicit primary key exists. Verify its actual PRIMARY index too.
	// PostgreSQL's locked GetIndexes implementation excludes constraint indexes;
	// its ColumnTypes implementation instead reads primary-key constraints.
	if db.Dialector.Name() == "mysql" {
		indexes, err := db.Migrator().GetIndexes(&BrandSearchClaim{})
		if err != nil {
			return err
		}
		if !brandClaimPrimaryIndex(indexes) {
			return errors.New("SCHEMA_INCOMPLETE")
		}
	}
	return nil
}

// Inspect catalog-derived metadata, never the model's primaryKey tag. A
// composite key (key_hash, owner) does not make key_hash individually unique.
// Unknown primary-key membership cannot establish this security invariant.
func brandClaimPrimaryKey(columns []gorm.ColumnType) bool {
	primary := 0
	keyFound := false
	seen := map[string]bool{}
	for _, column := range columns {
		if column == nil || column.Name() == "" || seen[column.Name()] {
			return false
		}
		seen[column.Name()] = true
		isPrimary, known := column.PrimaryKey()
		if !known {
			return false
		}
		if column.Name() == "key_hash" {
			keyFound = isPrimary
		}
		if isPrimary {
			primary++
		}
	}
	return keyFound && primary == 1
}

func brandClaimPrimaryIndex(indexes []gorm.Index) bool {
	primary := 0
	for _, index := range indexes {
		if index == nil {
			return false
		}
		isPrimary, known := index.PrimaryKey()
		if !known {
			return false
		}
		if !isPrimary {
			continue
		}
		primary++
		unique, known := index.Unique()
		columns := index.Columns()
		if !known || !unique || len(columns) != 1 || columns[0] != "key_hash" {
			return false
		}
	}
	return primary == 1
}

// Explicit additive migration. It never imports candidates, assigns identities,
// changes permissions or deletes legacy data. MySQL DDL can commit partially;
// absence of the final ledger then requires operator review before any retry.
func migrateBrandMaster(db *gorm.DB, allowExistingColumns bool) error {
	// Preflight all source values before the first brand DDL or business write.
	var brands []Brand
	if err := db.Order("id").Find(&brands).Error; err != nil {
		return err
	}
	claims := map[string]string{}
	for i := range brands {
		b := &brands[i]
		if b.VerificationStatus == "" {
			b.VerificationStatus = "PENDING"
		}
		expected, err := brandClaims(*b)
		if err != nil {
			return errors.New("BRAND_MIGRATION_INVALID_LEGACY_DATA")
		}
		for key, owner := range expected {
			if existing, ok := claims[key]; ok && existing != owner {
				return errors.New("BRAND_MIGRATION_NAME_CONFLICT")
			}
			claims[key] = owner
		}
	}
	if db.Migrator().HasTable(&BrandSearchClaim{}) {
		return errors.New("MIGRATION_PARTIAL_REQUIRES_REVIEW")
	}
	if !allowExistingColumns {
		for _, column := range brandMasterColumns {
			if db.Migrator().HasColumn(&Brand{}, column) {
				return errors.New("MIGRATION_PARTIAL_REQUIRES_REVIEW")
			}
		}
	}
	return db.Transaction(func(tx *gorm.DB) error {
		for _, column := range brandMasterColumns {
			if !tx.Migrator().HasColumn(&Brand{}, column) {
				if err := tx.Migrator().AddColumn(&Brand{}, column); err != nil {
					return err
				}
			}
		}
		if err := tx.Migrator().CreateTable(&BrandSearchClaim{}); err != nil {
			return err
		}
		keys := make([]string, 0, len(claims))
		for key := range claims {
			keys = append(keys, key)
		}
		sort.Strings(keys)
		for _, key := range keys {
			if err := tx.Create(&BrandSearchClaim{Key: key, Owner: claims[key]}).Error; err != nil {
				return err
			}
		}
		// A schema expansion must not advance user-visible optimistic revisions or
		// authorization epochs, nor claim historical data was independently verified.
		if err := tx.Model(&Brand{}).Where("verification_status IS NULL OR verification_status = ?", "").Update("verification_status", "PENDING").Error; err != nil {
			return err
		}
		return tx.Create(&SchemaMigration{Version: brandSchemaVersion, AppliedAt: now()}).Error
	})
}
