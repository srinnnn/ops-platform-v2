package core

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"regexp"
	"slices"
	"strconv"
	"time"

	"gorm.io/gorm"
)

const (
	bioreToolkitBrand = "f394db42f21dc0b14546113c6bad3224"
	bioreToolkitApp   = "p4-biore-review"
	bapeToolkitBrand  = "b3fcfcc319ba669fae2a92780cc62601"
	bapeCollectorID   = "bape-catalog-collector"
	bapeCollectorSHA  = "33a813609e0b5294b022a031e0b8d7773e7f161d84421b9258db412f3cf0c491"
	bapeSetupSHA      = "02e15e52351b36d6695c67bcafa02c1f7f46258f899ae91ce0f1b4fa6e7d969d"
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
	imageBAPE                      bool
	bapeEmployeeImage              bool
	employeeImage                  bool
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

// Keep the Shanghai NAS catalogue until the raw collector has a compatible Functions deployment.
func useLegacyBAPEToolkit(c Config, release string) bool {
	return c.HA != nil && c.HA.ClusterID == sitWorkspaceCluster &&
		c.HA.DeploymentEnvironment == "sit" && release != bapeCollectorSHA
}

func (a *App) applicationToolkitScope(brand, application string) toolkitScope {
	if !validID(brand) {
		return toolkitScope{}
	}
	var components []toolkitComponent
	bapeEmployee := brand == bapeToolkitBrand && a.shanghaiSIT()
	switch application {
	case bapePriceApp, bapeToolkitApp:
		if brand != bapeToolkitBrand || (application == bapePriceApp && !bapeEmployee) {
			return toolkitScope{}
		}
		if bapeEmployee {
			components = []toolkitComponent{{ID: bapeCollectorID, Name: "BAPE 员工执行工具"}}
		} else if a.legacyBAPEToolkit {
			components = []toolkitComponent{
				{ID: "bape-v24", Name: "BAPE V24 Windows 核验工具"},
				{ID: p4PilotWorkerID, Name: p4PilotWorkerName, hideUntilConfigured: true},
			}
		} else {
			components = []toolkitComponent{{ID: bapeCollectorID, Name: "BAPE 商品采集程序"}}
		}
	case sortCollectApp:
		if brand != anfToolkitBrand || !a.shanghaiSIT() {
			return toolkitScope{}
		}
		fallthrough
	case anfHcoToolkitApp, anfHcoDailyWorkspaceApp:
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
		imageBAPE:          bapeEmployee || (application == bapeToolkitApp && !a.legacyBAPEToolkit),
		bapeEmployeeImage:  bapeEmployee,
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
	ID        string            `json:"id"`
	Name      string            `json:"name"`
	Available bool              `json:"available"`
	Version   *string           `json:"version"`
	Size      *int64            `json:"size"`
	SHA256    *string           `json:"sha256"`
	Path      *string           `json:"path"`
	Previous  *brandToolkitItem `json:"previous_release,omitempty"`
}

// The same immutable employee package serves daily collection and review.
// The grant and audit stay bound to the application the employee opened.
func (s toolkitScope) catalogApplication() string {
	if s.application == anfHcoDailyWorkspaceApp || s.application == sortCollectApp {
		return anfHcoToolkitApp
	}
	if s.application == bapePriceApp {
		return bapeToolkitApp
	}
	return s.application
}

func (s toolkitScope) authorize(tx *gorm.DB, p Principal) error {
	if p.Kind != "employee" || s.brand == "" {
		return fail("PERMISSION_DENIED", 403)
	}
	module := "P4"
	if s.application == anfHcoDailyWorkspaceApp {
		module = "P1"
	} else if s.application == sortCollectApp || s.application == bapePriceApp {
		module = "P3"
	}
	return authorize(tx, p, s.brand, module, s.application, "view")
}

func (a *App) openToolkit(scope toolkitScope) (*os.Root, error) {
	if scope.imageBAPE {
		dir := a.bapeCollectorDir
		if dir == "" {
			dir = "/opt/ops-core-release/bape-collector"
			if scope.bapeEmployeeImage {
				dir = "/opt/ops-core-release/bape-employee"
			}
		}
		root, err := os.OpenRoot(dir)
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		if err != nil {
			return nil, fail("DEPENDENCY_UNAVAILABLE", 503)
		}
		return root, nil
	}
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
	limit := len(scope.components)
	if scope.imageBAPE && !scope.bapeEmployeeImage {
		// The two retired IDs can still be present in the last installed NAS catalogue.
		limit += 2
	}
	var catalog brandToolkitCatalog
	if err != nil || len(data) > toolkitCatalogMax || json.Unmarshal(data, &catalog) != nil ||
		catalog.BrandID != scope.brand || catalog.Items == nil || len(catalog.Items) > limit ||
		(scope.applicationCatalog && catalog.ApplicationID != scope.catalogApplication()) {
		return nil, badCatalog
	}
	components := make(map[string]bool, len(scope.components))
	for _, component := range scope.components {
		components[component.ID] = true
	}
	entries := make(map[string]toolkitRelease, len(catalog.Items))
	for _, item := range catalog.Items {
		if scope.bapeEmployeeImage {
			if item.ID != bapeCollectorID || item.SHA256 != bapeSetupSHA || item.Version != "bape-setup-1.0.0-"+bapeSetupSHA[:12] {
				return nil, badCatalog
			}
		} else if scope.imageBAPE {
			if item.ID == "bape-v24" || item.ID == p4PilotWorkerID {
				continue
			}
			if item.ID != bapeCollectorID || item.SHA256 != bapeCollectorSHA {
				return nil, badCatalog
			}
		}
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

// The Shanghai image contains one standalone installer for review and daily collection.
func (a *App) employeeDownloadScope(brand, application string) toolkitScope {
	scope := a.applicationToolkitScope(brand, application)
	ha := a.Config.HA
	scope.employeeImage = scope.catalogApplication() == anfHcoToolkitApp && ha != nil &&
		ha.ClusterID == sitWorkspaceCluster && ha.DeploymentEnvironment == "sit"
	return scope
}

func (a *App) listApplicationToolkit(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	return a.listToolkit(tx, p, a.employeeDownloadScope(r.PathValue("brand_id"), r.PathValue("application_id")))
}

func (a *App) listToolkit(tx *gorm.DB, p Principal, scope toolkitScope) (any, error) {
	if err := scope.authorize(tx, p); err != nil {
		return nil, err
	}
	current, err := a.anfToolkitActive(tx, scope)
	if err != nil {
		return nil, err
	}
	root, err := a.toolkitRoot(scope, current)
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
	var previousRoot *os.Root
	var previous map[string]toolkitRelease
	if current && scope.application != anfHcoDailyWorkspaceApp {
		previousRoot, err = a.openToolkit(scope)
		if err != nil {
			return nil, err
		}
		if previousRoot != nil {
			defer previousRoot.Close()
		}
		previous, err = readToolkit(previousRoot, scope)
		if err != nil {
			return nil, err
		}
	}
	for _, component := range scope.components {
		if scope.employeeImage || scope.application == anfHcoDailyWorkspaceApp {
			if component.ID != p4PilotWorkerID {
				continue
			}
			component.Name = "ANF/HCO 员工执行工具"
		}
		release, configured := entries[component.ID]
		if component.hideUntilConfigured && !configured {
			continue
		}
		item := brandToolkitItem{ID: component.ID, Name: component.Name}
		if configured {
			info, err := root.Lstat(release.SHA256 + ".zip")
			if err == nil && info.Mode().IsRegular() && info.Size() == release.Size {
				path := scope.pathPrefix + "/" + item.ID + "/content"
				if a.toolkitPinsSupported(scope) {
					path += "/" + release.SHA256
				}
				item.Available, item.Version, item.Size, item.SHA256, item.Path = true, &release.Version, &release.Size, &release.SHA256, &path
			} else if err != nil && !errors.Is(err, os.ErrNotExist) {
				return nil, fail("DEPENDENCY_UNAVAILABLE", 503)
			}
		}
		if prior, ok := previous[component.ID]; ok && configured && prior.SHA256 != release.SHA256 {
			info, e := previousRoot.Lstat(prior.SHA256 + ".zip")
			if e == nil && info.Mode().IsRegular() && info.Size() == prior.Size {
				path := scope.pathPrefix + "/" + component.ID + "/content/" + prior.SHA256
				item.Previous = &brandToolkitItem{ID: component.ID, Name: component.Name, Available: true, Version: &prior.Version, Size: &prior.Size, SHA256: &prior.SHA256, Path: &path}
			} else if e != nil && !errors.Is(e, os.ErrNotExist) {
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
	a.downloadToolkit(w, r, a.employeeDownloadScope(r.PathValue("brand_id"), r.PathValue("application_id")))
}

func (a *App) toolkitPinsSupported(scope toolkitScope) bool {
	return scope.bapeEmployeeImage || (scope.catalogApplication() == anfHcoToolkitApp && (scope.employeeImage || a.anfToolkits != nil))
}

func (a *App) downloadToolkit(w http.ResponseWriter, r *http.Request, scope toolkitScope) {
	p, err := a.Identity.Authenticate(a, r)
	if err != nil {
		a.error(w, err)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), uploadDBTimeout)
	pin := r.PathValue("sha256")
	var current bool
	err = coreTransaction(a.DB.WithContext(ctx), func(tx *gorm.DB) error {
		if err := checkPrincipalEmployee(tx, p); err != nil {
			return err
		}
		if err := scope.authorize(tx, p); err != nil {
			return err
		}
		if pin != "" && (!a.toolkitPinsSupported(scope) || !validSHA256(pin)) {
			return fail("COMPONENT_NOT_PUBLISHED", 404)
		}
		var err error
		current, err = a.anfToolkitActive(tx, scope)
		return err
	})
	cancel()
	if err != nil {
		a.error(w, err)
		return
	}
	if scope.catalogApplication() == bapeToolkitApp && !slices.ContainsFunc(scope.components, func(c toolkitComponent) bool { return c.ID == r.PathValue("component") }) {
		a.error(w, fail("COMPONENT_NOT_PUBLISHED", 404))
		return
	}
	if (scope.employeeImage || scope.application == anfHcoDailyWorkspaceApp) && r.PathValue("component") != p4PilotWorkerID {
		a.error(w, fail("COMPONENT_NOT_PUBLISHED", 404))
		return
	}
	root, err := a.toolkitRoot(scope, current)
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
	if current && scope.application != anfHcoDailyWorkspaceApp && pin != "" && (!found || release.SHA256 != pin) {
		current = false
		root, err = a.openToolkit(scope)
		if err != nil {
			a.error(w, err)
			return
		}
		if root != nil {
			defer root.Close()
		}
		entries, err = readToolkit(root, scope)
		if err != nil {
			a.error(w, err)
			return
		}
		release, found = entries[r.PathValue("component")]
	}
	if !found || (pin != "" && release.SHA256 != pin) {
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
		if current {
			active, err := a.anfToolkitActive(tx, scope)
			if err != nil {
				return err
			}
			if !active {
				return fail("TOOLKIT_RELEASE_CHANGED", 409)
			}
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
	filename := release.ID + "-" + release.Version + ".zip"
	if scope.bapeEmployeeImage {
		filename = release.Version + ".zip"
	}
	w.Header().Set("Content-Disposition", `attachment; filename="`+filename+`"`)
	w.Header().Set("Content-Length", strconv.FormatInt(release.Size, 10))
	w.Header().Set("X-File-SHA256", release.SHA256)
	w.Header().Set("Cache-Control", "private, no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusOK)
	_, _ = io.CopyN(w, f, release.Size)
}
