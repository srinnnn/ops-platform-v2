package core

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	mysqldriver "github.com/go-sql-driver/mysql"
	"github.com/srinnnn/ops-core/internal/logging"
	"gorm.io/gorm"
)

// Provision an approved EMPTY loopback ops_core_test_* database outside this
// suite. It never creates databases, removes existing records, or prints DSNs.
// Run this targeted suite separately from legacy tests that leave fixture rows.
func TestDatabasePortabilityIntegration(t *testing.T) {
	for _, engine := range []string{"mysql", "postgres"} {
		t.Run(engine, func(t *testing.T) {
			c := isolatedPortabilityConfig(t, engine)
			// DB passwords always use the approved OS provider. The synthetic HA
			// keys below are separate and never substitute for database credentials.
			db, err := OpenDB(c, OSVault{})
			if err != nil {
				t.Fatal("isolated database unavailable")
			}
			db2, err := OpenDB(c, OSVault{})
			if err != nil {
				sqlDB, _ := db.DB()
				_ = sqlDB.Close()
				t.Fatal("second isolated database connection unavailable")
			}
			runDatabasePortabilitySuite(t, c, db, db2)
		})
	}
}

func isolatedPortabilityConfig(t *testing.T, engine string) Config {
	t.Helper()
	env := "OPS_CORE_TEST_MYSQL_CONFIG"
	if engine == "postgres" {
		env = "OPS_CORE_TEST_POSTGRESQL_CONFIG"
	}
	path := os.Getenv(env)
	if path == "" {
		t.Skip("NOT_RUN: isolated database configuration not supplied")
	}
	c, err := LoadConfig(path)
	if err != nil || c.DatabaseDriver != engine || (c.Mode != "test" && c.Mode != "local") {
		t.Fatal("dedicated test configuration required")
	}
	var host, name string
	if engine == "mysql" {
		d, err := mysqldriver.ParseDSN(c.DatabaseDSN)
		if err != nil || d.Net != "tcp" || d.Passwd != "" {
			t.Fatal("nonsecret loopback TCP configuration required")
		}
		host, _, err = net.SplitHostPort(d.Addr)
		if err != nil {
			t.Fatal("invalid dedicated test address")
		}
		name = d.DBName
	} else {
		u, err := url.Parse(c.DatabaseDSN)
		if err != nil || u.User == nil {
			t.Fatal("invalid dedicated test configuration")
		}
		if _, hasPassword := u.User.Password(); hasPassword {
			t.Fatal("test password must remain in OS credential provider")
		}
		host, name = u.Hostname(), strings.TrimPrefix(u.Path, "/")
	}
	if !contains([]string{"127.0.0.1", "::1"}, host) || !strings.HasPrefix(name, "ops_core_test_") || !validID(name) {
		t.Fatal("numeric loopback and dedicated ops_core_test_ database required")
	}
	return c
}

func TestDatabasePortabilitySQLiteComponentSuite(t *testing.T) {
	c := Config{Mode: "test", DatabaseDriver: "sqlite", DatabaseDSN: "file:" + newID() + "?mode=memory&cache=shared", EnableLocal: true, StorageRoot: t.TempDir()}
	db, err := OpenDB(c, &MemoryVault{})
	if err != nil {
		t.Fatal(err)
	}
	// SQLite's single pool serializes local component transactions. Only the
	// real-engine branches above use independent pools/concurrent connections.
	db2 := db.Session(&gorm.Session{NewDB: true})
	runDatabasePortabilitySuite(t, c, db, db2)
}

