package core

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/srinnnn/ops-core/internal/logging"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

const uacDomainAccountUniqueIndex = "ux_uac_domain_account_key"

var windowsOperatorID = regexp.MustCompile(`^windows-sid:S-1-5-21(-[0-9]{1,10}){3}-[1-9][0-9]{3,9}$`)
var linuxOperatorID = regexp.MustCompile(`^linux-uid:[0-9a-f]{64}:[1-9][0-9]{0,9}$`)

type UACDomainAccount struct {
	EmployeeID     string `gorm:"primaryKey;size:128;not null"`
	AccountKey     string `gorm:"size:64;not null;uniqueIndex:ux_uac_domain_account_key"`
	KeyVersion     string `gorm:"size:32;not null"`
	KeyFingerprint string `gorm:"size:64;not null"`
	RegistrationID string `gorm:"size:32;not null"`
}

func migrateUACDomainAccounts(db *gorm.DB) error {
	return db.Transaction(func(tx *gorm.DB) error {
		if err := tx.Migrator().CreateTable(&UACDomainAccount{}); err != nil {
			return err
		}
		if err := validateUACDomainAccountSchema(tx); err != nil {
			return err
		}
		return tx.Create(&SchemaMigration{Version: uacDomainAccountSchemaVersion, AppliedAt: now()}).Error
	})
}

func validateUACDomainAccountSchema(db *gorm.DB) error {
	columns, err := db.Migrator().ColumnTypes(&UACDomainAccount{})
	if err != nil {
		return err
	}
	var primary []string
	required := map[string]bool{"account_key": false, "key_version": false, "key_fingerprint": false, "registration_id": false}
	for _, col := range columns {
		if yes, known := col.PrimaryKey(); known && yes {
			primary = append(primary, col.Name())
		}
		if _, tracked := required[col.Name()]; tracked {
			nullable, known := col.Nullable()
			required[col.Name()] = known && !nullable
		}
	}
	if db.Dialector.Name() == "sqlite" {
		primary = nil
		if err := db.Raw("SELECT name FROM pragma_table_info('uac_domain_accounts') WHERE pk > 0").Scan(&primary).Error; err != nil {
			return err
		}
	}
	if len(primary) != 1 || primary[0] != "employee_id" || !required["account_key"] || !required["key_version"] || !required["key_fingerprint"] || !required["registration_id"] {
		return errors.New("SCHEMA_INCOMPLETE")
	}
	return validateFullColumnUniqueKey(db, "uac_domain_accounts", uacDomainAccountUniqueIndex, "account_key")
}

func validUACDomainAccount(account string) bool {
	return account != "" && len(account) <= 256 && utf8.ValidString(account) &&
		strings.TrimSpace(account) == account && strings.IndexFunc(account, unicode.IsControl) < 0
}

func (c Config) validateUACDomainAccountKeys() error {
	if !c.UACDomainAccountMapping {
		return nil
	}
	for identity, employeeID := range c.UACDomainAccountOperators {
		if (!windowsOperatorID.MatchString(identity) && !linuxOperatorID.MatchString(identity)) || !validID(employeeID) {
			return errors.New("UAC_DOMAIN_ACCOUNT_OPERATOR_CONFIGURATION_INVALID")
		}
	}
	if c.UACDomainAccountKeyRefs[c.UACDomainAccountActiveKey] == "" || len(c.UACDomainAccountKeyRefs) > 8 {
		return errors.New("UAC_DOMAIN_ACCOUNT_KEY_CONFIGURATION_INVALID")
	}
	for version, ref := range c.UACDomainAccountKeyRefs {
		if !validID(version) || len(version) > 32 || !validID(ref) || ref == c.ClientSecretRef || ref == c.DatabaseSecretRef ||
			strings.HasPrefix(ref, "oauth-") || strings.HasPrefix(ref, "session-") ||
			(c.HA != nil && (ref == c.HA.SigningSecretRef || ref == c.HA.EncryptionSecretRef)) {
			return errors.New("UAC_DOMAIN_ACCOUNT_KEY_CONFIGURATION_INVALID")
		}
	}
	return nil
}

