package core

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"testing"
	"time"

	"gorm.io/gorm"
)

func bootstrapSQLiteConfig(t *testing.T) Config {
	t.Helper()
	return Config{
		Mode: "test", DatabaseDriver: "sqlite", Issuer: "https://issuer.example.test",
		DatabaseDSN: "file:" + filepath.ToSlash(filepath.Join(t.TempDir(), "bootstrap.sqlite")) + "?_pragma=busy_timeout%285000%29",
	}
}

func openBootstrapDB(t *testing.T, config Config) *gorm.DB {
	t.Helper()
	db, err := OpenDB(config, &MemoryVault{})
	if err != nil {
		t.Fatal(err)
	}
	pool, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = pool.Close() })
	return db
}

func requireBootstrapConflict(t *testing.T, err error) {
	t.Helper()
	var api *APIError
	if !errors.As(err, &api) || api.Status != 409 || api.Code != "BOOTSTRAP_ALREADY_COMPLETED" {
		t.Fatalf("bootstrap replay error = %v, want BOOTSTRAP_ALREADY_COMPLETED/409", err)
	}
}

func TestBootstrapRemainsConsumedAfterRestartAndDemotion(t *testing.T) {
	config := bootstrapSQLiteConfig(t)
	db := openBootstrapDB(t, config)
	if err := Migrate(db); err != nil {
		t.Fatal(err)
	}
	first := &App{Config: config, DB: db}
	if err := first.Bootstrap("bootstrap-first", "Synthetic first admin", config.Issuer, "first-subject"); err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&Employee{}).Where("id = ?", "bootstrap-first").Update("superadmin", false).Error; err != nil {
		t.Fatal(err)
	}
	pool, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	if err := pool.Close(); err != nil {
		t.Fatal(err)
	}

	reopened := openBootstrapDB(t, config)
	second := &App{Config: config, DB: reopened}
	requireBootstrapConflict(t, second.Bootstrap("bootstrap-second", "Synthetic second admin", config.Issuer, "second-subject"))
}

func TestBootstrapIndependentPools(t *testing.T) {
	config := bootstrapSQLiteConfig(t)
	left := openBootstrapDB(t, config)
	right := openBootstrapDB(t, config)
	if err := Migrate(left); err != nil {
		t.Fatal(err)
	}
	requireConcurrentBootstrap(t, config, left, right)
}

func requireConcurrentBootstrap(t *testing.T, config Config, left, right *gorm.DB) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	config.Issuer = "https://issuer.example.test"
	start := make(chan struct{})
	results := make(chan error, 2)
	for i, db := range []*gorm.DB{left, right} {
		go func() {
			<-start
			id := fmt.Sprintf("bootstrap-%d", i+1)
			app := &App{Config: config, DB: db.WithContext(ctx)}
			results <- app.Bootstrap(id, "Synthetic administrator", config.Issuer, id)
		}()
	}
	close(start)
	successes := 0
	for range 2 {
		select {
		case err := <-results:
			if err == nil {
				successes++
			} else {
				requireBootstrapConflict(t, err)
			}
		case <-ctx.Done():
			t.Fatal("bootstrap calls did not complete within the test deadline")
		}
	}
	if successes != 1 {
		t.Fatalf("successful calls = %d, want one", successes)
	}
	var employees []Employee
	if err := right.Find(&employees).Error; err != nil {
		t.Fatal(err)
	}
	var mappings []IdentityMapping
	if err := right.Find(&mappings).Error; err != nil {
		t.Fatal(err)
	}
	if len(employees) != 1 || len(mappings) != 1 || !employees[0].Superadmin || mappings[0].EmployeeID != employees[0].ID {
		t.Fatal("initial employee and identity mapping were not committed exactly once")
	}
}

func TestBootstrapRollsBackGateAndEmployeeOnMappingFailure(t *testing.T) {
	config := bootstrapSQLiteConfig(t)
	db := openBootstrapDB(t, config)
	if err := Migrate(db); err != nil {
		t.Fatal(err)
	}
	injected := errors.New("synthetic identity creation failure")
	const callback = "test:bootstrap_identity_failure"
	if err := db.Callback().Create().Before("gorm:create").Register(callback, func(tx *gorm.DB) {
		if tx.Statement.Table == "identity_mappings" {
			tx.AddError(injected)
		}
	}); err != nil {
		t.Fatal(err)
	}
	app := &App{Config: config, DB: db}
	if err := app.Bootstrap("bootstrap-admin", "Synthetic admin", config.Issuer, "subject"); !errors.Is(err, injected) {
		t.Fatalf("expected injected mapping failure, got %v", err)
	}
	if err := db.Callback().Create().Remove(callback); err != nil {
		t.Fatal(err)
	}
	var gate BootstrapGate
	if err := db.First(&gate, bootstrapGateID).Error; err != nil || gate.Completed {
		t.Fatalf("failed bootstrap consumed gate: %v, %#v", err, gate)
	}
	for _, model := range []any{&Employee{}, &IdentityMapping{}} {
		var count int64
		if err := db.Model(model).Count(&count).Error; err != nil || count != 0 {
			t.Fatalf("partial bootstrap data for %T: %d, %v", model, count, err)
		}
	}
	if err := app.Bootstrap("bootstrap-admin", "Synthetic admin", config.Issuer, "subject"); err != nil {
		t.Fatalf("retry after proven rollback: %v", err)
	}
}

