package core

import (
	"context"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestInspectLocalFilesReportsOnlyUnindexedStorageKeys(t *testing.T) {
	app := testApp(t)
	indexed, candidate := strings.Repeat("a", 32), strings.Repeat("b", 32)
	for _, key := range []string{indexed, candidate, "unrelated.txt"} {
		if err := os.WriteFile(filepath.Join(app.Config.StorageRoot, key), []byte("synthetic"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Mkdir(filepath.Join(app.Config.StorageRoot, strings.Repeat("c", 32)), 0700); err != nil {
		t.Fatal(err)
	}
	if err := app.DB.Create(&FileRecord{ID: "historical-file", StorageKey: indexed, LineageID: "lineage", Version: 1}).Error; err != nil {
		t.Fatal(err)
	}
	result, err := InspectLocalFiles(context.Background(), app.Config, app.DB)
	if err != nil || !slices.Equal(result, []string{candidate}) {
		t.Fatalf("unexpected inventory: %v, %v", result, err)
	}
	for _, key := range []string{indexed, candidate} {
		if _, err := os.Stat(filepath.Join(app.Config.StorageRoot, key)); err != nil {
			t.Fatal(err)
		}
	}
	config := app.Config
	config.Mode = "production"
	if _, err := InspectLocalFiles(context.Background(), config, app.DB); err == nil {
		t.Fatal("production inventory was allowed")
	}
}

func TestFileInventorySQLiteCannotCreateMissingDatabase(t *testing.T) {
	missing := filepath.Join(t.TempDir(), "missing.db")
	databasePath := filepath.ToSlash(missing)
	if !strings.HasPrefix(databasePath, "/") {
		databasePath = "/" + databasePath
	}
	uri := url.URL{Scheme: "file", Path: databasePath}
	config := Config{Mode: "test", DatabaseDriver: "sqlite", DatabaseDSN: missing, EnableLocal: true, StorageRoot: t.TempDir()}
	if err := ValidateFileInventoryConfig(config); err == nil {
		t.Fatal("inventory accepted a writable DSN")
	}
	uri.RawQuery = "mode=ro"
	config.DatabaseDSN = uri.String()
	if err := ValidateFileInventoryConfig(config); err == nil {
		t.Fatal("read-only inventory accepted a nonexistent database")
	}
	if _, err := os.Stat(missing); !os.IsNotExist(err) {
		t.Fatalf("unexpected database path state: %v", err)
	}
}

func TestFileInventoryAcceptsExistingReadOnlySQLite(t *testing.T) {
	path := filepath.Join(t.TempDir(), "inventory.db")
	config := Config{Mode: "test", DatabaseDriver: "sqlite", DatabaseDSN: path, EnableLocal: true, StorageRoot: t.TempDir()}
	fixture, err := OpenDB(config, &MemoryVault{})
	if err != nil {
		t.Fatal(err)
	}
	pool, err := fixture.DB()
	if err != nil {
		t.Fatal(err)
	}
	if err := fixture.Exec("CREATE TABLE inventory_fixture (id integer)").Error; err != nil {
		_ = pool.Close()
		t.Fatal(err)
	}
	if err := pool.Close(); err != nil {
		t.Fatal(err)
	}
	databasePath := filepath.ToSlash(path)
	if !strings.HasPrefix(databasePath, "/") {
		databasePath = "/" + databasePath
	}
	uri := url.URL{Scheme: "file", Path: databasePath, RawQuery: "mode=ro"}
	config.DatabaseDSN = uri.String()
	if err := ValidateFileInventoryConfig(config); err != nil {
		t.Fatal(err)
	}
	readOnly, err := OpenDB(config, &MemoryVault{})
	if err != nil {
		t.Fatal(err)
	}
	pool, err = readOnly.DB()
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	if err := readOnly.Exec("INSERT INTO inventory_fixture (id) VALUES (1)").Error; err == nil {
		t.Fatal("inventory connection permitted a write")
	}
}

func TestFileInventoryValidatesIsolatedServerTargets(t *testing.T) {
	t.Setenv("PGSERVICE", "")
	cases := []struct {
		name, mode, driver, dsn string
		allowed                 bool
	}{
		{"mysql isolated", "test", "mysql", "fixture@tcp(127.0.0.1:3306)/ops_core_test_inventory?tls=true&charset=utf8mb4", true},
		{"mysql IPv6", "test", "mysql", "fixture@tcp([::1]:3306)/ops_core_test_inventory", true},
		{"mysql remote", "test", "mysql", "fixture@tcp(example.invalid:3306)/ops_core_test_inventory", false},
		{"mysql implicit address", "test", "mysql", "fixture@/ops_core_test_inventory", false},
		{"mysql implicit port", "test", "mysql", "fixture@tcp(127.0.0.1)/ops_core_test_inventory", false},
		{"mysql DNS alias", "test", "mysql", "fixture@tcp(localhost:3306)/ops_core_test_inventory", false},
		{"mysql non-test database", "test", "mysql", "fixture@tcp(127.0.0.1:3306)/ops_core_db", false},
		{"mysql prefix only", "test", "mysql", "fixture@tcp(127.0.0.1:3306)/ops_core_test_", false},
		{"mysql wrong mode", "local", "mysql", "fixture@tcp(127.0.0.1:3306)/ops_core_test_inventory", false},
		{"mysql socket", "test", "mysql", "fixture@unix(/tmp/mysql.sock)/ops_core_test_inventory", false},
		{"mysql unsafe driver option", "test", "mysql", "fixture@tcp(127.0.0.1:3306)/ops_core_test_inventory?allowFallbackToPlaintext=true", false},
		{"mysql duplicate TLS", "test", "mysql", "fixture@tcp(127.0.0.1:3306)/ops_core_test_inventory?tls=true&tls=true", false},
		{"postgres isolated", "test", "postgres", "postgres://fixture@127.0.0.1:5432/ops_core_test_inventory?sslmode=require", true},
		{"postgres IPv6", "test", "postgres", "postgresql://fixture@[::1]:5432/ops_core_test_inventory?sslmode=verify-full&connect_timeout=3", true},
		{"postgres remote", "test", "postgres", "postgres://fixture@example.invalid:5432/ops_core_test_inventory?sslmode=require", false},
		{"postgres non-test database", "test", "postgres", "postgres://fixture@127.0.0.1:5432/ops_core_db?sslmode=require", false},
		{"postgres wrong mode", "local", "postgres", "postgres://fixture@127.0.0.1:5432/ops_core_test_inventory?sslmode=require", false},
		{"postgres query host", "test", "postgres", "postgres://fixture@127.0.0.1:5432/ops_core_test_inventory?sslmode=require&host=example.invalid", false},
		{"postgres host list", "test", "postgres", "postgres://fixture@127.0.0.1:5432,example.invalid:5432/ops_core_test_inventory?sslmode=require", false},
		{"postgres port omitted", "test", "postgres", "postgres://fixture@127.0.0.1/ops_core_test_inventory?sslmode=require", false},
		{"postgres service", "test", "postgres", "postgres://fixture@127.0.0.1:5432/ops_core_test_inventory?sslmode=require&service=fixture", false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			config := Config{Mode: tc.mode, DatabaseDriver: tc.driver, DatabaseDSN: tc.dsn, DatabaseSecretRef: "synthetic-unused-reference", EnableLocal: true, StorageRoot: t.TempDir()}
			if err := ValidateFileInventoryConfig(config); (err == nil) != tc.allowed {
				t.Fatalf("allowed=%t, validation error=%v", tc.allowed, err)
			}
		})
	}
	t.Setenv("PGSERVICE", "synthetic-service")
	config := Config{Mode: "test", DatabaseDriver: "postgres", DatabaseDSN: "postgres://fixture@127.0.0.1:5432/ops_core_test_inventory?sslmode=require", DatabaseSecretRef: "synthetic-unused-reference", EnableLocal: true, StorageRoot: t.TempDir()}
	if err := ValidateFileInventoryConfig(config); err == nil {
		t.Fatal("inventory permitted ambient PostgreSQL service settings")
	}
}