func loadUACDomainAccountKeys(c Config, vault SecretStore) (map[string][]byte, error) {
	if !c.UACDomainAccountMapping {
		return nil, nil
	}
	if err := c.validateUACDomainAccountKeys(); err != nil {
		return nil, err
	}
	if vault == nil {
		return nil, fail("SECRET_UNAVAILABLE", 503)
	}
	keys := make(map[string][]byte, len(c.UACDomainAccountKeyRefs))
	for version, ref := range c.UACDomainAccountKeyRefs {
		raw, err := vault.Get(ref)
		if err != nil {
			return nil, fail("SECRET_UNAVAILABLE", 503)
		}
		key, err := base64.StdEncoding.Strict().DecodeString(raw)
		if err != nil || len(key) != 32 {
			return nil, errors.New("UAC_DOMAIN_ACCOUNT_KEY_INVALID")
		}
		for _, existing := range keys {
			if hmac.Equal(key, existing) {
				return nil, errors.New("UAC_DOMAIN_ACCOUNT_KEY_REUSED")
			}
		}
		keys[version] = key
	}
	return keys, nil
}

func validateStoredUACDomainAccountKeys(db *gorm.DB, keys map[string][]byte) error {
	var stored []UACDomainAccount
	if err := db.Model(&UACDomainAccount{}).Distinct("key_version", "key_fingerprint").Find(&stored).Error; err != nil {
		return err
	}
	for _, entry := range stored {
		key, ok := keys[entry.KeyVersion]
		if !ok || entry.KeyFingerprint != textHash(string(key)) {
			return errors.New("UAC_DOMAIN_ACCOUNT_KEY_MISMATCH")
		}
	}
	return nil
}

func (a *App) uacDomainAccountKey(version, account string) string {
	message, _ := json.Marshal([]string{"ops-core:uac-domain-account:hmac-sha256:v1", version, a.Config.Issuer, a.Config.ClientID, account})
	mac := hmac.New(sha256.New, a.uacDomainAccountKeys[version])
	_, _ = mac.Write(message) // hash.Hash.Write never returns an error.
	return hex.EncodeToString(mac.Sum(nil))
}

func (a *App) uacDomainAccountLookups(account string) []string {
	keys := make([]string, 0, len(a.uacDomainAccountKeys))
	for version := range a.uacDomainAccountKeys {
		keys = append(keys, a.uacDomainAccountKey(version, account))
	}
	return keys
}

func (a *App) newDomainRegistration(employeeID, account string) UACDomainAccount {
	active := a.Config.UACDomainAccountActiveKey
	return UACDomainAccount{EmployeeID: employeeID, AccountKey: a.uacDomainAccountKey(active, account),
		RegistrationID: newID(), KeyVersion: active, KeyFingerprint: textHash(string(a.uacDomainAccountKeys[active]))}
}

// uacOperator verifies the process identity against the enrolled HA config.
func (a *App) uacOperator() (string, error) {
	if a.haConfigDigest == "" {
		return "", fail("HA_CONFIGURATION_REQUIRED", 503)
	}
	return UACRegistrationOperator()
}

func (a *App) uacOperatorTransaction(operator string, action func(*gorm.DB, string) error) error {
	active := a.Config.UACDomainAccountActiveKey
	if !a.Config.UACDomainAccountMapping || len(a.uacDomainAccountKeys[active]) == 0 {
		return fail("OIDC_CONFIGURATION_REQUIRED", 503)
	}
	actorID, approved := a.Config.UACDomainAccountOperators[operator]
	if !approved {
		return fail("PERMISSION_DENIED", 403)
	}
	return coreTransaction(a.DB, func(tx *gorm.DB) error {
		// HA commands and HA renewal serialize on the same ledger row.
		version := uacDomainAccountSchemaVersion
		if a.Config.HA != nil {
			version = CurrentSchemaVersion
		}
		if err := lock(tx).First(&SchemaMigration{}, "version = ?", version).Error; err != nil {
			return err
		}
		if a.Config.HA != nil {
			var contract HAContract
			if err := tx.First(&contract, "id = ?", "core").Error; err != nil {
				return err
			}
			if contract.ConfigDigest != a.haConfigDigest {
				return fail("HA_CONTRACT_MISMATCH", 503)
			}
		}
		if err := validateStoredUACDomainAccountKeys(tx, a.uacDomainAccountKeys); err != nil {
			return err
		}
		var actor Employee
		if err := authorizationLookup(lock(tx).First(&actor, "id = ?", actorID).Error, "PERMISSION_DENIED", 403); err != nil {
			return err
		}
		if actor.Status != "ACTIVE" {
			return fail("PERMISSION_DENIED", 403)
		}
		return action(tx, actor.ID)
	})
}

