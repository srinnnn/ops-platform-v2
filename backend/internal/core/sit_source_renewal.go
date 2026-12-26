package core

import (
	"errors"
	"net/url"
	"strings"

	"gorm.io/gorm"
)

// The first NAS rollout may advance the exact deployed Shanghai SIT
// predecessor. Every other part of the prior contract must still match.
const sitNASPredecessorSource = "28944e786fb97dd13ac52637c41cb62bd7c95434"

func contractAtSource(c Config, next HAContract, source string, keys, auditKeys map[string][]byte) HAContract {
	old := *c.HA
	if source == sitNASPredecessorSource && old.ConfigVersion == "bee-sit-nas-v1" &&
		old.SharedStorageID == "rsc-1zu-ops-core-sit-nas" && c.SharedNASRoot == "/service/data/ops-core/files" {
		old.ConfigVersion = "bee-sit-v1"
		old.SharedStorageID = "sit-files-unconfigured"
		c.SharedNASRoot = ""
	}
	c.HA = &old
	return sameConfigAtSource(c, next, source, keys, auditKeys)
}

func sameConfigAtSource(c Config, next HAContract, source string, keys, auditKeys map[string][]byte) HAContract {
	old := *c.HA
	old.SourceVersion = source
	c.HA = &old
	next.SourceVersion = source
	next.ConfigDigest = haConfigDigest(c, next, keys, auditKeys)
	return next
}

type sitRenewalMode int

const (
	standardRenewal sitRenewalMode = iota
	reviewEnrollment
	baseSourceOnly
)

// RenewSITSource advances an enrolled deployment and can include the approved brand import.
// The BEE entry point binds the old and new versions to an expiring request.
func RenewSITSource(c Config, db *gorm.DB, vault SecretStore, previous, brandAdmin string) (string, error) {
	return renewSITSource(c, db, vault, previous, brandAdmin, standardRenewal)
}

// RenewSITReviewEnrollment is the narrow base-delivery caller of the same
// transaction. It cannot initialize brands or renew an unchanged source profile.
func RenewSITReviewEnrollment(c Config, db *gorm.DB, vault SecretStore, previous string) (string, error) {
	return renewSITSource(c, db, vault, previous, "", reviewEnrollment)
}

// RenewSITBaseSource advances only the source of an otherwise identical deployment.
func RenewSITBaseSource(c Config, db *gorm.DB, vault SecretStore, previous string) (string, error) {
	if !basePlatformDelivery {
		return "SOURCE_RENEW_REQUEST_INVALID", errors.New("base delivery required")
	}
	return renewSITSource(c, db, vault, previous, "", baseSourceOnly)
}

