package core

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"io"
	"net/url"
	"regexp"
	"strings"
	"time"

	mysqldriver "github.com/go-sql-driver/mysql"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

// HA is opt-in; the approved deployment contract must be initialized separately.
// Neither startup nor request handling enrolls a node or changes this record.
type HAConfig struct {
	// Empty retains the original two-replica contract and its JSON digest.
	// SIT supports one replica or two replicas backed by shared file storage.
	DeploymentEnvironment       string `json:"deployment_environment,omitempty"`
	Replicas                    int    `json:"replicas"`
	ClusterID                   string `json:"cluster_id"`
	ConfigVersion               string `json:"config_version"`
	SourceVersion               string `json:"source_version"`
	SigningSecretRef            string `json:"signing_secret_ref"`
	EncryptionSecretRef         string `json:"encryption_secret_ref"`
	SharedStorageID             string `json:"shared_storage_id"`
	ExpectedDatabaseFingerprint string `json:"expected_database_fingerprint"`
}

func (c Config) validateHATopology() error {
	h := c.HA
	if h == nil {
		return nil
	}
	valid := false
	switch h.DeploymentEnvironment {
	case "", "production":
		valid = h.Replicas == 2
	case "sit":
		valid = c.validSITReplicaCount() && (c.Logging == nil || c.Logging.Env == "sit")
	}
	if !valid {
		return errors.New("HA_CONFIGURATION_REQUIRED")
	}
	return nil
}

func (c Config) validSITReplicaCount() bool {
	if c.HA.Replicas == 1 {
		return true
	}
	return c.HA.Replicas == 2 && c.SharedNASRoot != "" &&
		(basePlatformDelivery || (c.SharedWorkload != nil && c.SharedWorkload.VerifierRef != ""))
}

type HAContract struct {
	ID                    string `gorm:"primaryKey;size:32"`
	ClusterID             string `gorm:"size:128"`
	ConfigDigest          string `gorm:"size:64"`
	DatabaseFingerprint   string `gorm:"size:64"`
	SourceVersion         string `gorm:"size:64"`
	SchemaVersion         string `gorm:"size:64"`
	SigningFingerprint    string `gorm:"size:64"`
	EncryptionFingerprint string `gorm:"size:64"`
}

type HASecret struct {
	Ref        string `gorm:"primaryKey;size:128"`
	Ciphertext string `gorm:"type:text"`
}

// DatabaseFingerprint pins a nonsecret canonical connection configuration. It
// detects a different target/configuration; it cannot attest physical topology
// when an administrator deliberately clones both database and enrollment row.
func DatabaseFingerprint(c Config) (string, error) {
	var canonical string
	switch c.DatabaseDriver {
	case "mysql":
		d, err := mysqldriver.ParseDSN(c.DatabaseDSN)
		if err != nil || d.Passwd != "" || d.DBName == "" {
			return "", errors.New("HA_DATABASE_CONFIGURATION_INVALID")
		}
		canonical = d.FormatDSN()
	case "postgres":
		u, err := url.Parse(c.DatabaseDSN)
		if err != nil || (u.Scheme != "postgres" && u.Scheme != "postgresql") || u.User == nil || u.Host == "" || u.Path == "" {
			return "", errors.New("HA_DATABASE_CONFIGURATION_INVALID")
		}
		if _, ok := u.User.Password(); ok {
			return "", errors.New("HA_DATABASE_CONFIGURATION_INVALID")
		}
		q, err := url.ParseQuery(u.RawQuery)
		if err != nil {
			return "", errors.New("HA_DATABASE_CONFIGURATION_INVALID")
		}
		for k, values := range q {
			if !contains([]string{"sslmode", "connect_timeout", "application_name"}, k) || len(values) != 1 {
				return "", errors.New("HA_DATABASE_CONFIGURATION_INVALID")
			}
		}
		u.Scheme = "postgres"
		u.RawQuery = q.Encode()
		canonical = u.String()
	case "sqlite":
		if c.Mode != "test" {
			return "", errors.New("HA_DATABASE_CONFIGURATION_INVALID")
		}
		canonical = c.DatabaseDSN
	default:
		return "", errors.New("HA_DATABASE_CONFIGURATION_INVALID")
	}
	return digest([]string{c.DatabaseDriver, canonical}), nil
}

