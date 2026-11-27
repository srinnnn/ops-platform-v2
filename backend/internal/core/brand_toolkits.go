package core

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"regexp"
	"strconv"
	"time"

	"gorm.io/gorm"
)

const (
	bioreToolkitBrand = "f394db42f21dc0b14546113c6bad3224"
	bioreToolkitApp   = "p4-biore-review"
	bapeToolkitApp    = "p4-bape-price-verification"
	anfHcoToolkitApp  = "p4-anf-hco-review"
	anfToolkitBrand   = "e4df136a99874a164cf5910e8f8921c9"
	hcoToolkitBrand   = "ac21743329a6a4f80f7be4438c19c5ef"
	p4PilotWorkerID   = "p4-pilot-worker"
	p4PilotWorkerName = "P4 本机执行程序"
	toolkitCatalogMax = 64 << 10
)

type toolkitComponent struct {
	ID, Name            string
	hideUntilConfigured bool
}

type toolkitScope struct {
	brand, application, pathPrefix string
	directories                    []string
	components                     []toolkitComponent
	applicationCatalog             bool
}

func bioreToolkitScope(brand string) toolkitScope {
	if brand != bioreToolkitBrand {
		return toolkitScope{}
	}
	return toolkitScope{
		brand: brand, application: bioreToolkitApp,
		pathPrefix:  "/api/core/v1/brand-toolkits/" + brand,
		directories: []string{"brand-toolkits", "brand-toolkits/biore"},
		components: []toolkitComponent{
			{ID: "biore-worker", Name: "碧柔本机执行程序"},
			{ID: "biore-chrome", Name: "碧柔 Chrome 采集插件"},
		},
	}
}

func applicationToolkitScope(brand, application string) toolkitScope {
	if !validID(brand) {
		return toolkitScope{}
	}
	var components []toolkitComponent
	switch application {
	case bapeToolkitApp:
		components = []toolkitComponent{
			{ID: "bape-v24", Name: "BAPE V24 Windows 核验工具"},
			{ID: p4PilotWorkerID, Name: p4PilotWorkerName, hideUntilConfigured: true},
		}
	case anfHcoToolkitApp:
		if brand != anfToolkitBrand && brand != hcoToolkitBrand {
			return toolkitScope{}
		}
		components = []toolkitComponent{
			{ID: "anf-hco-review-tool", Name: "ANF/HCO 活动复查工具"},
			{ID: p4PilotWorkerID, Name: p4PilotWorkerName},
		}
	default:
		return toolkitScope{}
	}
	dir := "brand-toolkits/" + brand
	return toolkitScope{
		brand: brand, application: application,
		pathPrefix:         "/api/core/v1/application-toolkits/" + brand + "/" + application,
		directories:        []string{"brand-toolkits", dir, dir + "/" + application},
		components:         components,
		applicationCatalog: true,
	}
}

var toolkitVersion = regexp.MustCompile(`^[0-9A-Za-z][.0-9A-Za-z_-]{0,63}$`)

type toolkitRelease struct {
	ID      string `json:"id"`
	Version string `json:"version"`
	Size    int64  `json:"size"`
	SHA256  string `json:"sha256"`
}

type brandToolkitCatalog struct {
	BrandID       string           `json:"brand_id"`
	ApplicationID string           `json:"application_id,omitempty"`
	Items         []toolkitRelease `json:"items"`
}

type brandToolkitItem struct {
	ID        string  `json:"id"`
	Name      string  `json:"name"`
	Available bool    `json:"available"`
	Version   *string `json:"version"`
	Size      *int64  `json:"size"`
	SHA256    *string `json:"sha256"`
	Path      *string `json:"path"`
}

func (s toolkitScope) authorize(tx *gorm.DB, p Principal) error {
	if p.Kind != "employee" || s.brand == "" {
		return fail("PERMISSION_DENIED", 403)
	}
	return authorize(tx, p, s.brand, "P4", s.application, "view")
}

func (a *App) openToolkit(scope toolkitScope) (*os.Root, error) {
	if a.Config.SharedNASRoot == "" {
		return nil, nil
	}
	root, err := openSharedNAS(a.Config)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	for _, dir := range scope.directories {
		info, err := root.Lstat(dir)
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		if err != nil || !info.IsDir() {
			return nil, fail("TOOLKIT_CATALOG_INVALID", 503)
		}
	}
	toolkit, err := root.OpenRoot(scope.directories[len(scope.directories)-1])
	if err != nil {
		return nil, fail("DEPENDENCY_UNAVAILABLE", 503)
	}
	return toolkit, nil
}

func readToolkit(root *os.Root, scope toolkitScope) (map[string]toolkitRelease, error) {
	if root == nil {
		return nil, nil
	}
	info, err := root.Lstat("catalog.json")
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	badCatalog := fail("TOOLKIT_CATALOG_INVALID", 503)
	if err != nil || !info.Mode().IsRegular() || info.Size() > toolkitCatalogMax {
		return nil, badCatalog
	}
	f, err := root.Open("catalog.json")
	if err != nil {
		return nil, badCatalog
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, toolkitCatalogMax+1))
	var catalog brandToolkitCatalog
	if err != nil || len(data) > toolkitCatalogMax || json.Unmarshal(data, &catalog) != nil ||
		catalog.BrandID != scope.brand || catalog.Items == nil || len(catalog.Items) > len(scope.components) ||
		(scope.applicationCatalog && catalog.ApplicationID != scope.application) {
		return nil, badCatalog
	}
	components := make(map[string]bool, len(scope.components))
	for _, component := range scope.components {
		components[component.ID] = true
	}
	entries := make(map[string]toolkitRelease, len(catalog.Items))
	for _, item := range catalog.Items {
		if !components[item.ID] {
			return nil, badCatalog
		}
		if _, duplicate := entries[item.ID]; duplicate || !toolkitVersion.MatchString(item.Version) ||
			!validSHA256(item.SHA256) || item.Size <= 0 || item.Size > 1<<31 {
			return nil, badCatalog
		}
		entries[item.ID] = item
	}
	return entries, nil
}