// RegisterUACDomainAccount returns the version of an authorized registration.
func (a *App) RegisterUACDomainAccount(employeeID, account string) (string, error) {
	operator, err := a.uacOperator()
	if err != nil {
		return "", err
	}
	return a.registerUACDomainAccount(employeeID, account, operator)
}

func (a *App) registerUACDomainAccount(employeeID, account, operator string) (string, error) {
	if !validID(employeeID) || !validUACDomainAccount(account) {
		return "", fail("VALIDATION_ERROR", 422)
	}
	var version string
	err := a.uacOperatorTransaction(operator, func(tx *gorm.DB, actorID string) error {
		var err error
		version, err = a.saveEmployeeLogin(tx, Principal{Kind: "employee", EmployeeID: actorID}, employeeID, account, operator, "")
		return err
	})
	if err != nil {
		return "", err
	}
	return version, nil
}

// registerEmployeeLogin uses the authenticated employee session. CLI operator
// admission remains independent and is checked before the shared write.
func (a *App) registerEmployeeLogin(tx *gorm.DB, p Principal, employeeID, account, reason string) (string, error) {
	if err := requireAdmin(lock(tx), p); err != nil {
		return "", err
	}
	if !validID(employeeID) || !validUACDomainAccount(account) {
		return "", fail("VALIDATION_ERROR", 422)
	}
	if !a.Config.UACDomainAccountMapping || len(a.uacDomainAccountKeys[a.Config.UACDomainAccountActiveKey]) == 0 {
		return "", fail("OIDC_CONFIGURATION_REQUIRED", 503)
	}
	// Receipt-backed management writes may already hold employee locks.
	// Pin the contract itself rather than waiting on the CLI's migration
	// ledger lock while holding those employee locks.
	if a.Config.HA != nil {
		var contract HAContract
		if err := tx.Clauses(clause.Locking{Strength: "SHARE"}).First(&contract, "id = ?", "core").Error; err != nil {
			return "", err
		}
		if a.haConfigDigest == "" || contract.ConfigDigest != a.haConfigDigest {
			return "", fail("HA_CONTRACT_MISMATCH", 503)
		}
	}
	if err := validateStoredUACDomainAccountKeys(tx, a.uacDomainAccountKeys); err != nil {
		return "", err
	}
	return a.saveEmployeeLogin(tx, p, employeeID, account, "", reason)
}

func (a *App) saveEmployeeLogin(tx *gorm.DB, p Principal, employeeID, account, operator, reason string) (string, error) {
	lookup := a.uacDomainAccountLookups(account)
	var employee Employee
	if err := authorizationLookup(lock(tx).First(&employee, "id = ?", employeeID).Error, "RESOURCE_NOT_FOUND", 404); err != nil {
		return "", err
	}
	if employee.Status != "ACTIVE" {
		return "", fail("EMPLOYEE_DISABLED", 403)
	}
	var registered UACDomainAccount
	err := tx.First(&registered, "employee_id = ?", employee.ID).Error
	if err == nil {
		if contains(lookup, registered.AccountKey) {
			return registered.RegistrationID, a.saveLoginDisplay(tx, employee.ID, loginDisplay{WorkID: account}, true)
		}
		return "", fail("REVISION_CONFLICT", 409)
	}
	if !errors.Is(err, gorm.ErrRecordNotFound) {
		return "", err
	}
	if err := requireUnboundUACEmployee(tx, employee.ID); err != nil {
		return "", err
	}
	// Retained key versions continue to reserve their accounts after rotation.
	if err := tx.Select("employee_id").First(&registered, "account_key IN ?", lookup).Error; err == nil {
		return "", fail("REVISION_CONFLICT", 409)
	} else if !errors.Is(err, gorm.ErrRecordNotFound) {
		return "", err
	}
	entry := a.newDomainRegistration(employee.ID, account)
	if err := tx.Create(&entry).Error; err != nil {
		if errors.Is(err, gorm.ErrDuplicatedKey) {
			return "", fail("REVISION_CONFLICT", 409)
		}
		return "", err
	}
	if err := a.saveLoginDisplay(tx, employee.ID, loginDisplay{WorkID: account}, false); err != nil {
		return "", err
	}

	details := map[string]any{"employee_id": employee.ID, "registration_id": entry.RegistrationID}
	if operator != "" {
		details["operator_identity"] = operator
	}
	if reason != "" {
		details["reason"] = reason
	}
	if err := audit(tx, p, "identity.domain_account.register", "", "", "success", details); err != nil {
		return "", err
	}
	return entry.RegistrationID, nil
}