func haKeys(c Config, v SecretStore) ([]byte, []byte, error) {
	if c.HA == nil || v == nil {
		return nil, nil, errors.New("HA_CONFIGURATION_REQUIRED")
	}
	get := func(ref string) ([]byte, error) {
		if ref == "" || strings.HasPrefix(ref, "oauth-") || strings.HasPrefix(ref, "session-") {
			return nil, errors.New("HA_KEY_REFERENCE_INVALID")
		}
		raw, err := v.Get(ref)
		if err != nil {
			return nil, fail("SECRET_UNAVAILABLE", 503)
		}
		key, err := base64.StdEncoding.DecodeString(raw)
		if err != nil || len(key) != 32 {
			return nil, errors.New("HA_KEY_INVALID")
		}
		return key, nil
	}
	sign, err := get(c.HA.SigningSecretRef)
	if err != nil {
		return nil, nil, err
	}
	enc, err := get(c.HA.EncryptionSecretRef)
	if err != nil {
		return nil, nil, err
	}
	if textHash(string(sign)) == textHash(string(enc)) {
		return nil, nil, errors.New("HA_KEYS_MUST_BE_DISTINCT")
	}
	return sign, enc, nil
}

// ExpectedHAContract exports only hashes/nonsecret identity for explicit review.
func ExpectedHAContract(c Config, v SecretStore) (HAContract, error) {
	keys, err := loadUACDomainAccountKeys(c, v)
	if err != nil {
		return HAContract{}, err
	}
	auditKeys, err := configuredAuditCursorKeys(c, v, keys)
	if err != nil {
		return HAContract{}, err
	}
	return expectedHAContract(c, v, keys, auditKeys)
}

func expectedHAContract(c Config, v SecretStore, keys, auditKeys map[string][]byte) (HAContract, error) {
	var row HAContract
	c = c.withDefaults()
	if err := c.validate(); err != nil {
		return row, err
	}
	h := c.HA
	if h == nil || !validID(h.ClusterID) || !validID(h.ConfigVersion) || !validID(h.SharedStorageID) || h.SourceVersion == "" || len(h.SourceVersion) > 64 || h.ExpectedDatabaseFingerprint == "" {
		return row, errors.New("HA_CONFIGURATION_REQUIRED")
	}
	if c.Mode == "production" && (h.SourceVersion == "unversioned" || c.EnableLocal || c.StorageRoot == "") {
		return row, errors.New("HA_PRODUCTION_CONFIGURATION_INVALID")
	}
	if h.SourceVersion != RuntimeSourceVersion {
		return row, errors.New("HA_SOURCE_VERSION_MISMATCH")
	}
	actual, err := DatabaseFingerprint(c)
	if err != nil {
		return row, err
	}
	if actual != h.ExpectedDatabaseFingerprint {
		return row, errors.New("HA_DATABASE_IDENTITY_MISMATCH")
	}
	if strings.HasPrefix(c.ClientSecretRef, "oauth-") || strings.HasPrefix(c.ClientSecretRef, "session-") {
		return row, errors.New("HA_KEY_REFERENCE_INVALID")
	}
	sign, enc, err := haKeys(c, v)
	if err != nil {
		return row, err
	}
	row = HAContract{ID: "core", ClusterID: h.ClusterID, DatabaseFingerprint: actual, SourceVersion: h.SourceVersion, SchemaVersion: CurrentSchemaVersion, SigningFingerprint: textHash(string(sign)), EncryptionFingerprint: textHash(string(enc))}
	if c.SharedWorkload != nil {
		key, err := sharedSigningKey(v, c.SharedWorkload.SigningKeyRef)
		if err != nil {
			return HAContract{}, err
		}
		if hmac.Equal(key, sign) || hmac.Equal(key, enc) {
			return HAContract{}, errors.New("INVALID_SHARED_WORKLOAD_CONFIGURATION")
		}
		if c.SharedWorkload.VerifierRef == "" {
			// Preserve the registered fingerprint for configurations using the earlier adapter.
			row.SigningFingerprint = digest([]string{row.SigningFingerprint, textHash(string(key))})
		}
	}
	if c.FieldDictionary.postgresStore() {
		row.SchemaVersion = FieldDictionarySchemaVersion
	}
	row.ConfigDigest = haConfigDigest(c, row, keys, auditKeys)
	return withWorkloadConfigDigest(c, v, row)
}