func renewSITSource(c Config, db *gorm.DB, vault SecretStore, previous, brandAdmin string, mode sitRenewalMode) (string, error) {
	if db == nil || vault == nil || c.HA == nil || c.HA.DeploymentEnvironment != "sit" || c.HA.ClusterID != "rsc-1zu-ops-core-sit" ||
		c.SecretProvider == nil || c.SecretProvider.Type != "bee-env" || c.DatabaseDriver != "postgres" ||
		db.Dialector.Name() != "postgres" || !fullGitSHA.MatchString(previous) ||
		!fullGitSHA.MatchString(c.HA.SourceVersion) || previous == c.HA.SourceVersion {
		return "SOURCE_RENEW_REQUEST_INVALID", errors.New("invalid source request")
	}
	c = c.withDefaults()
	keys, err := loadUACDomainAccountKeys(c, vault)
	if err != nil {
		return "SOURCE_RENEW_CONFIG_INVALID", err
	}
	auditKeys, err := configuredAuditCursorKeys(c, vault, keys)
	if err != nil {
		return "SOURCE_RENEW_CONFIG_INVALID", err
	}
	next, err := expectedHAContract(c, vault, keys, auditKeys)
	if err != nil {
		return "SOURCE_RENEW_CONFIG_INVALID", err
	}
	predecessor := contractAtSource
	if mode == baseSourceOnly {
		// The legacy NAS transition also changes storage configuration.
		predecessor = sameConfigAtSource
	}
	prior, err := withWorkloadConfigDigest(c, vault, predecessor(c, next, previous, keys, auditKeys))
	if err != nil {
		return "SOURCE_RENEW_CONFIG_INVALID", err
	}
	reviewOnly := mode == reviewEnrollment
	allowReview := false
	if mode != baseSourceOnly && brandAdmin == "" {
		_, reviewShapeErr := ApprovedReviewEnrollmentPeer(c)
		allowReview = reviewShapeErr == nil
	}
	if reviewOnly && !allowReview {
		return "SOURCE_RENEW_REQUEST_INVALID", errors.New("base delivery permits only exact review enrollment")
	}
	target, err := url.Parse(c.DatabaseDSN)
	if err != nil {
		return "SOURCE_RENEW_TARGET_MISMATCH", err
	}
	code := "SOURCE_RENEW_TRANSACTION_FAILED"
	err = coreTransaction(db, func(tx *gorm.DB) error {
		if err := tx.Exec("SELECT pg_advisory_xact_lock(?)", postgresMigrationLock).Error; err != nil {
			return err
		}
		var correctTarget bool
		if err := tx.Raw("SELECT current_database() = ? AND current_schema() = 'public'", strings.TrimPrefix(target.Path, "/")).Scan(&correctTarget).Error; err != nil || !correctTarget {
			code = "SOURCE_RENEW_TARGET_MISMATCH"
			return errors.New("unexpected database or schema")
		}
		if err := tx.Exec("SET LOCAL search_path = public").Error; err != nil {
			return err
		}
		if err := checkBindingEnrollment(c, tx); err != nil {
			code = "SOURCE_RENEW_SCHEMA_REQUIRES_REVIEW"
			return err
		}
		if err := checkHASchema(tx); err != nil {
			code = "SOURCE_RENEW_SCHEMA_REQUIRES_REVIEW"
			return err
		}
		if err := lock(tx).First(&SchemaMigration{}, "version = ?", CurrentSchemaVersion).Error; err != nil {
			return err
		}
		var current HAContract
		if err := lock(tx).First(&current, "id = ?", "core").Error; err != nil {
			return err
		}
		if c.UACDomainAccountMapping {
			if err := validateStoredUACDomainAccountKeys(tx, keys); err != nil {
				code = "SOURCE_RENEW_CONFIG_INVALID"
				return err
			}
		}
		var reviewPrior HAContract
		if current != next && (reviewOnly || current != prior) && allowReview {
			reviewPrior, err = approvedReviewEnrollmentContract(c, next, previous, vault, keys, auditKeys)
			if err != nil {
				code = "SOURCE_RENEW_CONFIG_INVALID"
				return err
			}
		}
		if !acceptedSITSourcePredecessor(current, prior, next, reviewPrior, reviewOnly) {
			code = "SOURCE_RENEW_CONTRACT_MISMATCH"
			return errors.New("unexpected source contract")
		}
		if c.PortableReviewSessions {
			installed, err := taskWorkspaceMigrationStatus(tx, &reviewSessionGrant{}, reviewSessionSchema, validateReviewSessionSchema)
			if err != nil || !installed {
				code = "SOURCE_RENEW_SCHEMA_REQUIRES_REVIEW"
				return errors.New("portable review schema is not enrolled")
			}
		}
		if brandAdmin != "" {
			if err := initializeSITReleaseBrands(tx, brandAdmin, current == next); err != nil {
				code = "SIT_BRAND_INITIALIZATION_FAILED"
				var api *APIError
				if errors.As(err, &api) {
					code = api.Code
				}
				return err
			}
		}
		if current == next {
			code = "SOURCE_ALREADY_RENEWED"
			return nil
		}

		if err := persistSITSourceRenewal(tx, current, next, previous); err != nil {
			return err
		}
		code = "SOURCE_RENEWED"
		return nil
	})
	if err != nil && (code == "SOURCE_RENEWED" || code == "SOURCE_ALREADY_RENEWED") {
		code = "SOURCE_RENEW_COMMIT_UNCONFIRMED"
	}
	return code, err
}

func persistSITSourceRenewal(tx *gorm.DB, current, next HAContract, previous string) error {
	change := tx.Model(&current).Where("source_version = ? AND config_digest = ?", current.SourceVersion, current.ConfigDigest).
		Updates(map[string]any{"source_version": next.SourceVersion, "config_digest": next.ConfigDigest})
	if change.Error != nil || change.RowsAffected != 1 {
		return errors.New("source contract update failed")
	}
	return audit(tx, Principal{Kind: "service", Subject: "bee-sit-release"}, "deployment.source.renew", "", "", "success",
		map[string]any{"prior_source_version": previous, "source_version": next.SourceVersion})
}

func acceptedSITSourcePredecessor(current, sourceOnly, next, reviewPrior HAContract, base bool) bool {
	return current == next || (!base && current == sourceOnly) ||
		(reviewPrior.ID == "core" && current == reviewPrior)
}
