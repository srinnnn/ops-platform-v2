package core

import (
	"errors"
	"os"
	"path"
	"path/filepath"
	"strings"
)

func (c Config) validateSharedNAS() error {
	if c.SharedNASRoot == "" {
		return nil
	}
	root := c.SharedNASRoot
	validPath := filepath.IsAbs(root) && filepath.Clean(root) == root && filepath.Dir(root) != root
	if c.Mode == "production" {
		validPath = path.IsAbs(root) && path.Clean(root) == root && root != "/" && !strings.Contains(root, "\\")
	}
	if (c.Mode != "production" && c.Mode != "test") || c.EnableLocal || !validPath ||
		(c.Mode == "production" && (c.DatabaseDriver != "postgres" || c.HA == nil)) {
		return errors.New("INVALID_SHARED_NAS_CONFIGURATION")
	}
	return nil
}

func openSharedNAS(c Config) (*os.Root, error) {
	if c.SharedNASRoot == "" {
		return nil, fail("FILE_ADAPTER_UNAVAILABLE", 503)
	}
	if err := checkStoragePath(c.SharedNASRoot); err != nil {
		return nil, err
	}
	root, err := os.OpenRoot(c.SharedNASRoot)
	if err != nil {
		return nil, fail("FILE_ADAPTER_UNAVAILABLE", 503)
	}
	if c.Mode != "test" && !isNASMount(root) {
		_ = root.Close()
		return nil, fail("FILE_ADAPTER_UNAVAILABLE", 503)
	}
	return root, nil
}

func openUploadMaintenanceRoot(c Config) (*os.Root, error) {
	if c.SharedNASRoot != "" {
		return openSharedNAS(c)
	}
	if err := checkFileInventoryScope(c); err != nil {
		return nil, err
	}
	location, err := filepath.Abs(c.StorageRoot)
	if err != nil {
		return nil, fail("UNSAFE_STORAGE_PATH", 422)
	}
	if err := checkStoragePath(location); err != nil {
		return nil, err
	}
	root, err := os.OpenRoot(location)
	if err != nil {
		return nil, fail("DEPENDENCY_UNAVAILABLE", 503)
	}
	return root, nil
}