// Source-only BEE renewal must recompute the previous full fingerprint
// with the same active workload secrets and the previous source version.
func withWorkloadConfigDigest(c Config, v SecretStore, row HAContract) (HAContract, error) {
	if c.SharedWorkload == nil || c.SharedWorkload.VerifierRef == "" {
		return row, nil
	}
	key, err := sharedSigningKey(v, c.SharedWorkload.SigningKeyRef)
	if err != nil {
		return HAContract{}, err
	}
	fingerprint, err := v.Get(c.SharedWorkload.VerifierRef)
	if err != nil || !validSHA256(fingerprint) {
		return HAContract{}, errors.New("WORKLOAD_VERIFIER_UNAVAILABLE")
	}
	row.ConfigDigest = digest([]string{row.ConfigDigest, digest([]string{textHash(string(key)), fingerprint})})
	grants, err := loadWorkspaceGrants(c.SharedWorkload, v, fingerprint)
	if err != nil {
		return HAContract{}, err
	}
	if workspaceVerifier := grants[legacyWorkspaceScope].verifier; workspaceVerifier != "" {
		row.ConfigDigest = digest([]string{row.ConfigDigest, workspaceVerifier})
	}
	if len(c.SharedWorkload.WorkspaceScopes) != 0 {
		fields := make([]string, 0, 1+5*len(c.SharedWorkload.WorkspaceScopes))
		fields = append(fields, row.ConfigDigest)
		for _, scope := range c.SharedWorkload.WorkspaceScopes {
			fields = append(fields, scope.ModuleID, scope.ApplicationID, scope.BrandID, scope.Report, grants[scope.scopeKey()].verifier)
		}
		row.ConfigDigest = digest(fields)
	}
	return row, nil
}

func haConfigDigest(c Config, row HAContract, keys, auditKeys map[string][]byte) string {
	// Config holds references, never key contents. All shared limits, issuer and
	// storage configuration are included; listen address/node ID are not in it.
	contract := []any{c, row.SourceVersion, row.SchemaVersion, row.SigningFingerprint, row.EncryptionFingerprint}
	if c.UACDomainAccountMapping {
		fingerprints := make(map[string]string, len(keys))
		for version, key := range keys {
			fingerprints[version] = textHash(string(key))
		}
		contract = append(contract, fingerprints)
	}
	if c.AuditDashboard != nil {
		contract = append(contract, auditCursorFingerprint(auditKeys))
	}
	return digest(contract)
}

func checkHASchema(db *gorm.DB) error {
	return checkHARequiredSchema(db, false)
}

func checkDeploymentSchema(c Config, db *gorm.DB, requireDictionary bool) error {
	if err := checkHARequiredSchema(db, requireDictionary); err != nil {
		return err
	}
	if c.EmployeeDeviceBindings {
		if err := db.Take(&SchemaMigration{}, "version = ?", employeeDeviceBindingSchema).Error; err != nil {
			return errors.New("EMPLOYEE_DEVICE_MIGRATION_REQUIRED")
		}
	}
	if !basePlatformDelivery || c.Mode != "production" {
		return nil
	}
	// checkHARequiredSchema already verifies the structure for each recorded migration.
	versions := []string{feedbackSchema, feedbackScopeSchema, workflowTemplateSchema}
	var count int64
	if err := db.Model(&SchemaMigration{}).Where("version IN ?", versions).Count(&count).Error; err != nil {
		return err
	}
	if count != int64(len(versions)) {
		return errors.New("BASE_PLATFORM_SCHEMA_NOT_READY")
	}
	return nil
}

