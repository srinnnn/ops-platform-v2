package core

import (
	"errors"
	"os"
	"path/filepath"

	"gorm.io/gorm"
)

const ANFEmployeeToolkitDirectory = "/opt/ops-core-release/pilot-toolkits/anf-employee"

type anfToolkitRelease struct {
	active       HAContract
	predecessors [3]HAContract
	directory    string
}

func (a *App) anfToolkitActive(tx *gorm.DB, scope toolkitScope) (bool, error) {
	if a.anfToolkits == nil || scope.catalogApplication() != anfHcoToolkitApp {
		return false, nil
	}
	current, err := readFiveRegistration(tx, false)
	if err != nil {
		return false, err
	}
	if current == a.anfToolkits.active {
		return !scope.employeeImage, nil
	}
	for _, old := range a.anfToolkits.predecessors {
		if current == old {
			return false, nil
		}
	}
	return false, fail("TOOLKIT_RELEASE_UNKNOWN", 503)
}

func openANFEmployeeCatalog(directory, brand string) (*os.Root, error) {
	name := "anf"
	if brand == hcoToolkitBrand {
		name = "hco"
	} else if brand != anfToolkitBrand {
		return nil, fail("PERMISSION_DENIED", 403)
	}
	location := filepath.Join(directory, name)
	info, err := os.Lstat(location)
	if err != nil || !info.IsDir() {
		return nil, fail("TOOLKIT_IMAGE_DIRECTORY_INVALID", 503)
	}
	return os.OpenRoot(location)
}

func (a *App) toolkitRoot(scope toolkitScope, employeeRelease bool) (*os.Root, error) {
	if scope.employeeImage {
		directory := ANFEmployeeToolkitDirectory
		if a.anfToolkits != nil {
			directory = a.anfToolkits.directory
		}
		return openANFEmployeeCatalog(directory, scope.brand)
	}
	if !employeeRelease {
		if scope.application == anfHcoDailyWorkspaceApp {
			return nil, nil
		}
		return a.openToolkit(scope)
	}
	return openANFEmployeeCatalog(a.anfToolkits.directory, scope.brand)
}

// Preflight is read-only, before taking the registration lock. The single PG
// registration commit selects both brand directories for every serving replica.
func VerifyANFEmployeeToolkits(c Config, directory string, activate bool) error {
	app := App{Config: c, anfToolkits: &anfToolkitRelease{directory: directory}}
	worker := ""
	for _, brand := range []string{anfToolkitBrand, hcoToolkitBrand} {
		scope := app.applicationToolkitScope(brand, anfHcoToolkitApp)
		if _, err := app.verifyEmployeeCatalog(scope, false); err != nil {
			return err
		}
		if activate {
			sha, err := app.verifyEmployeeCatalog(scope, true)
			if err != nil {
				return err
			}
			if worker != "" && sha != worker {
				return errors.New("employee toolkit versions disagree")
			}
			worker = sha
		}
	}
	return nil
}

func (a *App) verifyEmployeeCatalog(scope toolkitScope, active bool) (string, error) {
	root, err := a.toolkitRoot(scope, active)
	if err != nil {
		return "", err
	}
	if root == nil {
		return "", errors.New("employee toolkit directory missing")
	}
	defer root.Close()
	entries, err := readToolkit(root, scope)
	if err != nil {
		return "", err
	}
	if len(entries) != len(scope.components) {
		return "", errors.New("employee toolkit component missing")
	}
	for _, item := range entries {
		path := item.SHA256 + ".zip"
		info, e := root.Lstat(path)
		if e != nil || !info.Mode().IsRegular() {
			return "", errors.New("employee toolkit package missing")
		}
		file, e := root.Open(path)
		if e != nil {
			return "", e
		}
		e = verifyArchiveOriginal(file, FileRecord{SHA256: item.SHA256, Size: item.Size})
		_ = file.Close()
		if e != nil {
			return "", e
		}
	}
	return entries[p4PilotWorkerID].SHA256, nil
}