const employeeLoginStatusSQL = `CASE
        WHEN EXISTS (SELECT 1 FROM identity_mappings WHERE employee_id = employees.id) THEN 'BOUND'
        WHEN EXISTS (SELECT 1 FROM uac_domain_accounts WHERE employee_id = employees.id) THEN 'PENDING'
        ELSE 'UNREGISTERED' END AS status`

// Device binding only needs the status, never the employee's login identifiers.
func employeeLoginStatus(tx *gorm.DB, employeeID string) (string, error) {
	var result struct{ Status string }
	err := tx.Model(&Employee{}).Select(employeeLoginStatusSQL).Where("employees.id = ?", employeeID).Take(&result).Error
	return result.Status, authorizationLookup(err, "RESOURCE_NOT_FOUND", 404)
}

func requireUnboundUACEmployee(tx *gorm.DB, employeeID string) error {
	err := tx.Select("id").First(&IdentityMapping{}, "employee_id = ?", employeeID).Error
	if err == nil {
		return fail("REVISION_CONFLICT", 409)
	}
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil
	}
	return err
}

// UACDomainAccountRegistration reads the current version without exposing the
// account or its digest, including after an uncertain command outcome.
func (a *App) UACDomainAccountRegistration(employeeID string) (string, error) {
	operator, err := a.uacOperator()
	if err != nil {
		return "", err
	}
	if !validID(employeeID) {
		return "", fail("VALIDATION_ERROR", 422)
	}
	var entry UACDomainAccount
	err = a.uacOperatorTransaction(operator, func(tx *gorm.DB, _ string) error {
		return authorizationLookup(tx.Select("registration_id").First(&entry, "employee_id = ?", employeeID).Error, "RESOURCE_NOT_FOUND", 404)
	})
	return entry.RegistrationID, err
}

// RevokeUACDomainAccount releases a specific registration before first binding.
func (a *App) RevokeUACDomainAccount(employeeID, version, reason string) error {
	operator, err := a.uacOperator()
	if err != nil {
		return err
	}
	return a.revokeUACDomainAccount(employeeID, version, reason, operator)
}

func (a *App) revokeUACDomainAccount(employeeID, version, reason, operator string) error {
	if !validID(employeeID) || len(version) != 32 || strings.Trim(version, "0123456789abcdef") != "" {
		return fail("VALIDATION_ERROR", 422)
	}
	switch reason {
	case "INCORRECT_ACCOUNT", "ACCOUNT_OWNERSHIP_CHANGED", "REGISTRATION_WITHDRAWN":
	default:
		return fail("VALIDATION_ERROR", 422)
	}
	return a.uacOperatorTransaction(operator, func(tx *gorm.DB, actorID string) error {
		var employee Employee
		if err := authorizationLookup(lock(tx).First(&employee, "id = ?", employeeID).Error, "RESOURCE_NOT_FOUND", 404); err != nil {
			return err
		}
		var entry UACDomainAccount
		if err := authorizationLookup(tx.First(&entry, "employee_id = ?", employee.ID).Error, "RESOURCE_NOT_FOUND", 404); err != nil {
			return err
		}
		if entry.RegistrationID != version {
			return fail("REVISION_CONFLICT", 409)
		}
		if err := requireUnboundUACEmployee(tx, employee.ID); err != nil {
			return err
		}
		result := tx.Delete(&UACDomainAccount{}, "employee_id = ? AND registration_id = ?", employee.ID, version)
		if result.Error != nil {
			return result.Error
		}
		if result.RowsAffected != 1 {
			return fail("REVISION_CONFLICT", 409)
		}
		if err := tx.Delete(&HASecret{}, "ref = ?", loginDisplayRef(employee.ID)).Error; err != nil {
			return err
		}
		return audit(tx, Principal{Kind: "employee", EmployeeID: actorID}, "identity.domain_account.revoke", "", "", "success",
			map[string]any{"employee_id": employee.ID, "operator_identity": operator, "registration_id": version, "key_version": entry.KeyVersion, "reason": reason})
	})
}