// Two App objects/connections exercise shared repository behavior. This is NOT
// the independent-process TWO_REPLICA_TEST, even when a real engine is selected.
func runDatabasePortabilitySuite(t *testing.T, c Config, db, db2 *gorm.DB) {
	t.Helper()
	for _, pool := range []*gorm.DB{db, db2} {
		sqlDB, err := pool.DB()
		if err != nil {
			t.Fatal("test connection unavailable")
		}
		t.Cleanup(func() { _ = sqlDB.Close() })
	}
	if err := Migrate(db); err != nil {
		t.Fatal("isolated schema migration failed")
	}
	t.Run("AuditDashboardUpgradeFrom0007", func(t *testing.T) {
		verifyAuditDashboardMigration(t, db)
	})
	t.Run("UACDomainAccountUpgradeFrom0006", func(t *testing.T) {
		verifyUACDomainAccountUpgrade(t, db)
	})
	if err := Migrate(db2); err != nil {
		t.Fatal("migration replay failed")
	}
	for _, model := range append(modelList(), &HAContract{}, &HASecret{}, &CursorConsumption{}) {
		var count int64
		if err := db.Model(model).Count(&count).Error; err != nil || count != 0 {
			t.Fatal("suite requires empty initialized test tables; existing data preserved")
		}
	}
	t.Run("ConcurrentInitialBootstrap", func(t *testing.T) {
		requireConcurrentBootstrap(t, c, db, db2)
	})
	ns := newID()
	admin, user, brand, appID := "a-"+ns, "u-"+ns, "b-"+ns, "p-"+ns
	c.Mode, c.EnableLocal, c.StorageRoot, c.PublicOrigin = "test", true, t.TempDir(), "https://portal.example.test"
	c.HA = &HAConfig{Replicas: 2, ClusterID: "cluster-" + ns, ConfigVersion: "test-v1", SourceVersion: RuntimeSourceVersion, SigningSecretRef: "test-signing", EncryptionSecretRef: "test-encryption", SharedStorageID: "synthetic-storage"}
	fingerprint, err := DatabaseFingerprint(c)
	if err != nil {
		t.Fatal("test database fingerprint failed")
	}
	c.HA.ExpectedDatabaseFingerprint = fingerprint
	vault := &MemoryVault{Values: map[string]string{"test-signing": base64.StdEncoding.EncodeToString([]byte(strings.Repeat("s", 32))), "test-encryption": base64.StdEncoding.EncodeToString([]byte(strings.Repeat("e", 32)))}}
	if err := InitializeHAContract(c, db, vault); err != nil {
		t.Fatal("synthetic HA test contract enrollment failed")
	}
	provider := &SyntheticIdentity{Principals: map[string]Principal{"admin": {Kind: "employee", Subject: admin, EmployeeID: admin}, "user": {Kind: "employee", Subject: user, EmployeeID: user}, "service": {Kind: "service", Subject: "synthetic-service", EmployeeID: admin, SourceApplication: "ops-p1-data", Scopes: map[string]bool{"audit.event.append": true}}}}
	for _, model := range []any{
		&Employee{ID: admin, Name: "synthetic-admin", Status: "ACTIVE", Superadmin: true, Revision: 1},
		&Employee{ID: user, Name: "synthetic-user", Status: "ACTIVE", Revision: 1},
		&Brand{ID: brand, Name: "synthetic-brand", Status: "ACTIVE", Epoch: 1, Revision: 1},
		&Application{ID: appID, Name: "synthetic-app", ModuleID: "P1", Actions: []string{"view", "execute"}, Active: true, Revision: 1},
		&BrandApplication{BrandID: brand, ApplicationID: appID, Active: true, Revision: 1},
		&BrandMembership{Confirmed: true, EmployeeID: user, BrandID: brand, Active: true, Epoch: 1, Revision: 1},
		&ModuleMembership{Confirmed: true, EmployeeID: user, BrandID: brand, ModuleID: "P1", Active: true, Epoch: 1, Revision: 1},
	} {
		if err := db.Create(model).Error; err != nil {
			t.Fatal("synthetic fixture insert failed")
		}
	}
	a1, err := NewApp(c, db, vault, provider)
	if err != nil {
		t.Fatal("test App1 initialization failed")
	}
	a2, err := NewApp(c, db2, vault, provider)
	if err != nil {
		t.Fatal("test App2 initialization failed")
	}
	p := provider.Principals["admin"]
	t.Run("UniqueIdentityNullJSONMicroseconds", func(t *testing.T) {
		key := textHash(ns)
		if err := db.Create(&IdentityMapping{ID: newID(), SubjectKey: key, EmployeeID: user, Revision: 1}).Error; err != nil {
			t.Fatal("identity insert failed")
		}
		if err := db2.Create(&IdentityMapping{ID: newID(), SubjectKey: key, EmployeeID: admin, Revision: 1}).Error; !errors.Is(err, gorm.ErrDuplicatedKey) {
			t.Fatal("identity uniqueness not enforced")
		}
		stamp := time.Date(2026, 11, 10, 1, 2, 3, 123456000, time.UTC)
		resource := Resource{ID: "r-" + ns, Revision: 1, Capabilities: []string{"Unicode-甲"}, LastHeartbeat: &stamp}
		if err := db.Create(&resource).Error; err != nil {
			t.Fatal("timestamp fixture failed")
		}
		var read Resource
		if err := db2.First(&read, "id = ?", resource.ID).Error; err != nil || read.LastHeartbeat == nil || !read.LastHeartbeat.Equal(stamp) || len(read.Capabilities) != 1 || read.Capabilities[0] != "Unicode-甲" {
			t.Fatal("timestamp/JSON roundtrip failed")
		}
		resource.LastHeartbeat, resource.Revision = nil, 2
		if err := saveRevision(db, &resource); err != nil {
			t.Fatal("nullable update failed")
		}
		read = Resource{}
		if err := db2.First(&read, "id = ?", resource.ID).Error; err != nil || read.LastHeartbeat != nil {
			t.Fatal("NULL roundtrip failed")
		}
	})
	t.Run("RollbackAndReadCommitted", func(t *testing.T) {
		id := "rollback-" + ns
		rollback := errors.New("synthetic-rollback")
		err := coreTransaction(db, func(tx *gorm.DB) error {
			if err := tx.Create(&Employee{ID: id, Revision: 1}).Error; err != nil {
				return err
			}
			return rollback
		})
		var count int64
		if !errors.Is(err, rollback) || db2.Model(&Employee{}).Where("id = ?", id).Count(&count).Error != nil || count != 0 {
			t.Fatal("rollback visible from another connection")
		}
		if c.DatabaseDriver == "sqlite" {
			t.Log("SQLite does not establish real-engine ReadCommitted behavior")
			return
		}
		err = coreTransaction(db, func(tx *gorm.DB) error {
			var before, after Employee
			if err := tx.First(&before, "id = ?", user).Error; err != nil {
				return err
			}
			if err := db2.Model(&Employee{}).Where("id = ?", user).Update("name", "committed-by-peer").Error; err != nil {
				return err
			}
			if err := tx.First(&after, "id = ?", user).Error; err != nil {
				return err
			}
			if after.Name != "committed-by-peer" {
				return errors.New("READ_COMMITTED_NOT_OBSERVED")
			}
			return nil
		})
		if err != nil {
			t.Fatal("explicit ReadCommitted behavior failed")
		}
	})
	t.Run("ConcurrentCAS", func(t *testing.T) {
		var wg sync.WaitGroup
		results := make(chan error, 2)
		for _, pool := range []*gorm.DB{db, db2} {
			wg.Add(1)
			go func(pool *gorm.DB) {
				defer wg.Done()
				results <- coreTransaction(pool, func(tx *gorm.DB) error {
					return saveRevision(tx, &Employee{ID: user, Name: "CAS-winner", Status: "ACTIVE", Revision: 2})
				})
			}(pool)
		}
		wg.Wait()
		close(results)
		wins := 0
		for err := range results {
			if err == nil {
				wins++
				continue
			}
			var api *APIError
			if !errors.As(err, &api) || api.Code != "REVISION_CONFLICT" {
				t.Fatal("unexpected CAS failure")
			}
		}
		if wins != 1 {
			t.Fatal("CAS did not have exactly one winner")
		}
	})
	t.Run("ConcurrentIdempotencyReplayAndConflict", func(t *testing.T) {
		var calls atomic.Int32
		var wg sync.WaitGroup
		results := make(chan error, 2)
		for _, pool := range []*gorm.DB{db, db2} {
			wg.Add(1)
			go func(pool *gorm.DB) {
				defer wg.Done()
				results <- coreTransaction(pool, func(tx *gorm.DB) error {
					out, err := idem(tx, p, ns, "integration", map[string]any{"value": 1}, func() (any, error) {
						calls.Add(1)
						return map[string]any{"value": "shared-result"}, audit(tx, p, "integration.idem", brand, appID, "success", nil)
					})
					if err != nil {
						return err
					}
					if out.(map[string]any)["value"] != "shared-result" {
						return errors.New("IDEMPOTENCY_RESULT_MISMATCH")
					}
					return nil
				})
			}(pool)
		}
		wg.Wait()
		close(results)
		for err := range results {
			if err != nil {
				t.Fatal("concurrent idempotency failed")
			}
		}
		if calls.Load() != 1 {
			t.Fatal("idempotent operation repeated")
		}
		err := coreTransaction(db2, func(tx *gorm.DB) error {
			_, err := idem(tx, p, ns, "integration", map[string]any{"value": 2}, func() (any, error) { t.Error("conflicting operation executed"); return nil, nil })
			return err
		})
		var api *APIError
		if !errors.As(err, &api) || api.Code != "IDEMPOTENCY_CONFLICT" {
			t.Fatal("same key different arguments accepted")
		}
		var events int64
		if err := db2.Model(&AuditEvent{}).Where("brand_id = ? AND action = ?", brand, "integration.idem").Count(&events).Error; err != nil || events != 1 {
			t.Fatal("peer audit readback failed")
		}
	})
	t.Run("CursorAtomicConsumptionAndManagementReads", func(t *testing.T) {
		token, err := a1.managementPages.next("integration-"+ns, "P1")
		if err != nil {
			t.Fatal(err)
		}
		var wg sync.WaitGroup
		results := make(chan error, 2)
		for _, app := range []*App{a1, a2} {
			wg.Add(1)
			go func(app *App) {
				defer wg.Done()
				_, err := app.managementPages.after(context.Background(), token, "integration-"+ns)
				results <- err
			}(app)
		}
		wg.Wait()
		close(results)
		wins := 0
		for err := range results {
			if err == nil {
				wins++
				continue
			}
			var api *APIError
			if !errors.As(err, &api) || api.Code != "CURSOR_CONFLICT" {
				t.Fatal("unexpected cursor failure")
			}
		}
		if wins != 1 {
			t.Fatal("cursor did not have exactly one winner")
		}
		out := mgRequest(t, a2, "GET", "/brands/"+brand+"/application-openings", "admin", "", nil, 200)
		if rows := mrItems(t, out); len(rows) != 1 || rows[0]["revision"] != float64(1) || rows[0]["configured"] != true {
			t.Fatal("opening readback mismatch")
		}
		out = mgRequest(t, a2, "GET", "/employees/"+user+"/brand-memberships?brand_id="+brand, "admin", "", nil, 200)
		if out["revision"] != float64(1) || out["effective"] != true {
			t.Fatal("brand membership readback mismatch")
		}
		out = mgRequest(t, a2, "GET", "/employees/"+user+"/brands/"+brand+"/module-memberships?limit=1", "admin", "", nil, 200)
		if mrItems(t, out)[0]["revision"] != float64(1) {
			t.Fatal("module membership revision mismatch")
		}
		mgRequest(t, a1, "GET", "/employees/"+user+"/brands/"+brand+"/module-memberships?limit=1&cursor="+url.QueryEscape(out["next_cursor"].(string)), "admin", "", nil, 200)
	})
	t.Run("AuditDeduplicationAcrossApps", func(t *testing.T) {
		payload := auditInput{EventID: "event-" + ns, EventType: "synthetic", OccurredAt: now().Add(-time.Second), ActorID: admin, BrandID: brand, ModuleID: "P1", ApplicationID: appID, Action: "view", ResourceType: "synthetic", ResourceID: ns, CorrelationID: ns, Status: "success", Source: "ops-p1-data", Schema: 1}
		first := mgRequest(t, a1, "POST", "/audit-events", "service", "", payload, 202)
		second := mgRequest(t, a2, "POST", "/audit-events", "service", "", payload, 200)
		if second["duplicate"] != true || second["receipt_id"] != first["receipt_id"] {
			t.Fatal("audit deduplication lost")
		}
		payload.Status = "failed"
		mgRequest(t, a2, "POST", "/audit-events", "service", "", payload, 409)
	})
	t.Run("SharedSessionAndRevocation", func(t *testing.T) {
		raw := newID() + newID()
		tokenRef := "session-" + newID()
		if err := a1.Vault.Put(tokenRef, "synthetic-credential"); err != nil {
			t.Fatal("shared credential write failed")
		}
		if value, err := a2.Vault.Get(tokenRef); err != nil || value != "synthetic-credential" {
			t.Fatal("peer credential unavailable")
		}
		row := LoginSession{SessionHash: textHash(raw), EmployeeID: admin, CSRFHash: textHash(newID()), TokenRef: tokenRef, Active: true, ExpiresAt: now().Add(time.Minute)}
		if err := db.Create(&row).Error; err != nil {
			t.Fatal("session insert failed")
		}
		request := httptest.NewRequest("GET", "/api/core/v1/brands/"+brand+"/application-openings", nil)
		request.AddCookie(&http.Cookie{Name: sessionCookie, Value: raw})
		identity := &SessionIdentity{}
		if p, err := identity.Authenticate(a2, request); err != nil || p.EmployeeID != admin {
			t.Fatal("peer session verification failed")
		}
		if err := db.Model(&LoginSession{}).Where("session_hash = ?", row.SessionHash).Updates(map[string]any{"active": false, "revoked": true}).Error; err != nil {
			t.Fatal("session revocation failed")
		}
		for _, app := range []*App{a1, a2} {
			if _, err := identity.Authenticate(app, request); err == nil {
				t.Fatal("revoked session accepted")
			}
		}
	})
	runAutomationConcurrencyTests(t, a1, a2, admin, brand, appID)
	t.Run("AuditDashboardAcrossPools", func(t *testing.T) { testAuditDashboardAcrossPools(t, c, db, db2, vault, provider, admin) })
	if c.DatabaseDriver != "sqlite" {
		t.Run("AuditDashboardQueryPlans", func(t *testing.T) { testAuditDashboardQueryPlans(t, db2) })
	}
	t.Run("UACDomainAccountAcrossPools", func(t *testing.T) {
		config := c
		config.Issuer = "https://synthetic.example"
		config.ClientID = "synthetic-app"
		config.RedirectURI = "https://portal.example.test/api/core/v1/auth/callback"
		config = syntheticDomainAccountConfig(config, vault, admin)
		const employeeID = "synthetic-uac-binding-employee"
		const account = "synthetic.domain"
		if err := RenewHAContract(config, db, vault); err != nil {
			t.Fatal(err)
		}
		defer func() {
			if err := RenewHAContract(c, db, vault); err != nil {
				t.Error(err)
			}
		}()
		one, err := NewApp(config, db, vault, provider)
		if err != nil {
			t.Fatal(err)
		}
		if err := db.Create(&Employee{ID: employeeID, Name: "Synthetic", Status: "ACTIVE", Revision: 1}).Error; err != nil {
			t.Fatal(err)
		}
		if _, err := one.registerUACDomainAccount(employeeID, account, syntheticOperatorIdentity); err != nil {
			t.Fatal(err)
		}
		rotated := config
		rotated.UACDomainAccountActiveKey = "v2"
		rotated.UACDomainAccountKeyRefs = map[string]string{"v1": "synthetic-uac-key-v1", "v2": "synthetic-uac-key-v2"}
		_ = vault.Put("synthetic-uac-key-v2", base64.StdEncoding.EncodeToString([]byte(strings.Repeat("b", 32))))
		if err := RenewHAContract(rotated, db2, vault); err != nil {
			t.Fatal(err)
		}
		if _, err := one.registerUACDomainAccount(employeeID, account, syntheticOperatorIdentity); err == nil || err.Error() != "HA_CONTRACT_MISMATCH" {
			t.Fatalf("stale registrar was not fenced after rotation: %v", err)
		}
		one, err = NewApp(rotated, db, vault, provider)
		if err != nil {
			t.Fatal(err)
		}
		two, err := NewApp(rotated, db2, vault, provider)
		if err != nil {
			t.Fatal(err)
		}
		wrong := &MemoryVault{Values: map[string]string{
			"test-signing": vault.Values["test-signing"], "test-encryption": vault.Values["test-encryption"],
			"synthetic-uac-key-v1": base64.StdEncoding.EncodeToString([]byte(strings.Repeat("x", 32))),
			"synthetic-uac-key-v2": vault.Values["synthetic-uac-key-v2"],
		}}
		if _, err := NewApp(rotated, db2, wrong, provider); err == nil || err.Error() != "HA_CONTRACT_MISMATCH" {
			t.Fatalf("replica with wrong key was admitted: %v", err)
		}
		withoutOld := rotated
		withoutOld.UACDomainAccountKeyRefs = map[string]string{"v2": "synthetic-uac-key-v2"}
		if err := RenewHAContract(withoutOld, db2, vault); err == nil || err.Error() != "UAC_DOMAIN_ACCOUNT_KEY_MISMATCH" {
			t.Fatalf("renewal retired a key with existing registrations: %v", err)
		}
		if _, err := two.registerUACDomainAccount(admin, account, syntheticOperatorIdentity); err == nil || err.Error() != "REVISION_CONFLICT" {
			t.Fatalf("historical key was not reserved after rotation: %v", err)
		}
		if _, err := two.registerUACDomainAccount(employeeID, account, syntheticOperatorIdentity); err != nil {
			t.Fatalf("historical registration lost after rotation: %v", err)
		}
		first := oidcIdentity{Subject: "synthetic-first", PreferredUsername: account}
		second := oidcIdentity{Subject: "synthetic-second", PreferredUsername: account}
		ready := make(chan struct{})
		results := make(chan error, 2)
		bind := func(app *App, identity oidcIdentity) {
			<-ready
			_, err := bindDomainFixture(app, app.DB, identity, map[string]any{"preferred_username": account})
			results <- err
		}
		go bind(one, first)
		go bind(two, second)
		close(ready)
		succeeded := 0
		for range 2 {
			err := <-results
			var api *APIError
			if err == nil {
				succeeded++
			} else if !errors.As(err, &api) || api.Code != "EMPLOYEE_NOT_PROVISIONED" {
				t.Fatalf("unexpected binding error: %v", err)
			}
		}
		var count int64
		if err := db2.Model(&IdentityMapping{}).Where("employee_id = ?", employeeID).Count(&count).Error; err != nil || count != 1 || succeeded != 1 {
			t.Fatalf("expected exactly one successful binding, successes=%d rows=%d err=%v", succeeded, count, err)
		}
		t.Run("RevokeVersusFirstBinding", func(t *testing.T) {
			if c.DatabaseDriver == "sqlite" {
				t.Skip("independent connection pools required")
			}
			const target = "synthetic-uac-revoke-race"
			const domain = "synthetic.revoke-race"
			if err := db.Create(&Employee{ID: target, Name: "Synthetic", Status: "ACTIVE", Revision: 1}).Error; err != nil {
				t.Fatal(err)
			}
			version, err := one.registerUACDomainAccount(target, domain, syntheticOperatorIdentity)
			if err != nil {
				t.Fatal(err)
			}

			located, resume := make(chan struct{}), make(chan struct{})
			bindResult := make(chan error, 1)
			var pauseOnce sync.Once
			const callback = "test:pause_uac_registration_locator"
			if err := db2.Callback().Query().After("gorm:query").Register(callback, func(tx *gorm.DB) {
				if rows, ok := tx.Statement.Dest.(*[]UACDomainAccount); ok && len(*rows) == 1 && (*rows)[0].RegistrationID == version {
					pauseOnce.Do(func() { close(located) })
					<-resume
				}
			}); err != nil {
				t.Fatal(err)
			}
			defer func() { _ = db2.Callback().Query().Remove(callback) }()
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			go func() {
				_, err := bindDomainFixture(two, two.DB.WithContext(ctx), oidcIdentity{
					Subject: "synthetic-stale-login", PreferredUsername: domain,
				}, nil)
				bindResult <- err
			}()

			select {
			case <-located:
			case <-ctx.Done():
				close(resume)
				<-bindResult
				t.Fatal("binding did not reach the registration locator")
			}
			err = one.revokeUACDomainAccount(target, version, "REGISTRATION_WITHDRAWN", syntheticOperatorIdentity)
			var replacement string
			if err == nil {
				replacement, err = one.registerUACDomainAccount(target, domain, syntheticOperatorIdentity)
			}
			close(resume)
			bindErr := <-bindResult
			if err != nil || replacement == version || replacement == "" {
				t.Fatalf("revocation/re-registration failed: %q %v", replacement, err)
			}
			if bindErr == nil || bindErr.Error() != "EMPLOYEE_NOT_PROVISIONED" {
				t.Fatalf("stale in-flight binding crossed registration versions: %v", bindErr)
			}
			if _, err := bindDomainFixture(two, two.DB, oidcIdentity{
				Subject: "synthetic-current-login", PreferredUsername: domain,
			}, nil); err != nil {
				t.Fatal(err)
			}
			if err := one.revokeUACDomainAccount(target, replacement, "REGISTRATION_WITHDRAWN", syntheticOperatorIdentity); err == nil || err.Error() != "REVISION_CONFLICT" {
				t.Fatalf("revocation after successful binding: %v", err)
			}
		})

	})
	t.Run("WarehouseFinalizerPreservesConfirmedReadback", func(t *testing.T) {
		mgWrite(t, a1, "POST", "/warehouse/datasets", map[string]any{
			"dataset_id": "daily", "schema_version": "1", "brand_field": "brand",
			"fields": map[string]FieldSpec{"brand": {Type: "string"}, "amount": {Type: "decimal", Nullable: true}},
		}, 200)
		adapter := NewSyntheticWarehouse()
		body := warehouseBody(adapter, brand)
		body["application_id"] = appID
		checkWarehouseFinalizerPreservesConfirmedReadback(t, a1, a2, "admin", brand, body, adapter)
	})
	t.Run("OperationReceiptAcrossPools", func(t *testing.T) {
		a1, a2 = runOperationReceiptPortability(t, c, db, db2, vault, provider)
	})
	t.Run("OperationReceiptUnboundReplay", func(t *testing.T) {
		checkUnboundReceiptReplay(t, a1, a2, brand, appID)
	})
	t.Run("OperationReceiptUnknownRecovery", func(t *testing.T) {
		checkUnknownReceiptRecovery(t, a1, a2)
	})
	t.Run("ClosedConnectionFails503", func(t *testing.T) {
		pool, _ := db.DB()
		if err := pool.Close(); err != nil {
			t.Fatal("test pool closure failed")
		}
		request := httptest.NewRequest("GET", "/api/core/v1/brands/"+brand+"/application-openings", nil)
		request.Header.Set("X-Synthetic-Identity", "admin")
		response := httptest.NewRecorder()
		a1.ServeHTTP(response, request)
		var body map[string]any
		if response.Code != 503 || json.Unmarshal(response.Body.Bytes(), &body) != nil {
			t.Fatal("closed database did not fail closed")
		}
		envelope, ok := body["error"].(map[string]any)
		if !ok || envelope["code"] != "DEPENDENCY_UNAVAILABLE" || envelope["retryable"] != false || envelope["outcome"] != "NOT_APPLIED" {
			t.Fatal("database fault envelope mismatch")
		}
		// Only this node's pool was closed, not the server: the peer can still
		// read committed state. This is not server outage/failover proof.
		if c.DatabaseDriver != "sqlite" {
			mgRequest(t, a2, "GET", "/brands/"+brand+"/application-openings", "admin", "", nil, 200)
		}
	})
}

