package core

import (
	"context"
	"io"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"

	mysqldriver "github.com/go-sql-driver/mysql"
	"gorm.io/gorm"
)

// ValidateFileInventoryConfig validates the CLI target before credentials or database access.
func ValidateFileInventoryConfig(c Config) error {
	if err := checkFileInventoryScope(c); err != nil {
		return err
	}
	if c.DatabaseDriver == "sqlite" && c.Mode == "test" {
		return validateInventorySQLite(c.DatabaseDSN)
	}
	if c.Mode != "test" || c.DatabaseSecretRef == "" || c.HA != nil {
		return fail("FILE_INVENTORY_ISOLATED_TARGET_REQUIRED", 422)
	}
	switch c.DatabaseDriver {
	case "mysql":
		if inventoryMySQLTarget(c.DatabaseDSN) {
			return nil
		}
	case "postgres":
		if inventoryPostgresTarget(c.DatabaseDSN) {
			return nil
		}
	}
	return fail("FILE_INVENTORY_ISOLATED_TARGET_REQUIRED", 422)
}

func validateInventorySQLite(raw string) error {
	return validateLocalSQLiteFile(raw, "ro")
}

// ValidateFileUploadRecoveryConfig verifies the maintenance target before OpenDB.
func ValidateFileUploadRecoveryConfig(c Config) error {
	if c.DatabaseDriver == "sqlite" && c.Mode == "test" {
		if err := checkFileInventoryScope(c); err != nil {
			return err
		}
		return validateLocalSQLiteFile(c.DatabaseDSN, "rw")
	}
	return ValidateFileInventoryConfig(c)
}

func validateLocalSQLiteFile(raw, requiredMode string) error {
	invalid := fail("FILE_INVENTORY_SQLITE_READ_ONLY_REQUIRED", 422)
	if requiredMode == "rw" {
		invalid = fail("FILE_UPLOAD_RECOVERY_SQLITE_READ_WRITE_REQUIRED", 422)
	}
	dsn, err := url.Parse(raw)
	if err != nil || dsn.Scheme != "file" || dsn.Host != "" || dsn.User != nil || dsn.Fragment != "" {
		return invalid
	}
	parameters, err := url.ParseQuery(dsn.RawQuery)
	mode := parameters["mode"]
	if err != nil || len(parameters) != 1 || len(mode) != 1 || mode[0] != requiredMode {
		return invalid
	}
	path := dsn.Path
	if dsn.Opaque != "" {
		path, err = url.PathUnescape(dsn.Opaque)
		if err != nil {
			return invalid
		}
	}
	if path == "" || path == ":memory:" || strings.HasPrefix(filepath.ToSlash(path), "//") {
		return invalid
	}
	// A file URI encodes an absolute Windows drive path as /C:/...
	if strings.HasPrefix(path, "/") && filepath.VolumeName(path[1:]) != "" {
		path = path[1:]
	}
	path, err = filepath.Abs(path)
	if err != nil || strings.HasPrefix(filepath.ToSlash(path), "//") {
		return invalid
	}
	if err := checkStoragePath(path); err != nil {
		return invalid
	}
	info, err := os.Stat(path)
	if err != nil || !info.Mode().IsRegular() {
		return invalid
	}
	return nil
}

var inventoryDatabaseName = regexp.MustCompile(`^ops_core_test_[A-Za-z0-9_]+$`)

func inventoryDatabaseTarget(host, port, database string, maxName int) bool {
	number, err := strconv.Atoi(port)
	return (host == "127.0.0.1" || host == "::1") && err == nil && number >= 1 && number <= 65535 &&
		len(database) <= maxName && inventoryDatabaseName.MatchString(database)
}

