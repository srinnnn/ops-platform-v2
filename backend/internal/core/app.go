package core

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/glebarez/sqlite"
	mysqldriver "github.com/go-sql-driver/mysql"
	"github.com/zalando/go-keyring"
	"gorm.io/driver/mysql"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"
)

func LoadConfig(path string) (Config, error) {
	var c Config
	b, e := os.ReadFile(path)
	if e != nil {
		return c, errors.New("CONFIGURATION_UNAVAILABLE")
	}
	if e = json.Unmarshal(b, &c); e != nil {
		return c, errors.New("CONFIGURATION_INVALID")
	}
	if e = c.resolveBEEPublicOrigin(); e != nil {
		return Config{}, e
	}
	c = c.withDefaults()
	return c, c.validate()
}
func (c Config) withDefaults() Config {
	if c.SessionTTL == 0 {
		c.SessionTTL = 3600
	}
	if c.MaxFileBytes == 0 {
		c.MaxFileBytes = 10 << 20
	}
	if c.LeaseSeconds == 0 {
		c.LeaseSeconds = 60
	}
	if c.HeartbeatSeconds == 0 {
		c.HeartbeatSeconds = 90
	}
	return c
}

func (c Config) Validate() error {
	return c.withDefaults().validate()
}

func (c Config) validate() error {
	if err := c.validateEmployeeDeviceBindings(); err != nil {
		return err
	}
	if err := c.validatePlatformValidation(); err != nil {
		return err
	}
	if err := c.validateAntaImages(); err != nil {
		return err
	}
	if err := c.validateTaskDashboard(); err != nil {
		return err
	}
	if err := c.validateHistoricalReviewAccess(); err != nil {
		return err
	}
	if err := c.validateSharedWorkload(); err != nil {
		return err
	}
	if err := c.validateReleasedReviews(); err != nil {
		return err
	}
	if err := c.validateSharedNAS(); err != nil {
		return err
	}
	if err := c.validateFieldDictionary(); err != nil {
		return err
	}
	if err := c.validateBEEPublicOrigin(); err != nil {
		return err
	}
	if c.Mode != "production" && c.Mode != "local" && c.Mode != "test" {
		return errors.New("INVALID_MODE")
	}
	if c.Logging != nil {
		if err := c.Logging.Validate(c.Mode); err != nil {
			return err
		}
	}
	if c.DatabaseDriver != "mysql" && c.DatabaseDriver != "postgres" && !(c.Mode == "test" && c.DatabaseDriver == "sqlite") {
		return errors.New("UNSUPPORTED_DATABASE_DRIVER")
	}
	if c.HA != nil {
		if err := c.validateHATopology(); err != nil {
			return err
		}
		fingerprint, err := DatabaseFingerprint(c)
		if err != nil || fingerprint != c.HA.ExpectedDatabaseFingerprint {
			return errors.New("HA_DATABASE_IDENTITY_MISMATCH")
		}
	}
	if c.DatabaseDSN == "" {
		return errors.New("DATABASE_CONFIGURATION_REQUIRED")
	}
	if c.UACDomainAccountMapping && (c.Issuer == "" || c.ClientID == "" || c.RedirectURI == "") {
		return errors.New("OIDC_CONFIGURATION_REQUIRED")
	}
	if err := c.validateUACDomainAccountKeys(); err != nil {
		return err
	}
	if c.Mode == "production" && c.EnableLocal {
		return errors.New("LOCAL_ADAPTERS_FORBIDDEN")
	}
	if err := c.validateSecretProvider(); err != nil {
		return err
	}
	if c.SessionTTL < 1 || c.MaxFileBytes < 1 || c.LeaseSeconds < 1 || c.HeartbeatSeconds < 1 {
		return errors.New("INVALID_LIMIT")
	}
	return nil
}

type OSVault struct{}

func (OSVault) Synthetic() bool { return false }
func (OSVault) Get(ref string) (string, error) {
	v, e := keyring.Get("ops-core", ref)
	if e != nil {
		return "", fail("SECRET_UNAVAILABLE", 503)
	}
	return v, nil
}
func (OSVault) Put(ref, v string) error {
	if e := keyring.Set("ops-core", ref, v); e != nil {
		return fail("SECRET_UNAVAILABLE", 503)
	}
	return nil
}
func (OSVault) Delete(ref string) error {
	e := keyring.Delete("ops-core", ref)
	if errors.Is(e, keyring.ErrNotFound) {
		return nil
	}
	if e != nil {
		return fail("SECRET_UNAVAILABLE", 503)
	}
	return nil
}