// The same scenarios run with separate pools on approved real engines.
// On SQLite the shared pool serializes writes and only establishes outcomes.
func runAutomationConcurrencyTests(t *testing.T, a1, a2 *App, admin, brand, appID string) {
	t.Helper()
	seed := func(t *testing.T, state string, expires time.Time) Execution {
		t.Helper()
		rid := newID()
		heartbeat := now()
		resource := Resource{
			ID: rid, OwnerSubject: rid, Kind: "SERVER_WORKER", Generation: 1,
			RuntimeVersion: "1.0.0", State: "BUSY", Revision: 1, LastHeartbeat: &heartbeat,
		}
		execution := Execution{
			ID: newID(), SourceApplication: "ops-p1-data", EmployeeID: admin, BrandID: brand,
			AccountRef: newID(), Kind: "SERVER_WORKER", Envelope: map[string]any{"application_id": appID, "task_id": newID()},
			State: state, Revision: 1, ResourceID: rid, LeaseID: newID(), Fence: 1,
			LeaseExpiresAt: &expires, ExpiresAt: now().Add(time.Hour),
		}
		for _, row := range []any{&resource, &execution, &AccountLock{AccountRef: execution.AccountRef, ExecutionID: execution.ID, Fence: execution.Fence}} {
			if err := a1.DB.Create(row).Error; err != nil {
				t.Fatalf("automation fixture insert failed: %v", err)
			}
		}
		a1.Identity.(*SyntheticIdentity).Principals[rid] = Principal{Subject: rid, Kind: "resource", ResourceID: rid, ResourceGeneration: 1}
		return execution
	}
	assertHeld := func(t *testing.T, fixture Execution, expectedState, resourceState string) Execution {
		t.Helper()
		var execution Execution
		var resource Resource
		var account AccountLock
		if err := a2.DB.First(&execution, "id = ?", fixture.ID).Error; err != nil {
			t.Fatalf("execution readback: %v", err)
		}
		if err := a2.DB.First(&resource, "id = ?", fixture.ResourceID).Error; err != nil {
			t.Fatalf("resource readback: %v", err)
		}
		if err := a2.DB.First(&account, "account_ref = ?", fixture.AccountRef).Error; err != nil {
			t.Fatalf("account readback: %v", err)
		}
		if execution.State != expectedState || resource.State != resourceState {
			t.Fatalf("execution/resource states %s/%s, want %s/%s", execution.State, resource.State, expectedState, resourceState)
		}
		if execution.ResourceID != fixture.ResourceID || execution.LeaseID != fixture.LeaseID || execution.Fence != fixture.Fence ||
			account.ExecutionID != fixture.ID || account.Fence != fixture.Fence {
			t.Fatal("execution assignment or account ownership changed during the race")
		}
		return execution
	}

	t.Run("AutomationRenewVersusRevoke", func(t *testing.T) {
		ex := seed(t, "RUNNING", now().Add(time.Minute))
		renew, revoke := runAutomationRequestPair(t, a1, a2,
			automationRaceRequest{"/automation/executions/" + ex.ID + "/lease-renewals", ex.ResourceID, armLease{
				ResourceID: ex.ResourceID, Generation: 1, LeaseID: ex.LeaseID, Fence: ex.Fence, Revision: ex.Revision, Key: newID(),
			}},
			automationRaceRequest{"/automation/resources/" + ex.ResourceID + "/revocations", "admin", map[string]any{
				"expected_revision": 1, "reason_code": "synthetic", "idempotency_key": newID(),
			}},
		)
		if revoke.status != http.StatusOK {
			t.Fatalf("revocation failed: %+v", revoke)
		}
		if renew.status != http.StatusOK && (renew.status != http.StatusForbidden || renew.code != "PERMISSION_DENIED") {
			t.Fatalf("renewal did not serialize with revocation: %+v", renew)
		}
		assertHeld(t, ex, "OUTCOME_UNKNOWN", "REVOKED")
	})

	t.Run("AutomationClaimVersusReconcile", func(t *testing.T) {
		ex := seed(t, "RUNNING", now().Add(-time.Minute))
		claim, reconcile := runAutomationRequestPair(t, a1, a2,
			automationRaceRequest{"/automation/resources/" + ex.ResourceID + "/claims", ex.ResourceID, armClaim{Generation: 1, Revision: 1, Key: newID()}},
			automationRaceRequest{"/automation/reconciliations", "admin", map[string]any{"limit": 100}},
		)
		if reconcile.status != http.StatusOK {
			t.Fatalf("reconciliation failed: %+v", reconcile)
		}
		if (claim.status != http.StatusServiceUnavailable || claim.code != "OUTCOME_UNKNOWN") &&
			(claim.status != http.StatusForbidden || claim.code != "PERMISSION_DENIED") {
			t.Fatalf("claim bypassed expired assignment isolation: %+v", claim)
		}
		assertHeld(t, ex, "OUTCOME_UNKNOWN", "QUARANTINED")
	})

	t.Run("AutomationReconcileRechecksHeartbeat", func(t *testing.T) {
		busy := seed(t, "RUNNING", now().Add(time.Minute))
		stale := now().Add(-time.Duration(a1.Config.HeartbeatSeconds+10) * time.Second)
		ready := Resource{ID: newID(), Kind: "SERVER_WORKER", State: "READY", Revision: 1, LastHeartbeat: &stale}
		if err := a1.DB.Create(&ready).Error; err != nil {
			t.Fatalf("ready fixture insert failed: %v", err)
		}
		if err := a1.DB.Model(&Resource{}).Where("id = ?", busy.ResourceID).UpdateColumn("last_heartbeat", stale).Error; err != nil {
			t.Fatalf("busy fixture heartbeat failed: %v", err)
		}

		// Refresh the candidates after discovery, before reconciliation consumes
		// them. Inject inside the transaction to cover SQLite without a second
		// physical connection or timing-dependent sleeps.
		refreshed := false
		const callback = "test:refresh_discovered_heartbeat"
		err := a1.DB.Callback().Query().After("gorm:query").Register(callback, func(tx *gorm.DB) {
			if refreshed || tx.Error != nil || tx.Statement.Table != "resources" ||
				!strings.Contains(tx.Statement.SQL.String(), "last_heartbeat IS NULL") {
				return
			}
			refreshed = true
			err := tx.Session(&gorm.Session{NewDB: true}).Model(&Resource{}).
				Where("id IN ?", []string{busy.ResourceID, ready.ID}).UpdateColumn("last_heartbeat", now()).Error
			if err != nil {
				tx.AddError(err)
			}
		})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			if err := a1.DB.Callback().Query().Remove(callback); err != nil {
				t.Error(err)
			}
		})
		mgRequest(t, a1, "POST", "/automation/reconciliations", "admin", "", map[string]any{"limit": 100}, http.StatusOK)
		if !refreshed {
			t.Fatal("heartbeat refresh did not run after candidate discovery")
		}
		assertHeld(t, busy, "RUNNING", "BUSY")
		var current Resource
		if err := a2.DB.First(&current, "id = ?", ready.ID).Error; err != nil || current.State != "READY" || current.Revision != ready.Revision {
			t.Fatalf("fresh READY heartbeat was ignored: state=%s revision=%d error=%v", current.State, current.Revision, err)
		}
	})

	t.Run("AutomationCancelVersusTrustedRecovery", func(t *testing.T) {
		ex := seed(t, "OUTCOME_UNKNOWN", now().Add(-time.Minute))
		a2.RecoveryVerifier = &testRecoveryVerifier{ExecutionID: ex.ID, Reference: "trusted-outcome", State: "FAILED"}
		t.Cleanup(func() { a2.RecoveryVerifier = nil })
		cancel, recover := runAutomationRequestPair(t, a1, a2,
			automationRaceRequest{"/automation/executions/" + ex.ID + "/cancellations", "admin", map[string]any{
				"brand_id": brand, "expected_revision": ex.Revision, "reason_code": "synthetic", "idempotency_key": newID(),
			}},
			automationRaceRequest{"/automation/executions/" + ex.ID + "/reconciliations", "admin", map[string]any{
				"brand_id": brand, "expected_revision": ex.Revision, "verified_outcome_ref": "trusted-outcome", "idempotency_key": newID(),
			}},
		)
		if recover.status != http.StatusOK {
			t.Fatalf("verified recovery was lost: %+v", recover)
		}
		if cancel.status != http.StatusOK && (cancel.status != http.StatusConflict || !contains([]string{"REVISION_CONFLICT", "INVALID_STATE_TRANSITION"}, cancel.code)) {
			t.Fatalf("unexpected cancellation response: %+v", cancel)
		}
		if got := assertHeld(t, ex, "FAILED", "QUARANTINED"); got.RecoveryRef != "trusted-outcome" {
			t.Fatal("verified outcome reference was lost")
		}
	})
}