func checkHARequiredSchema(db *gorm.DB, requireDictionary bool) error {
	var rows []SchemaMigration
	if err := db.Find(&rows).Error; err != nil {
		return err
	}
	if len(rows) < 8 || len(rows) > 25 {
		return errors.New("HA_SCHEMA_VERSION_MISMATCH")
	}
	old, ha, brand, upload, bootstrap, receipts, uac, current := false, false, false, false, false, false, false, false
	dictionary, grantValidity, brandConfirmation := false, false, false
	retention := false
	for _, row := range rows {
		switch row.Version {
		case storageRetentionSchema:
			retention = true
			if err := validateStorageRetentionSchema(db); err != nil {
				return err
			}
		case feishuIdentitySchema:
			if err := validateFeishuIdentitySchema(db); err != nil {
				return err
			}
		case employeeDeviceBindingSchema:
			if err := validateEmployeeDeviceBindingSchema(db); err != nil {
				return err
			}
		case executionDisplayNameSchema:
			if err := validateExecutionDisplayNameSchema(db); err != nil {
				return err
			}
		case taskNotificationRequestSchema:
			if err := validateTaskNotificationRequestSchema(db); err != nil {
				return err
			}
		case taskNotificationSchema:
			if err := validateTaskNotificationSchema(db); err != nil {
				return err
			}
		case "0001_core_go":
			old = true
		case haSchemaVersion:
			ha = true
		case brandSchemaVersion:
			brand = true
		case fileUploadSchemaVersion:
			upload = true
		case bootstrapSchemaVersion:
			bootstrap = true
		case receiptSchemaVersion:
			receipts = true
		case uacDomainAccountSchemaVersion:
			uac = true
		case CurrentSchemaVersion:
			current = true
		case bindingSchema:
			if err := validateTaskBindingSchema(db); err != nil {
				return err
			}
		case feedbackScopeSchema:
			if err := validateFeedbackScope(db); err != nil {
				return err
			}
			if err := db.Take(&SchemaMigration{}, "version = ?", feedbackSchema).Error; err != nil {
				return err
			}
		case feedbackSchema:
			if err := validateFeedbackSchema(db); err != nil {
				return err
			}
		case workspaceSchema:
			if err := validateTaskWorkspaceSchema(db); err != nil {
				return err
			}
		case scheduleSchema:
			if err := validateScheduleSchema(db); err != nil {
				return err
			}
		case reviewSessionSchema:
			if err := validateReviewSessionSchema(db); err != nil {
				return err
			}
		case brandConfirmationSchemaVersion:
			brandConfirmation = true
		case grantValiditySchemaVersion:
			grantValidity = true
		case workflowTemplateSchema:
			if err := validateWorkflowTemplateSchema(db); err != nil {
				return err
			}
		case workflowTemplatePresetSchema:
			if err := validateWorkflowTemplatePresetSchema(db); err != nil {
				return err
			}
		case FieldDictionarySchemaVersion:
			dictionary = true
		default:
			return errors.New("HA_SCHEMA_VERSION_MISMATCH")
		}
	}
	if !retention && hasRetentionTables(db) {
		return errRetentionPartial
	}
	if !old || !ha || !brand || !upload || !bootstrap || !receipts || !uac || !current || !grantValidity || !brandConfirmation || (requireDictionary && !dictionary) {
		return errors.New("HA_SCHEMA_VERSION_MISMATCH")
	}
	if err := validateBrandConfirmationSchema(db); err != nil {
		return err
	}
	if err := validateGrantValiditySchema(db); err != nil {
		return err
	}
	for _, model := range []any{&HAContract{}, &HASecret{}, &CursorConsumption{}, &FileUploadIntent{}} {
		if !db.Migrator().HasTable(model) {
			return errors.New("HA_SCHEMA_VERSION_MISMATCH")
		}
	}
	if err := validateFileUploadSchema(db); err != nil {
		return err
	}
	if err := validateBootstrapGateSchema(db); err != nil {
		return err
	}
	if err := validateOperationReceiptSchema(db); err != nil {
		return err
	}
	if err := validateUACDomainAccountSchema(db); err != nil {
		return err
	}
	if err := validateAuditDashboardSchema(db); err != nil {
		return err
	}
	if dictionary {
		if err := validateFieldDictionarySchema(db); err != nil {
			return err
		}
	}
	return validateBrandMasterSchema(db)
}

// InitializeHAContract is an explicitly authorized provisioning operation, not
// part of application startup. Existing enrollments are never overwritten.
func InitializeHAContract(c Config, db *gorm.DB, v SecretStore) error {
	expected, err := ExpectedHAContract(c, v)
	if err != nil {
		return err
	}
	return coreTransaction(db, func(tx *gorm.DB) error {
		if err := checkDeploymentSchema(c, tx, false); err != nil {
			return err
		}
		if err := checkBindingEnrollment(c, tx); err != nil {
			return err
		}
		if err := tx.Create(&expected).Error; err != nil {
			if errors.Is(err, gorm.ErrDuplicatedKey) {
				return fail("HA_CONTRACT_ALREADY_REGISTERED", 409)
			}
			return err
		}
		return nil
	})
}