type MemoryVault struct {
	mu     sync.Mutex
	Values map[string]string
}

func (*MemoryVault) Synthetic() bool { return true }
func (v *MemoryVault) Get(ref string) (string, error) {
	v.mu.Lock()
	defer v.mu.Unlock()
	s, ok := v.Values[ref]
	if !ok {
		return "", fail("SECRET_UNAVAILABLE", 503)
	}
	return s, nil
}
func (v *MemoryVault) Put(ref, s string) error {
	v.mu.Lock()
	defer v.mu.Unlock()
	if v.Values == nil {
		v.Values = map[string]string{}
	}
	v.Values[ref] = s
	return nil
}
func (v *MemoryVault) Delete(ref string) error {
	v.mu.Lock()
	defer v.mu.Unlock()
	delete(v.Values, ref)
	return nil
}

type SyntheticIdentity struct{ Principals map[string]Principal }

func (*SyntheticIdentity) Synthetic() bool { return true }
func (s *SyntheticIdentity) Authenticate(a *App, r *http.Request) (Principal, error) {
	if a.Config.Mode == "production" {
		return Principal{}, fail("UNAUTHENTICATED", 401)
	}
	p, ok := s.Principals[r.Header.Get("X-Synthetic-Identity")]
	if !ok {
		return p, fail("UNAUTHENTICATED", 401)
	}
	return p, nil
}

// OpenDB selects exactly one configured dialector; it never falls back to another engine.
// Driver-specific DSN, credentials and connection settings stay at this boundary.
func OpenDB(c Config, v SecretStore) (*gorm.DB, error) {
	if e := c.Validate(); e != nil {
		return nil, e
	}
	cfg := &gorm.Config{Logger: logger.Default.LogMode(logger.Silent), TranslateError: true}
	var dial gorm.Dialector
	switch c.DatabaseDriver {
	case "sqlite":
		dial = sqlite.Open(c.DatabaseDSN)
	case "mysql":
		d, e := mysqldriver.ParseDSN(c.DatabaseDSN)
		if e != nil || d.Passwd != "" {
			return nil, errors.New("DATABASE_PASSWORD_MUST_USE_SECRET_PROVIDER")
		}
		if c.DatabaseSecretRef == "" {
			return nil, errors.New("DATABASE_SECRET_REFERENCE_REQUIRED")
		}
		d.Passwd, e = v.Get(c.DatabaseSecretRef)
		if e != nil {
			return nil, e
		}
		d.ParseTime = true
		d.Loc = time.UTC
		d.Collation = "utf8mb4_bin"
		if d.Params == nil {
			d.Params = map[string]string{}
		}
		d.Params["time_zone"] = "'+00:00'"
		precision := 6
		dial = portableMySQL{mysql.New(mysql.Config{DSN: d.FormatDSN(), DefaultDatetimePrecision: &precision})}
	case "postgres":
		u, e := url.Parse(c.DatabaseDSN)
		if e != nil || (u.Scheme != "postgres" && u.Scheme != "postgresql") || u.User == nil {
			return nil, errors.New("DATABASE_DSN_INVALID")
		}
		if _, ok := u.User.Password(); ok {
			return nil, errors.New("DATABASE_PASSWORD_MUST_USE_SECRET_PROVIDER")
		}
		allowedQuery := map[string]bool{"sslmode": true, "connect_timeout": true, "application_name": true}
		for key := range u.Query() {
			if !allowedQuery[key] {
				return nil, errors.New("DATABASE_QUERY_PARAMETER_NOT_APPROVED")
			}
		}
		if c.DatabaseSecretRef == "" {
			return nil, errors.New("DATABASE_SECRET_REFERENCE_REQUIRED")
		}
		secret, e := v.Get(c.DatabaseSecretRef)
		if e != nil {
			return nil, e
		}
		u.User = url.UserPassword(u.User.Username(), secret)
		q := u.Query()
		q.Set("timezone", "UTC")
		u.RawQuery = q.Encode()
		dial = postgres.Open(u.String())
	}
	db, e := gorm.Open(dial, cfg)
	if e != nil {
		if c.DatabaseDriver == "postgres" {
			return nil, postgresConnectFailure{classifyPostgresConnect(e)}
		}
		return nil, errors.New("DATABASE_UNAVAILABLE")
	}
	sqlDB, e := db.DB()
	if e != nil {
		return nil, e
	}
	if c.DatabaseDriver == "sqlite" {
		sqlDB.SetMaxOpenConns(1)
		if err := db.Exec("PRAGMA foreign_keys=ON").Error; err != nil {
			_ = sqlDB.Close()
			return nil, errors.New("DATABASE_UNAVAILABLE")
		}
	} else {
		sqlDB.SetMaxOpenConns(10)
		sqlDB.SetConnMaxLifetime(5 * time.Minute)
		// Configure every transaction explicitly at the adapter boundary.
		db.Config.NowFunc = now
	}
	return db, nil
}