func inventoryMySQLTarget(raw string) bool {
	dsn, err := mysqldriver.ParseDSN(raw)
	if err != nil || dsn.Net != "tcp" || dsn.User == "" || dsn.Passwd != "" || dsn.MultiStatements || dsn.AllowAllFiles {
		return false
	}
	separator := strings.LastIndexByte(raw, '/')
	if separator < 0 {
		return false
	}
	prefix, databaseAndQuery := raw[:separator], raw[separator+1:]
	_, transport, _ := strings.Cut(prefix, "@")
	if transport != "tcp("+dsn.Addr+")" {
		return false
	}
	host, port, err := net.SplitHostPort(dsn.Addr)
	if err != nil || !inventoryDatabaseTarget(host, port, dsn.DBName, 64) {
		return false
	}
	for key := range dsn.Params {
		if key != "charset" {
			return false
		}
	}
	// Allow only the documented connection options. Arbitrary MySQL parameters
	// can act as session variables, and recognized driver options may not appear in Params.
	_, query, hasQuery := strings.Cut(databaseAndQuery, "?")
	if !hasQuery {
		return true
	}
	parameters, err := url.ParseQuery(query)
	if err != nil {
		return false
	}
	for key, values := range parameters {
		if len(values) != 1 {
			return false
		}
		switch key {
		case "charset":
			if values[0] != "utf8mb4" {
				return false
			}
		case "tls":
			if values[0] != "true" {
				return false
			}
		default:
			return false
		}
	}
	return true
}

func inventoryPostgresTarget(raw string) bool {
	dsn, err := url.Parse(raw)
	if err != nil || (dsn.Scheme != "postgres" && dsn.Scheme != "postgresql") || dsn.User == nil || dsn.User.Username() == "" ||
		dsn.Fragment != "" || os.Getenv("PGSERVICE") != "" {
		return false
	}
	if _, ok := dsn.User.Password(); ok {
		return false
	}
	host, port, err := net.SplitHostPort(dsn.Host)
	if err != nil || !inventoryDatabaseTarget(host, port, strings.TrimPrefix(dsn.Path, "/"), 63) {
		return false
	}
	parameters, err := url.ParseQuery(dsn.RawQuery)
	if err != nil {
		return false
	}
	for key, values := range parameters {
		if len(values) != 1 || (key != "sslmode" && key != "connect_timeout" && key != "application_name") {
			return false
		}
	}
	if timeout := parameters.Get("connect_timeout"); timeout != "" {
		seconds, err := strconv.Atoi(timeout)
		if err != nil || seconds < 1 || seconds > 30 {
			return false
		}
	}
	switch parameters.Get("sslmode") {
	case "require", "verify-ca", "verify-full":
		return true
	default:
		return false
	}
}

func checkFileInventoryScope(c Config) error {
	if (c.Mode != "local" && c.Mode != "test") || !c.EnableLocal || c.StorageRoot == "" {
		return fail("FILE_ADAPTER_UNAVAILABLE", 503)
	}
	return nil
}

// InspectLocalFiles reports candidate storage keys for manual reconciliation.
func InspectLocalFiles(ctx context.Context, c Config, db *gorm.DB) ([]string, error) {
	if err := checkFileInventoryScope(c); err != nil {
		return nil, err
	}
	root, err := filepath.Abs(c.StorageRoot)
	if err != nil {
		return nil, fail("UNSAFE_STORAGE_PATH", 422)
	}
	if err := checkStoragePath(root); err != nil {
		return nil, err
	}
	directory, err := os.OpenRoot(root)
	if err != nil {
		return nil, fail("DEPENDENCY_UNAVAILABLE", 503)
	}
	defer directory.Close()
	listing, err := directory.Open(".")
	if err != nil {
		return nil, fail("DEPENDENCY_UNAVAILABLE", 503)
	}
	defer listing.Close()

	candidates := []string{}
	db = db.WithContext(ctx)
	for {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		entries, err := listing.ReadDir(128)
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, fail("DEPENDENCY_UNAVAILABLE", 503)
		}
		keys := []string{}
		for _, entry := range entries {
			key := entry.Name()
			if entry.Type().IsRegular() && validUploadKey(key) {
				keys = append(keys, key)
			}
		}
		if len(keys) == 0 {
			continue
		}
		var indexed []string
		if err := db.Model(&FileRecord{}).Where("storage_key IN ?", keys).Pluck("storage_key", &indexed).Error; err != nil {
			return nil, err
		}
		for _, key := range keys {
			if !slices.Contains(indexed, key) {
				candidates = append(candidates, key)
			}
		}
	}
	slices.Sort(candidates)
	return candidates, nil
}