// RenewHAContract updates the single enrollment after an approved schema or
// configuration change. It never creates a second enrollment, refuses to
// repoint an existing database or cluster, and refuses key rotation because
// existing shared secrets stay encrypted under the enrolled key.
func RenewHAContract(c Config, db *gorm.DB, v SecretStore) error {
	keys, err := loadUACDomainAccountKeys(c, v)
	if err != nil {
		return err
	}
	auditKeys, err := configuredAuditCursorKeys(c, v, keys)
	if err != nil {
		return err
	}
	expected, err := expectedHAContract(c, v, keys, auditKeys)
	if err != nil {
		return err
	}
	return coreTransaction(db, func(tx *gorm.DB) error {
		// The enrollment may only advertise the schema the database really has.
		if err := checkBindingEnrollment(c, tx); err != nil {
			return err
		}
		if err := checkDeploymentSchema(c, tx, false); err != nil {
			return err
		}
		if err := lock(tx).First(&SchemaMigration{}, "version = ?", CurrentSchemaVersion).Error; err != nil {
			return err
		}
		var row HAContract
		if err := lock(tx).First(&row, "id = ?", "core").Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return fail("HA_CONTRACT_NOT_FOUND", 409)
			}
			return err
		}
		if row.DatabaseFingerprint != expected.DatabaseFingerprint {
			return fail("HA_DATABASE_IDENTITY_MISMATCH", 409)
		}
		if row.ClusterID != expected.ClusterID {
			return fail("HA_CLUSTER_IDENTITY_MISMATCH", 409)
		}
		if c.UACDomainAccountMapping {
			if err := validateStoredUACDomainAccountKeys(tx, keys); err != nil {
				return err
			}
		}
		// Signing and encryption rotation require separate handling of existing HA state.
		if row.SigningFingerprint != expected.SigningFingerprint {
			// The legacy enrollment mixed the task signing key into the HA
			// signing fingerprint. Only normalize it if both original keys match.
			if c.SharedWorkload == nil || c.SharedWorkload.VerifierRef == "" {
				return fail("HA_SIGNING_KEY_ROTATION_UNSUPPORTED", 409)
			}
			key, err := sharedSigningKey(v, c.SharedWorkload.SigningKeyRef)
			if err != nil || row.SigningFingerprint != digest([]string{expected.SigningFingerprint, textHash(string(key))}) {
				return fail("HA_SIGNING_KEY_ROTATION_UNSUPPORTED", 409)
			}
		}
		if row.EncryptionFingerprint != expected.EncryptionFingerprint {
			return fail("HA_ENCRYPTION_KEY_ROTATION_UNSUPPORTED", 409)
		}
		return tx.Model(&HAContract{}).Where("id = ?", "core").Updates(HAContract{
			SigningFingerprint: expected.SigningFingerprint,
			SourceVersion:      expected.SourceVersion,
			SchemaVersion:      expected.SchemaVersion,
			ConfigDigest:       expected.ConfigDigest,
		}).Error
	})
}

type haBridge struct {
	// A source-rolling bridge keeps serving the exact registered predecessor.
	// The initial, same-image workspace rollout uses its normal expected row.
	predecessor             *HAContract
	successor               HAContract
	requiredSuccessorSchema string
	compatibleRecovery      *HAContract
	previousRelease         *HAContract
}

func setupHA(a *App) error { return setupHAWithBridge(a, nil) }

func setupHAWithBridge(a *App, bridge *haBridge) error {
	if a.Config.HA == nil {
		return nil
	}
	expected, err := expectedHAContract(a.Config, a.Vault, a.uacDomainAccountKeys, a.auditCursorKeys)
	if err != nil {
		return err
	}
	if bridge != nil && bridge.predecessor != nil {
		expected = *bridge.predecessor
	}
	var previous127 HAContract
	if bridge == nil && sit127Enabled(a.Config) {
		previous127, err = sit127Predecessor(a.Config, a.Vault, expected, a.uacDomainAccountKeys, a.auditCursorKeys)
		if err != nil {
			return err
		}
	}
	check := func(ctx context.Context) error {
		db := a.DB.WithContext(ctx)
		if err := checkDeploymentSchema(a.Config, db, expected.SchemaVersion == FieldDictionarySchemaVersion); err != nil {
			return fail("DEPENDENCY_UNAVAILABLE", 503)
		}
		var actual HAContract
		if err := db.First(&actual, "id = ?", "core").Error; err != nil {
			return fail("DEPENDENCY_UNAVAILABLE", 503)
		}
		if actual == expected || sit127Compatible(actual, previous127, time.Now()) {
			return nil
		}
		if bridge != nil && (actual == bridge.successor || (bridge.compatibleRecovery != nil && actual == *bridge.compatibleRecovery) ||
			(bridge.previousRelease != nil && actual == *bridge.previousRelease)) {
			versions := []string{bindingSchema, workspaceSchema}
			if bridge.requiredSuccessorSchema != "" {
				versions = append(versions, bridge.requiredSuccessorSchema)
			}
			var installed int64
			if db.Model(&SchemaMigration{}).Where("version IN ?", versions).Count(&installed).Error == nil && installed == int64(len(versions)) {
				return nil
			}
			return fail("DEPENDENCY_UNAVAILABLE", 503)
		}
		return fail("HA_CONTRACT_MISMATCH", 503)
	}
	if err = check(a.DB.Statement.Context); err != nil {
		return err
	}
	sign, enc, err := haKeys(a.Config, a.Vault)
	if err != nil {
		return err
	}
	block, err := aes.NewCipher(enc)
	if err != nil {
		return errors.New("HA_KEY_INVALID")
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return errors.New("HA_KEY_INVALID")
	}
	a.cursorKey = sign
	a.Vault = &haSecretStore{db: a.DB, base: a.Vault, aead: aead}
	a.haCheck = check
	a.haConfigDigest = expected.ConfigDigest
	return nil
}