func (a *App) matchUACDomainAccount(db *gorm.DB, identity oidcIdentity, profile map[string]any, diag *logging.LoginDetail, matchMethod *string) (Employee, error) {
	var employee Employee
	notProvisioned := fail("EMPLOYEE_NOT_PROVISIONED", 403)
	account := identity.PreferredUsername
	if !a.Config.UACDomainAccountMapping || len(a.uacDomainAccountKeys) == 0 {
		diag.Reason = "mapping_disabled"
		return employee, notProvisioned
	}
	if !validUACDomainAccount(account) {
		diag.Reason = "username_invalid"
		return employee, notProvisioned
	}
	if value, present := profile["preferred_username"]; present {
		userinfoAccount, ok := value.(string)
		if !ok || userinfoAccount != account {
			diag.Reason = "username_mismatch"
			return employee, notProvisioned
		}
	}

	keys := a.uacDomainAccountLookups(account)
	subjectKey := IdentityKey(a.Config.Issuer, identity.Subject)
	err := coreTransaction(db, func(tx *gorm.DB) error {
		if err := validateStoredUACDomainAccountKeys(tx, a.uacDomainAccountKeys); err != nil {
			return err
		}
		var registrations []UACDomainAccount
		if err := tx.Where("account_key IN ?", keys).Limit(2).Find(&registrations).Error; err != nil {
			return err
		}
		if len(registrations) == 0 {
			diag.Reason = "registration_missing"
			return notProvisioned
		}
		if len(registrations) != 1 {
			diag.Reason = "registration_ambiguous"
			return fail("DEPENDENCY_UNAVAILABLE", 503)
		}
		registered := registrations[0]
		if err := lock(tx).First(&employee, "id = ?", registered.EmployeeID).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				diag.Reason = "employee_missing"
			}
			return authorizationLookup(err, "EMPLOYEE_NOT_PROVISIONED", 403)
		}
		if employee.Status != "ACTIVE" {
			diag.Reason = "employee_inactive"
			return notProvisioned
		}
		// The locator predates the employee lock. A revoke or re-registration
		// that won that lock invalidates this attempt, even for the same account.
		var current UACDomainAccount
		if err := tx.Select("registration_id", "account_key").First(&current, "employee_id = ?", employee.ID).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				diag.Reason = "registration_changed"
			}
			return authorizationLookup(err, "EMPLOYEE_NOT_PROVISIONED", 403)
		}
		if current.RegistrationID == "" || current.RegistrationID != registered.RegistrationID || current.AccountKey != registered.AccountKey {
			diag.Reason = "registration_changed"
			return notProvisioned
		}
		var mapping IdentityMapping
		err := tx.First(&mapping, "subject_key = ?", subjectKey).Error
		if err == nil {
			if mapping.EmployeeID == employee.ID {
				*matchMethod = "issuer_sub"
				return nil
			}
			diag.Reason = "identity_conflict"
			return notProvisioned
		}
		if !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}
		err = tx.Select("id").First(&mapping, "employee_id = ?", employee.ID).Error
		if err == nil {
			diag.Reason = "identity_conflict"
			return notProvisioned
		}
		if !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}
		mapping = IdentityMapping{ID: newID(), SubjectKey: subjectKey, EmployeeID: employee.ID, Revision: 1}
		if err := tx.Create(&mapping).Error; err != nil {
			if errors.Is(err, gorm.ErrDuplicatedKey) {
				diag.Reason = "identity_conflict"
				return notProvisioned
			}
			return err
		}
		*matchMethod = "preferred_username"
		return audit(tx, Principal{Kind: "employee", EmployeeID: employee.ID}, "identity.mapping.bind_uac_domain_account", "", "", "success", map[string]any{"employee_id": employee.ID, "registration_id": registered.RegistrationID})
	})
	return employee, err
}