type automationRaceRequest struct {
	path, actor string
	body        any
}

type automationRaceResponse struct {
	status int
	code   string
}

func runAutomationRequestPair(t *testing.T, a1, a2 *App, r1, r2 automationRaceRequest) (automationRaceResponse, automationRaceResponse) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	start := make(chan struct{})
	responses := [2]automationRaceResponse{}
	var wg sync.WaitGroup
	for i, request := range []automationRaceRequest{r1, r2} {
		payload, err := json.Marshal(request.body)
		if err != nil {
			t.Fatal(err)
		}
		app := []*App{a1, a2}[i]
		req := httptest.NewRequestWithContext(ctx, http.MethodPost, "/api/core/v1"+request.path, bytes.NewReader(payload))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-Synthetic-Identity", request.actor)
		wg.Go(func() {
			<-start
			w := httptest.NewRecorder()
			app.ServeHTTP(w, req)
			var body struct {
				Error struct{ Code string } `json:"error"`
			}
			if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
				t.Errorf("invalid response from %s: %v", request.path, err)
			}
			responses[i] = automationRaceResponse{status: w.Code, code: body.Error.Code}
		})
	}
	close(start)
	wg.Wait()
	return responses[0], responses[1]
}

func bindDomainFixture(a *App, db *gorm.DB, identity oidcIdentity, profile map[string]any) (Employee, error) {
	var method string
	return a.matchUACDomainAccount(db, identity, profile, &logging.LoginDetail{}, &method)
}
