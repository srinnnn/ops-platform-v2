package core

import (
	"errors"
	"net/url"
	"regexp"
	"strings"

	"gorm.io/gorm"
)

type FirstAdminEnrollment struct {
	PriorSource, EmployeeID, Account, Name string
}

var fullGitSHA = regexp.MustCompile("^[0-9a-f]{40}$")
var firstAdminEmployeeID = regexp.MustCompile("^jm[0-9]{6}$")

// EnrollFirstSITAdmin provisions one explicitly named employee in an existing,
// employee-empty SIT installation. Only the verified login callback writes sub.
func EnrollFirstSITAdmin(c Config, db *gorm.DB, vault SecretStore, r FirstAdminEnrollment) (string, error) {
	if c.HA == nil || c.HA.Replicas != 1 || (c.SharedWorkload != nil && c.SharedWorkload.VerifierRef != "") || c.HA.DeploymentEnvironment != "sit" || c.HA.ClusterID != "rsc-1zu-ops-core-sit" ||
		!c.UACDomainAccountMapping || c.DatabaseDriver != "postgres" || db.Dialector.Name() != "postgres" ||
		!fullGitSHA.MatchString(r.PriorSource) || r.PriorSource == c.HA.SourceVersion ||
		!firstAdminEmployeeID.MatchString(r.EmployeeID) || r.Account != r.EmployeeID || !checkName(r.Name) {
		return "FIRST_ADMIN_REQUEST_INVALID", errors.New("invalid enrollment request")
	}
	c = c.withDefaults()
	keys, err := loadUACDomainAccountKeys(c, vault)
	if err != nil {
		return "FIRST_ADMIN_CONFIG_INVALID", err
	}
	cursorKeys, err := configuredAuditCursorKeys(c, vault, keys)
	if err != nil {
		return "FIRST_ADMIN_CONFIG_INVALID", err
	}
	next, err := expectedHAContract(c, vault, keys, cursorKeys)
	if err != nil {
		return "FIRST_ADMIN_CONFIG_INVALID", err
	}
	// Require the full enrolled contract to differ only in the source build.
	prev := contractAtSource(c, next, r.PriorSource, keys, cursorKeys)
	target, err := url.Parse(c.DatabaseDSN)
	if err != nil {
		return "FIRST_ADMIN_TARGET_MISMATCH", err
	}
	app := App{Config: c, uacDomainAccountKeys: keys}
	code := "FIRST_ADMIN_TRANSACTION_FAILED"
	err = coreTransaction(db, func(tx *gorm.DB) error {
		if err := tx.Exec("SELECT pg_advisory_xact_lock(?)", postgresMigrationLock).Error; err != nil {
			return err
		}
		var matches bool
		if err := tx.Raw("SELECT current_database() = ? AND current_schema() = 'public'", strings.TrimPrefix(target.Path, "/")).Scan(&matches).Error; err != nil || !matches {
			code = "FIRST_ADMIN_TARGET_MISMATCH"
			return errors.New("unexpected database or schema")
		}
		if err := tx.Exec("SET LOCAL search_path = public").Error; err != nil {
			return err
		}
		if err := checkHASchema(tx); err != nil {
			code = "FIRST_ADMIN_SCHEMA_REQUIRES_REVIEW"
			return err
		}
		if err := lock(tx).First(&SchemaMigration{}, "version = ?", CurrentSchemaVersion).Error; err != nil {
			return err
		}
		var stored HAContract
		if err := lock(tx).First(&stored, "id = ?", "core").Error; err != nil {
			return err
		}
		var gate BootstrapGate
		if err := lock(tx).First(&gate, "id = ?", bootstrapGateID).Error; err != nil {
			return err
		}
		if stored == next && gate.Completed {
			var employee Employee
			var registration UACDomainAccount
			if err := tx.First(&employee, "id = ?", r.EmployeeID).Error; err != nil ||
				employee.Name != r.Name || employee.Status != "ACTIVE" || !employee.Superadmin {
				code = "FIRST_ADMIN_EXISTING_STATE_REQUIRES_REVIEW"
				return errors.New("different employee state")
			}
			if err := tx.First(&registration, "employee_id = ?", r.EmployeeID).Error; err != nil ||
				registration.RegistrationID == "" || registration.KeyVersion != c.UACDomainAccountActiveKey ||
				registration.KeyFingerprint != textHash(string(keys[registration.KeyVersion])) ||
				registration.AccountKey != app.uacDomainAccountKey(registration.KeyVersion, r.Account) {
				code = "FIRST_ADMIN_EXISTING_STATE_REQUIRES_REVIEW"
				return errors.New("different registration")
			}
			code = "FIRST_ADMIN_ALREADY_ENROLLED"
			return nil
		}
		if stored != prev {
			code = "FIRST_ADMIN_CONTRACT_MISMATCH"
			return errors.New("unapproved deployment contract")
		}
		if err := claimBootstrapGate(tx); err != nil {
			code = "FIRST_ADMIN_EXISTING_STATE_REQUIRES_REVIEW"
			return err
		}
		for _, model := range []any{&Employee{}, &UACDomainAccount{}, &IdentityMapping{}} {
			var count int64
			if err := tx.Model(model).Count(&count).Error; err != nil {
				return err
			}
			if count != 0 {
				code = "FIRST_ADMIN_EXISTING_STATE_REQUIRES_REVIEW"
				return errors.New("existing identities require review")
			}
		}
		employee := Employee{ID: r.EmployeeID, Name: r.Name, Superadmin: true, Status: "ACTIVE", Revision: 1}
		if err := tx.Create(&employee).Error; err != nil {
			return err
		}
		registration := app.newDomainRegistration(r.EmployeeID, r.Account)
		if err := tx.Create(&registration).Error; err != nil {
			return err
		}
		if err := app.saveLoginDisplay(tx, employee.ID, loginDisplay{WorkID: r.Account}, false); err != nil {
			return err
		}
		if err := audit(tx, Principal{Kind: "service", Subject: "bee-sit-bootstrap"}, "identity.first_admin.enroll", "", "", "success",
			map[string]any{"employee_id": employee.ID, "registration_id": registration.RegistrationID, "source_version": next.SourceVersion}); err != nil {
			return err
		}
		if err := tx.Model(&stored).Updates(map[string]any{"source_version": next.SourceVersion, "config_digest": next.ConfigDigest}).Error; err != nil {
			return err
		}
		code = "FIRST_ADMIN_ENROLLED"
		return nil
	})
	if err != nil && (code == "FIRST_ADMIN_ENROLLED" || code == "FIRST_ADMIN_ALREADY_ENROLLED") {
		code = "FIRST_ADMIN_COMMIT_UNCONFIRMED"
	}
	return code, err
}