type SchemaMigration struct {
	Version   string `gorm:"primaryKey;size:64"`
	AppliedAt time.Time
}

// Migrate is called explicitly by the CLI, never as part of service startup.
// The initial migration requires an empty dedicated database; a known ledger is a no-op.
func Migrate(db *gorm.DB) error { return withMigrationLock(db, migrateCore) }

// MigrateFieldDictionary is explicit and follows the base Core migrations.
func MigrateFieldDictionary(db *gorm.DB) error {
	if !fieldDictionaryWriteEngine(db) {
		return errors.New("FIELD_DICTIONARY_POSTGRESQL_REQUIRED")
	}
	return withMigrationLock(db, func(conn *gorm.DB) error {
		if err := checkHASchema(conn); err != nil {
			return err
		}
		var entry SchemaMigration
		err := conn.First(&entry, "version = ?", FieldDictionarySchemaVersion).Error
		if err == nil {
			return validateFieldDictionarySchema(conn)
		}
		if !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}
		for _, model := range fieldDictionaryModels() {
			if conn.Migrator().HasTable(model) {
				return errors.New("MIGRATION_PARTIAL_REQUIRES_REVIEW")
			}
		}
		return migrateFieldDictionary(conn)
	})
}

// coreTransaction makes the isolation choice explicit for both real engines.
func coreTransaction(db *gorm.DB, fn func(*gorm.DB) error) error {
	succeeded := false
	wrapped := func(tx *gorm.DB) error {
		if err := fn(tx); err != nil {
			return err
		}
		if err := tx.Statement.Context.Err(); err != nil {
			return err
		}
		succeeded = true
		return nil
	}
	var err error
	if db.Dialector.Name() == "sqlite" {
		err = db.Transaction(wrapped)
	} else {
		err = db.Transaction(wrapped, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
	}
	if err != nil && succeeded {
		return unknown("DEPENDENCY_UNAVAILABLE")
	}
	return err
}

func NewApp(c Config, db *gorm.DB, v SecretStore, identity IdentityProvider) (*App, error) {
	return newApp(c, db, v, identity, nil)
}

func newApp(c Config, db *gorm.DB, v SecretStore, identity IdentityProvider, bridge *haBridge) (*App, error) {
	c = c.withDefaults()
	if e := c.validate(); e != nil {
		return nil, e
	}
	dictionary, err := loadFieldDictionary(c.FieldDictionary)
	if err != nil {
		return nil, err
	}
	if v == nil {
		var err error
		v, err = NewSecretStore(c)
		if err != nil {
			return nil, err
		}
	}
	if identity == nil {
		identity = &SessionIdentity{}
	}
	if c.Mode == "production" && (v.Synthetic() || identity.Synthetic()) {
		return nil, errors.New("SYNTHETIC_PROVIDER_FORBIDDEN")
	}
	if c.Mode == "production" && c.HA == nil {
		return nil, errors.New("HA_CONFIGURATION_REQUIRED")
	}
	if db == nil {
		var e error
		db, e = OpenDB(c, v)
		if e != nil {
			return nil, e
		}
	}
	if !((c.DatabaseDriver == "postgres" && db.Dialector.Name() == "postgres") || c.DatabaseDriver == db.Dialector.Name()) {
		return nil, errors.New("DATABASE_ENGINE_CONFIGURATION_MISMATCH")
	}
	a := &App{fieldDictionary: dictionary, uploadSlots: make(chan struct{}, maxPendingUploads), cursorKey: []byte(newID() + newID()), Config: c, DB: db, Vault: v, Identity: identity, HTTPClient: &http.Client{Timeout: 10 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}, Mux: http.NewServeMux()}
	a.runtimeObservation = newRuntimeObservation(c)
	a.DB = db.Session(&gorm.Session{Logger: runtimeObservationLogger{a.runtimeObservation}})
	db = a.DB
	a.legacyBAPEToolkit = useLegacyBAPEToolkit(c, os.Getenv("OPS_CORE_SIT_BAPE_COLLECTOR_SHA256"))
	if c.FieldDictionary.postgresStore() {
		var version SchemaMigration
		if err := db.First(&version, "version = ?", FieldDictionarySchemaVersion).Error; err != nil {
			return nil, err
		}
		if err := validateFieldDictionarySchema(db); err != nil {
			return nil, err
		}
	}
	if c.UACDomainAccountMapping && c.HA == nil {
		if err := db.First(&SchemaMigration{}, "version = ?", uacDomainAccountSchemaVersion).Error; err != nil {
			return nil, err
		}
		if err := validateUACDomainAccountSchema(db); err != nil {
			return nil, err
		}
	}
	if c.UACDomainAccountMapping {
		keys, err := loadUACDomainAccountKeys(c, v)
		if err != nil {
			return nil, err
		}
		a.uacDomainAccountKeys = keys
	}
	if c.AuditDashboard != nil {
		if err := db.First(&SchemaMigration{}, "version = ?", CurrentSchemaVersion).Error; err != nil {
			return nil, err
		}
		if err := validateAuditDashboardSchema(db); err != nil {
			return nil, err
		}
		keys, err := configuredAuditCursorKeys(c, v, a.uacDomainAccountKeys)
		if err != nil {
			return nil, err
		}
		a.auditCursorKeys = keys
	}
	if err := checkBindingEnrollment(c, db); err != nil {
		return nil, err
	}
	if c.SharedWorkload != nil && c.SharedWorkload.VerifierRef != "" {
		fingerprint, err := v.Get(c.SharedWorkload.VerifierRef)
		if err != nil || !validSHA256(fingerprint) {
			return nil, errors.New("WORKLOAD_VERIFIER_UNAVAILABLE")
		}
		a.taskWorkspaceGrants, err = loadWorkspaceGrants(c.SharedWorkload, v, fingerprint)
		if err != nil {
			return nil, err
		}
		trust := &persistedTaskTrust{db: db, service: c.SharedWorkload.ServiceID, fingerprint: fingerprint}
		if c.HA != nil {
			trust.configVersion = c.HA.ConfigVersion
		}
		a.SharedTaskTrust = trust
		if len(c.ReleasedReviewScopes) != 0 {
			if _, err := a.sharedSigningKey(c.SharedWorkload); err != nil {
				return nil, err
			}
		}
	}
	if c.PortableReviewSessions {
		ready, err := taskWorkspaceMigrationStatus(db, &reviewSessionGrant{}, reviewSessionSchema, validateReviewSessionSchema)
		if err != nil {
			return nil, err
		}
		if !ready {
			return nil, errors.New("REVIEW_SESSION_MIGRATION_REQUIRED")
		}
	}
	if err := setupHAWithBridge(a, bridge); err != nil {
		return nil, err
	}
	if err := a.validateEmployeeDeviceRuntime(); err != nil {
		return nil, err
	}
	if c.UACDomainAccountMapping {
		if err := validateStoredUACDomainAccountKeys(db, a.uacDomainAccountKeys); err != nil {
			return nil, err
		}
	}
	a.Mux.HandleFunc("GET /health/live", func(w http.ResponseWriter, r *http.Request) {
		a.respond(w, map[string]any{"status": "ok", "service": "ops-core", "implementation": "Go"})
	})
	ready := func(w http.ResponseWriter, r *http.Request) {
		var n int64
		if e := db.WithContext(r.Context()).Model(&Employee{}).Count(&n).Error; e != nil {
			a.error(w, fail("DEPENDENCY_UNAVAILABLE", 503))
			return
		}
		a.respond(w, map[string]any{"status": "ready", "database": db.Dialector.Name(), "external_integrations": "NOT_VERIFIED"})
	}
	a.Mux.HandleFunc("GET /health/ready", ready)
	a.Mux.HandleFunc("GET /customize_health", ready)
	a.receiptSchemaPresent = db.Migrator().HasTable(&OperationReplayKey{})
	if c.OperationReceiptUploads && !c.OperationReceipts {
		return nil, errors.New("OPERATION_RECEIPTS_REQUIRED")
	}
	if c.OperationReceipts {
		if err := validateOperationReceiptSchema(db); err != nil {
			return nil, err
		}
		a.registerOperationReceiptReads()
	}
	if err := a.registerPlatformDictionary(); err != nil {
		return nil, err
	}
	a.registerManagement()
	a.registerManagementReads()
	a.registerOIDC()
	a.registerAutomation()
	a.registerEmployeeDeviceBindings()
	if c.PortableReviewSessions {
		a.registerReviewSessions()
		a.registerReviewRecovery()
	}
	a.registerWarehouse()
	a.registerDictionaryReads()
	a.registerSharedWorkload()
	a.registerServiceArchive()
	a.registerFiles()
	if err := a.registerAntaImages(); err != nil {
		return nil, err
	}
	a.registerSortCollections()
	a.registerCombinedDaily()
	a.registerBAPEPriceWorkspace()
	a.registerRapidoPromotionWorkspace()
	a.registerTaskWorkspaces()
	a.registerAuditing()
	a.registerReviewCollectionReads()
	a.registerEmployeeFeedback()
	a.registerWorkflowTemplates()
	a.registerTaskNotifications()
	a.registerExecutionDisplayNames()
	a.registerPlatformValidation()
	a.Auth("GET /api/core/v1/me/workbench-task-entry", a.readWorkbenchTaskEntry)
	a.Mux.HandleFunc("GET /api/core/v1/statistics/task-summary", a.readTaskSummary)
	return a, nil
}
func (a *App) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w, r = beginRequest(w, r)
	if blocksHistoricalExecution(r) && !a.admitReleasedReviewRequest(r) {
		a.error(w, fail("BUSINESS_FUNCTION_NOT_RELEASED", http.StatusServiceUnavailable))
		return
	}
	if !employeeDeviceRequestAllowed(r) {
		a.error(w, fail("UNAUTHENTICATED", http.StatusUnauthorized))
		return
	}
	if a.haCheck != nil && r.URL.Path != "/health/live" {
		if err := a.haCheck(r.Context()); err != nil {
			if (r.Method == http.MethodPost && r.URL.Path == "/api/core/v1/files") ||
				(r.Method == http.MethodPut && strings.HasPrefix(r.URL.Path, "/api/core/v1/service-file-uploads/")) {
				w.Header().Set("Connection", "close")
			}
			a.error(w, err)
			return
		}
	}
	a.Mux.ServeHTTP(w, r)
}
func (a *App) Bootstrap(employeeID, name, issuer, sub string) error {
	if !validID(employeeID) || !checkName(name) || issuer == "" || issuer != a.Config.Issuer || sub == "" {
		return fail("VALIDATION_ERROR", 422)
	}
	return coreTransaction(a.DB, func(tx *gorm.DB) error {
		if err := claimBootstrapGate(tx); err != nil {
			return err
		}
		// Existing employees indicate an initialized installation, including
		// out-of-band legacy provisioning performed after the migration.
		var employee Employee
		err := tx.Select("id").First(&employee).Error
		if err == nil {
			return fail("BOOTSTRAP_ALREADY_COMPLETED", 409)
		}
		if !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}
		e := Employee{ID: employeeID, Name: name, Status: "ACTIVE", Superadmin: true, Revision: 1}
		if er := tx.Create(&e).Error; er != nil {
			return er
		}
		return tx.Create(&IdentityMapping{ID: newID(), SubjectKey: digest([]string{issuer, sub}), EmployeeID: e.ID, Revision: 1}).Error
	})
}