func (a *App) listBioreToolkit(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	return a.listToolkit(tx, p, bioreToolkitScope(r.PathValue("brand_id")))
}

func (a *App) listApplicationToolkit(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	return a.listToolkit(tx, p, applicationToolkitScope(r.PathValue("brand_id"), r.PathValue("application_id")))
}

func (a *App) listToolkit(tx *gorm.DB, p Principal, scope toolkitScope) (any, error) {
	if err := scope.authorize(tx, p); err != nil {
		return nil, err
	}
	root, err := a.openToolkit(scope)
	if err != nil {
		return nil, err
	}
	if root != nil {
		defer root.Close()
	}
	entries, err := readToolkit(root, scope)
	if err != nil {
		return nil, err
	}
	items := make([]brandToolkitItem, 0, len(scope.components))
	for _, component := range scope.components {
		release, configured := entries[component.ID]
		if !configured && component.hideUntilConfigured {
			continue
		}
		item := brandToolkitItem{ID: component.ID, Name: component.Name}
		if configured {
			info, err := root.Lstat(release.SHA256 + ".zip")
			if err == nil && info.Mode().IsRegular() && info.Size() == release.Size {
				path := scope.pathPrefix + "/" + item.ID + "/content"
				item.Available, item.Version, item.Size, item.SHA256, item.Path = true, &release.Version, &release.Size, &release.SHA256, &path
			} else if err != nil && !errors.Is(err, os.ErrNotExist) {
				return nil, fail("DEPENDENCY_UNAVAILABLE", 503)
			}
		}
		items = append(items, item)
	}
	body := map[string]any{"brand_id": scope.brand, "items": items}
	if scope.applicationCatalog {
		body["application_id"] = scope.application
	}
	return Result{Body: body, Headers: map[string]string{"Cache-Control": "private, no-store"}}, nil
}

func (a *App) downloadBioreToolkit(w http.ResponseWriter, r *http.Request) {
	a.downloadToolkit(w, r, bioreToolkitScope(r.PathValue("brand_id")))
}

func (a *App) downloadApplicationToolkit(w http.ResponseWriter, r *http.Request) {
	a.downloadToolkit(w, r, applicationToolkitScope(r.PathValue("brand_id"), r.PathValue("application_id")))
}

func (a *App) downloadToolkit(w http.ResponseWriter, r *http.Request, scope toolkitScope) {
	p, err := a.Identity.Authenticate(a, r)
	if err != nil {
		a.error(w, err)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), uploadDBTimeout)
	err = coreTransaction(a.DB.WithContext(ctx), func(tx *gorm.DB) error {
		if err := checkPrincipalEmployee(tx, p); err != nil {
			return err
		}
		return scope.authorize(tx, p)
	})
	cancel()
	if err != nil {
		a.error(w, err)
		return
	}
	root, err := a.openToolkit(scope)
	if err != nil {
		a.error(w, err)
		return
	}
	if root != nil {
		defer root.Close()
	}
	entries, err := readToolkit(root, scope)
	if err != nil {
		a.error(w, err)
		return
	}
	release, found := entries[r.PathValue("component")]
	if !found {
		a.error(w, fail("COMPONENT_NOT_PUBLISHED", 404))
		return
	}
	name := release.SHA256 + ".zip"
	info, err := root.Lstat(name)
	if errors.Is(err, os.ErrNotExist) {
		a.error(w, fail("COMPONENT_NOT_PUBLISHED", 404))
		return
	}
	if err != nil || !info.Mode().IsRegular() {
		a.error(w, fail("TOOLKIT_FILE_INVALID", 503))
		return
	}
	f, err := root.Open(name)
	if err != nil {
		a.error(w, fail("DEPENDENCY_UNAVAILABLE", 503))
		return
	}
	defer f.Close()
	if err := verifyArchiveOriginal(f, FileRecord{Size: release.Size, SHA256: release.SHA256}); err != nil {
		a.error(w, err)
		return
	}
	ctx, cancel = context.WithTimeout(r.Context(), uploadDBTimeout)
	err = coreTransaction(a.DB.WithContext(ctx), func(tx *gorm.DB) error {
		if err := scope.authorize(lock(tx).Session(&gorm.Session{}), p); err != nil {
			return err
		}
		return audit(tx, p, "file.download", scope.brand, scope.application, "success", map[string]any{
			"component_id": release.ID, "version": release.Version, "sha256": release.SHA256,
		})
	})
	cancel()
	if err != nil {
		a.error(w, err)
		return
	}
	control := http.NewResponseController(w)
	_ = control.SetWriteDeadline(time.Now().Add(uploadBodyTimeout))
	defer control.SetWriteDeadline(time.Time{})
	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("Content-Disposition", `attachment; filename="`+release.ID+"-"+release.Version+`.zip"`)
	w.Header().Set("Content-Length", strconv.FormatInt(release.Size, 10))
	w.Header().Set("X-File-SHA256", release.SHA256)
	w.Header().Set("Cache-Control", "private, no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusOK)
	_, _ = io.CopyN(w, f, release.Size)
}