func bootstrapV4Database(t *testing.T) (Config, *gorm.DB) {
	t.Helper()
	config := bootstrapSQLiteConfig(t)
	db := openBootstrapDB(t, config)
	if err := Migrate(db); err != nil {
		t.Fatal(err)
	}
	dropOperationReceiptSchema(t, db)
	if err := db.Migrator().DropTable(&BootstrapGate{}); err != nil {
		t.Fatal(err)
	}
	if err := db.Delete(&SchemaMigration{}, "version = ?", bootstrapSchemaVersion).Error; err != nil {
		t.Fatal(err)
	}
	return config, db
}

func TestBootstrapMigrationSeedsGateFromExistingEmployees(t *testing.T) {
	for _, tc := range []struct {
		name      string
		populated bool
	}{{"empty", false}, {"historical-employee-without-admin", true}} {
		t.Run(tc.name, func(t *testing.T) {
			config, db := bootstrapV4Database(t)
			if tc.populated {
				if err := db.Create(&Employee{ID: "legacy", Name: "Legacy synthetic employee", Status: "INACTIVE", Revision: 3}).Error; err != nil {
					t.Fatal(err)
				}
			}
			if err := Migrate(db); err != nil {
				t.Fatal(err)
			}
			if err := Migrate(db); err != nil {
				t.Fatal(err)
			}
			if err := checkHASchema(db); err != nil {
				t.Fatal(err)
			}
			var gate BootstrapGate
			if err := db.First(&gate, bootstrapGateID).Error; err != nil || gate.Completed != tc.populated {
				t.Fatalf("unexpected migrated gate: %#v, %v", gate, err)
			}
			app := &App{Config: config, DB: db}
			err := app.Bootstrap("bootstrap-admin", "Synthetic admin", config.Issuer, "subject")
			if tc.populated {
				requireBootstrapConflict(t, err)
				var employee Employee
				if err := db.First(&employee, "id = ?", "legacy").Error; err != nil || employee.Revision != 3 || employee.Superadmin || employee.Status != "INACTIVE" {
					t.Fatalf("legacy employee changed: %#v, %v", employee, err)
				}
			} else if err != nil {
				t.Fatalf("empty legacy installation must permit bootstrap: %v", err)
			}
		})
	}
}

func TestBootstrapRejectsMissingSingletonAndPartialMigration(t *testing.T) {
	t.Run("missing-row", func(t *testing.T) {
		config := bootstrapSQLiteConfig(t)
		db := openBootstrapDB(t, config)
		if err := Migrate(db); err != nil {
			t.Fatal(err)
		}
		if err := db.Delete(&BootstrapGate{}, bootstrapGateID).Error; err != nil {
			t.Fatal(err)
		}
		app := &App{Config: config, DB: db}
		err := app.Bootstrap("bootstrap-admin", "Synthetic admin", config.Issuer, "subject")
		if err == nil || err.Error() != "SCHEMA_INCOMPLETE" {
			t.Fatalf("missing gate error = %v", err)
		}
		if err := Migrate(db); err == nil {
			t.Fatal("migration silently recreated missing singleton")
		}
		if err := checkHASchema(db); err == nil {
			t.Fatal("HA accepted missing singleton")
		}
	})
	t.Run("unrecorded-table", func(t *testing.T) {
		_, db := bootstrapV4Database(t)
		if err := db.Migrator().CreateTable(&BootstrapGate{}); err != nil {
			t.Fatal(err)
		}
		if err := Migrate(db); err == nil || err.Error() != "MIGRATION_PARTIAL_REQUIRES_REVIEW" {
			t.Fatalf("partial bootstrap DDL error = %v", err)
		}
	})
}

func TestBootstrapRequiresNonemptyIssuerAndEmptyEmployeeTable(t *testing.T) {
	config := bootstrapSQLiteConfig(t)
	db := openBootstrapDB(t, config)
	if err := Migrate(db); err != nil {
		t.Fatal(err)
	}
	app := &App{Config: Config{}, DB: db}
	var api *APIError
	err := app.Bootstrap("bootstrap-admin", "Synthetic admin", "", "subject")
	if !errors.As(err, &api) || api.Status != 422 {
		t.Fatalf("empty issuer error = %v, want 422", err)
	}
	if err := db.Create(&Employee{ID: "preseeded", Name: "Synthetic employee", Status: "INACTIVE", Revision: 1}).Error; err != nil {
		t.Fatal(err)
	}
	app.Config = config
	requireBootstrapConflict(t, app.Bootstrap("bootstrap-admin", "Synthetic admin", config.Issuer, "subject"))
	var gate BootstrapGate
	if err := db.First(&gate, bootstrapGateID).Error; err != nil || gate.Completed {
		t.Fatalf("refused bootstrap must not consume gate: %#v, %v", gate, err)
	}
}