// Expired authentication rows remain until secret deletion succeeds. Both
// operations are idempotent; no nested shared-store database transaction.
func (a *App) CleanupAuth() error {
	var attempts []OAuthAttempt
	if err := a.DB.Where("expires_at <= ?", now()).Find(&attempts).Error; err != nil {
		return err
	}
	for _, row := range attempts {
		if err := a.Vault.Delete(row.SecretRef); err != nil {
			return err
		}
		if err := a.DB.Where("state_hash = ? AND expires_at <= ?", row.StateHash, now()).Delete(&OAuthAttempt{}).Error; err != nil {
			return err
		}
	}
	var sessions []LoginSession
	if err := a.DB.Where("expires_at <= ?", now()).Find(&sessions).Error; err != nil {
		return err
	}
	for _, row := range sessions {
		if err := a.Vault.Delete(row.TokenRef); err != nil {
			return err
		}
		if err := a.DB.Where("session_hash = ? AND expires_at <= ?", row.SessionHash, now()).Delete(&LoginSession{}).Error; err != nil {
			return err
		}
	}
	return a.DB.Where("expires_at <= ?", now()).Delete(&CursorConsumption{}).Error
}

func DBDriverDescription(c Config) string {
	return fmt.Sprintf("%s/%s", c.Mode, strings.ToLower(c.DatabaseDriver))
}
