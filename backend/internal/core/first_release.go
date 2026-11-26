package core

import (
	"errors"
	"net/url"
	"strings"

	"gorm.io/gorm"
)

// InitializeFirstSITRelease operates on the configured PostgreSQL database.
// The transaction lock shares the key used by the standalone migration CLI.
func InitializeFirstSITRelease(c Config, db *gorm.DB, vault SecretStore) (string, error) {
	if c.HA == nil || c.HA.Replicas != 1 || (c.SharedWorkload != nil && c.SharedWorkload.VerifierRef != "") || c.HA.DeploymentEnvironment != "sit" || c.HA.ClusterID != "rsc-1zu-ops-core-sit" ||
		db.Dialector.Name() != "postgres" || c.DatabaseDriver != "postgres" {
		return "FIRST_INIT_TARGET_MISMATCH", errors.New("invalid initialization target")
	}
	target, err := url.Parse(c.DatabaseDSN)
	if err != nil {
		return "FIRST_INIT_TARGET_MISMATCH", err
	}
	expected, err := ExpectedHAContract(c, vault)
	if err != nil {
		return "FIRST_INIT_CONTRACT_CONFIGURATION_INVALID", err
	}
	status := "FIRST_INIT_TRANSACTION_FAILED"
	err = coreTransaction(db, func(tx *gorm.DB) error {
		if err := tx.Exec("SELECT pg_advisory_xact_lock(?)", postgresMigrationLock).Error; err != nil {
			status = "FIRST_INIT_LOCK_FAILED"
			return err
		}
		var identity struct{ Database, Schema string }
		if err := tx.Raw("SELECT current_database() AS database, current_schema() AS schema").Scan(&identity).Error; err != nil {
			return err
		}
		if identity.Database != strings.TrimPrefix(target.Path, "/") || identity.Schema != "public" {
			status = "FIRST_INIT_TARGET_MISMATCH"
			return errors.New("unexpected database or schema")
		}
		if err := tx.Exec("SET LOCAL search_path = public").Error; err != nil {
			return err
		}
		var occupied bool
		if err := tx.Raw(`SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_class WHERE relnamespace = 'public'::regnamespace)
			OR EXISTS (SELECT 1 FROM pg_catalog.pg_type WHERE typnamespace = 'public'::regnamespace)
			OR EXISTS (SELECT 1 FROM pg_catalog.pg_proc WHERE pronamespace = 'public'::regnamespace)`).Scan(&occupied).Error; err != nil {
			return err
		}
		if occupied {
			if err := checkHASchema(tx); err != nil {
				status = "FIRST_INIT_EXISTING_SCHEMA_REQUIRES_REVIEW"
				return err
			}
			var actual HAContract
			if err := tx.First(&actual, "id = ?", "core").Error; err != nil || actual != expected {
				status = "FIRST_INIT_EXISTING_CONTRACT_REQUIRES_REVIEW"
				return errors.New("existing contract missing, unreadable or mismatched")
			}
			status = "FIRST_INIT_ALREADY_COMPLETE"
			return nil
		}
		if err := migrateCore(tx); err != nil {
			status = "FIRST_INIT_MIGRATION_FAILED"
			return err
		}
		if err := InitializeHAContract(c, tx, vault); err != nil {
			status = "FIRST_INIT_REGISTRATION_FAILED"
			return err
		}
		status = "FIRST_INIT_APPLIED"
		return nil
	})
	if err != nil && (status == "FIRST_INIT_APPLIED" || status == "FIRST_INIT_ALREADY_COMPLETE") {
		status = "FIRST_INIT_COMMIT_UNCONFIRMED"
	}
	return status, err
}