var haSecretRef = regexp.MustCompile(`^(oauth|session)-[0-9a-f]{32}$`)

type haSecretStore struct {
	db   *gorm.DB
	base SecretStore
	aead cipher.AEAD
}

func (v *haSecretStore) Synthetic() bool { return v.base.Synthetic() }
func haAAD(ref string) []byte            { return []byte("ops-core/ha-secret/v1\x00" + ref) }
func (v *haSecretStore) Get(ref string) (string, error) {
	if !haSecretRef.MatchString(ref) {
		// Static UAC client and DB credentials retain their configured provider;
		// transient shared references never fall back to a node-local secret.
		if strings.HasPrefix(ref, "oauth-") || strings.HasPrefix(ref, "session-") {
			return "", fail("SECRET_UNAVAILABLE", 503)
		}
		return v.base.Get(ref)
	}
	var row HASecret
	if err := v.db.First(&row, "ref = ?", ref).Error; err != nil {
		return "", fail("SECRET_UNAVAILABLE", 503)
	}
	sealed, err := base64.StdEncoding.DecodeString(row.Ciphertext)
	if err != nil || len(sealed) < v.aead.NonceSize()+v.aead.Overhead() {
		return "", fail("SECRET_UNAVAILABLE", 503)
	}
	n := v.aead.NonceSize()
	raw, err := v.aead.Open(nil, sealed[:n], sealed[n:], haAAD(ref))
	if err != nil {
		return "", fail("SECRET_UNAVAILABLE", 503)
	}
	return string(raw), nil
}
func (v *haSecretStore) Put(ref, value string) error {
	if !haSecretRef.MatchString(ref) || len(value) > 1<<20 {
		return fail("SECRET_UNAVAILABLE", 503)
	}
	nonce := make([]byte, v.aead.NonceSize())
	if _, err := io.ReadFull(rand.Reader, nonce); err != nil {
		return fail("SECRET_UNAVAILABLE", 503)
	}
	sealed := v.aead.Seal(nonce, nonce, []byte(value), haAAD(ref))
	row := HASecret{Ref: ref, Ciphertext: base64.StdEncoding.EncodeToString(sealed)}
	if err := v.db.Clauses(clause.OnConflict{Columns: []clause.Column{{Name: "ref"}}, DoUpdates: clause.AssignmentColumns([]string{"ciphertext"})}).Create(&row).Error; err != nil {
		return fail("SECRET_UNAVAILABLE", 503)
	}
	return nil
}
func (v *haSecretStore) Delete(ref string) error {
	if !haSecretRef.MatchString(ref) {
		return fail("SECRET_UNAVAILABLE", 503)
	}
	if err := v.db.Delete(&HASecret{}, "ref = ?", ref).Error; err != nil {
		return fail("SECRET_UNAVAILABLE", 503)
	}
	return nil
}

// withContext binds only the shared database-backed provider to the operation.
func (a *App) vaultWithContext(ctx context.Context) SecretStore {
	if shared, ok := a.Vault.(*haSecretStore); ok {
		return &haSecretStore{db: shared.db.WithContext(ctx), base: shared.base, aead: shared.aead}
	}
	return a.Vault
}
