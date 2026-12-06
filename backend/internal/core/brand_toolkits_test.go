package core

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"testing"
)

func seedBioreApp(t *testing.T, actions ...string) *App {
	t.Helper()
	seed := testApp(t)
	if err := seed.DB.Create(&Brand{ID: bioreToolkitBrand, Name: "Fixture brand", Status: "ACTIVE", Epoch: 1, Revision: 1}).Error; err != nil {
		t.Fatal(err)
	}
	mgWrite(t, seed, "POST", "/applications", map[string]any{
		"application_id": bioreToolkitApp, "module_id": "P4", "name": "Fixture app", "actions": actions,
	}, 201)
	mgWrite(t, seed, "PUT", "/brands/"+bioreToolkitBrand+"/applications/"+bioreToolkitApp, map[string]any{
		"module_id": "P4", "enabled": true, "expected_revision": 0, "reason": "fixture",
	}, 200)
	for _, suffix := range []string{"", "/modules/P4"} {
		mgWrite(t, seed, "PUT", "/employees/user/brands/"+bioreToolkitBrand+suffix, map[string]any{
			"active": true, "expected_revision": 0, "expected_brand_epoch": 1, "reason": "fixture",
		}, 200)
	}
	return seed
}

func TestBioreCoreToolkitAuthorizedCatalogueAndCrossReplicaDownload(t *testing.T) {
	seed := seedBioreApp(t, "view")
	config := seed.Config
	config.EnableLocal = false
	config.SharedNASRoot = t.TempDir()
	one, err := NewApp(config, seed.DB, seed.Vault, seed.Identity)
	if err != nil {
		t.Fatal(err)
	}
	two, err := NewApp(config, seed.DB, seed.Vault, seed.Identity)
	if err != nil {
		t.Fatal(err)
	}
	const catalogURL = "/brand-toolkits/" + bioreToolkitBrand
	const workerURL = catalogURL + "/biore-worker/content"
	mgRequest(t, one, http.MethodGet, catalogURL, "", "", nil, http.StatusUnauthorized)
	mgRequest(t, one, http.MethodGet, catalogURL, "user", "", nil, http.StatusForbidden)
	mgRequest(t, one, http.MethodGet, workerURL, "user", "", nil, http.StatusForbidden)
	mgRequest(t, one, http.MethodGet, "/brand-toolkits/wrong-brand", "admin", "", nil, http.StatusForbidden)
	mgWrite(t, one, "POST", "/employees/user/grants", map[string]any{
		"brand_id": bioreToolkitBrand, "module_id": "P4", "application_id": bioreToolkitApp,
		"actions": []string{"view"}, "expected_revision": 1, "reason": "fixture",
	}, 201)
	getCatalog := func() []any {
		t.Helper()
		catalogue := mgRequest(t, one, http.MethodGet, catalogURL, "user", "", nil, http.StatusOK)
		if catalogue["brand_id"] != bioreToolkitBrand {
			t.Fatalf("unexpected brand: %v", catalogue)
		}
		return catalogue["items"].([]any)
	}
	items := getCatalog()
	if len(items) != 2 || items[0].(map[string]any)["available"] != false || items[0].(map[string]any)["path"] != nil {
		t.Fatalf("unpublished catalogue: %v", items)
	}
	mgRequest(t, two, http.MethodGet, workerURL, "user", "", nil, http.StatusNotFound)
	root := filepath.Join(config.SharedNASRoot, "brand-toolkits", "biore")
	if err := os.MkdirAll(root, 0700); err != nil {
		t.Fatal(err)
	}
	var zipBytes bytes.Buffer
	z := zip.NewWriter(&zipBytes)
	if _, err := z.Create("fixture.exe"); err != nil {
		t.Fatal(err)
	}
	if err := z.Close(); err != nil {
		t.Fatal(err)
	}
	zipContent := zipBytes.Bytes()
	worker := toolkitRelease{ID: "biore-worker", Version: "0.5.24", Size: int64(len(zipContent)), SHA256: textHash(string(zipContent))}
	zipPath := filepath.Join(root, worker.SHA256+".zip")
	if err := os.WriteFile(zipPath, zipContent, 0600); err != nil {
		t.Fatal(err)
	}
	writeCatalog := func(entries ...toolkitRelease) {
		t.Helper()
		manifest, err := json.Marshal(brandToolkitCatalog{BrandID: bioreToolkitBrand, Items: entries})
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(root, "catalog.json"), manifest, 0600); err != nil {
			t.Fatal(err)
		}
	}
	writeCatalog(worker)
	items = getCatalog()
	entry := items[0].(map[string]any)
	if entry["available"] != true || entry["version"] != worker.Version || entry["path"] != "/api/core/v1"+workerURL || items[1].(map[string]any)["available"] != false {
		t.Fatalf("unexpected catalogue entry: %v", items)
	}
	req := httptest.NewRequest(http.MethodGet, "/api/core/v1"+workerURL, nil)
	req.Header.Set("X-Synthetic-Identity", "user")
	out := httptest.NewRecorder()
	two.ServeHTTP(out, req)
	if out.Code != http.StatusOK || !bytes.Equal(out.Body.Bytes(), zipContent) || out.Header().Get("Content-Type") != "application/zip" ||
		out.Header().Get("X-File-SHA256") != worker.SHA256 || out.Header().Get("Content-Length") != strconv.Itoa(len(zipContent)) ||
		out.Header().Get("Content-Disposition") != `attachment; filename="biore-worker-0.5.24.zip"` || out.Header().Get("Cache-Control") != "private, no-store" {
		t.Fatalf("unexpected download: %d %v", out.Code, out.Header())
	}
	var downloads int64
	if err := seed.DB.Model(&AuditEvent{}).Where("action = ? AND brand_id = ? AND application_id = ? AND actor_id = ?", "file.download", bioreToolkitBrand, bioreToolkitApp, "user").Count(&downloads).Error; err != nil || downloads != 1 {
		t.Fatalf("download audit count %d: %v", downloads, err)
	}
	badBytes := append([]byte(nil), zipContent...)
	badBytes[0] ^= 1
	if err := os.WriteFile(zipPath, badBytes, 0600); err != nil {
		t.Fatal(err)
	}
	mgRequest(t, two, http.MethodGet, workerURL, "user", "", nil, http.StatusServiceUnavailable)
	writeCatalog(worker, worker)
	mgRequest(t, one, http.MethodGet, catalogURL, "user", "", nil, http.StatusServiceUnavailable)
	writeCatalog(worker)
	mgWrite(t, one, "PUT", "/brands/"+bioreToolkitBrand+"/applications/"+bioreToolkitApp, map[string]any{
		"module_id": "P4", "enabled": false, "expected_revision": 1, "reason": "fixture",
	}, 200)
	mgRequest(t, two, http.MethodGet, workerURL, "user", "", nil, http.StatusForbidden)
}

func TestBapeApplicationToolkitChecksBrandAndApplication(t *testing.T) {
	seed := testApp(t)
	const brand = bapeToolkitBrand
	const other = "brand-other"
	mgWrite(t, seed, "POST", "/applications", map[string]any{
		"application_id": bapeToolkitApp, "module_id": "P4", "name": "BAPE package", "actions": []string{"view"},
	}, 201)
	for _, id := range []string{brand, other} {
		if err := seed.DB.Create(&Brand{ID: id, Name: id, Status: "ACTIVE", Epoch: 1, Revision: 1}).Error; err != nil {
			t.Fatal(err)
		}
		mgWrite(t, seed, "PUT", "/brands/"+id+"/applications/"+bapeToolkitApp, map[string]any{
			"module_id": "P4", "enabled": true, "expected_revision": 0, "reason": "fixture",
		}, 200)
	}
	for _, suffix := range []string{"", "/modules/P4"} {
		mgWrite(t, seed, "PUT", "/employees/user/brands/"+brand+suffix, map[string]any{
			"active": true, "expected_revision": 0, "expected_brand_epoch": 1, "reason": "fixture",
		}, 200)
	}
	mgWrite(t, seed, "POST", "/employees/user/grants", map[string]any{
		"brand_id": brand, "module_id": "P4", "application_id": bapeToolkitApp,
		"actions": []string{"view"}, "expected_revision": 1, "reason": "fixture",
	}, 201)
	config := seed.Config
	config.EnableLocal = false
	config.SharedNASRoot = t.TempDir()
	one, err := NewApp(config, seed.DB, seed.Vault, seed.Identity)
	if err != nil {
		t.Fatal(err)
	}
	two, err := NewApp(config, seed.DB, seed.Vault, seed.Identity)
	if err != nil {
		t.Fatal(err)
	}
	const base = "/application-toolkits/"
	catalogURL := base + brand + "/" + bapeToolkitApp
	downloadURL := catalogURL + "/" + bapeCollectorID + "/content"
	dir := filepath.Join(t.TempDir(), "image-bape")
	one.bapeCollectorDir, two.bapeCollectorDir = dir, dir
	mgRequest(t, one, http.MethodGet, catalogURL, "", "", nil, http.StatusUnauthorized)
	mgRequest(t, one, http.MethodGet, base+brand+"/"+bioreToolkitApp, "user", "", nil, http.StatusForbidden)
	mgRequest(t, one, http.MethodGet, base+other+"/"+bapeToolkitApp, "user", "", nil, http.StatusForbidden)
	mgRequest(t, one, http.MethodGet, downloadURL, "user", "", nil, http.StatusNotFound)

	nas := filepath.Join(config.SharedNASRoot, "brand-toolkits", brand, bapeToolkitApp)
	if err := os.MkdirAll(nas, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(nas, "catalog.json"), []byte("unrelated existing NAS catalog"), 0600); err != nil {
		t.Fatal(err)
	}
	mgRequest(t, one, http.MethodGet, catalogURL, "user", "", nil, http.StatusOK)
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	writeCatalog := func(appID string, releases ...toolkitRelease) {
		t.Helper()
		content, err := json.Marshal(brandToolkitCatalog{BrandID: brand, ApplicationID: appID, Items: releases})
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "catalog.json"), content, 0600); err != nil {
			t.Fatal(err)
		}
	}
	legacy := toolkitRelease{ID: "bape-v24", Version: "24", Size: 7, SHA256: textHash("old-zip")}
	worker := toolkitRelease{ID: p4PilotWorkerID, Version: "1.0", Size: 7, SHA256: textHash("old-p4!")}
	writeCatalog(bioreToolkitApp, legacy)
	mgRequest(t, one, http.MethodGet, catalogURL, "user", "", nil, http.StatusServiceUnavailable)
	writeCatalog(bapeToolkitApp, legacy, worker)
	for _, old := range []toolkitRelease{legacy, worker} {
		if err := os.WriteFile(filepath.Join(dir, old.SHA256+".zip"), []byte("old-zip"), 0600); err != nil {
			t.Fatal(err)
		}
		mgRequest(t, one, http.MethodGet, catalogURL+"/"+old.ID+"/content", "user", "", nil, http.StatusNotFound)
	}
	items := mgRequest(t, one, http.MethodGet, catalogURL, "user", "", nil, http.StatusOK)["items"].([]any)
	if len(items) != 1 || items[0].(map[string]any)["id"] != bapeCollectorID || items[0].(map[string]any)["available"] != false {
		t.Fatal(items)
	}
	impostor := legacy
	impostor.ID = bapeCollectorID
	writeCatalog(bapeToolkitApp, impostor)
	mgRequest(t, one, http.MethodGet, downloadURL, "user", "", nil, http.StatusServiceUnavailable)
	source := filepath.Join("..", "..", "delivery", "core-release", "pilot")
	raw, err := os.ReadFile(filepath.Join(source, "..", "bape-collector", "catalog.json"))
	if err != nil {
		t.Fatal(err)
	}
	var catalog brandToolkitCatalog
	if err := json.Unmarshal(raw, &catalog); err != nil || len(catalog.Items) != 1 {
		t.Fatalf("release catalog: %v", err)
	}
	release := catalog.Items[0]
	writeCatalog(bapeToolkitApp, release)
	mgRequest(t, one, http.MethodGet, downloadURL, "user", "", nil, http.StatusNotFound)
	type recipe struct {
		Base string `json:"base_sha256"`
	}
	plan := filepath.Join(source, "collector", bapeCollectorSHA+".json")
	raw, err = os.ReadFile(plan)
	if err != nil {
		t.Fatal(err)
	}
	var input recipe
	if err := json.Unmarshal(raw, &input); err != nil {
		t.Fatal(err)
	}
	parts, err := filepath.Glob(filepath.Join(source, "archives", input.Base+".zip.part-*"))
	if err != nil || len(parts) == 0 {
		t.Fatalf("release base: %v", err)
	}
	stage := t.TempDir()
	baseFile, err := os.Create(filepath.Join(stage, input.Base+".zip"))
	if err != nil {
		t.Fatal(err)
	}
	for _, part := range parts {
		file, err := os.Open(part)
		if err != nil {
			t.Fatal(err)
		}
		_, err = io.Copy(baseFile, file)
		file.Close()
		if err != nil {
			t.Fatal(err)
		}
	}
	if err := baseFile.Close(); err != nil {
		t.Fatal(err)
	}
	goBinary := filepath.Join(runtime.GOROOT(), "bin", "go")
	cmd := exec.Command(goBinary, "run", "../../cmd/rebuild-toolkit", plan, stage, dir)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("rebuild collector: %s %v", out, err)
	}
	items = mgRequest(t, one, http.MethodGet, catalogURL, "user", "", nil, http.StatusOK)["items"].([]any)
	if len(items) != 1 || items[0].(map[string]any)["path"] != "/api/core/v1"+downloadURL ||
		items[0].(map[string]any)["available"] != true {
		t.Fatal(items)
	}
	req := httptest.NewRequest(http.MethodGet, "/api/core/v1"+downloadURL, nil)
	req.Header.Set("X-Synthetic-Identity", "user")
	out := httptest.NewRecorder()
	two.ServeHTTP(out, req)
	if out.Code != http.StatusOK || int64(out.Body.Len()) != release.Size || out.Header().Get("X-File-SHA256") != bapeCollectorSHA ||
		textHash(out.Body.String()) != bapeCollectorSHA {
		t.Fatalf("collector download: %d", out.Code)
	}
	t.Run("Shanghai employee image serves one identical installer for both applications", func(t *testing.T) {
		image := t.TempDir()
		releaseDir := filepath.Join("..", "..", "delivery", "core-release", "bape-setup", "release")
		rebuild := exec.Command(goBinary, "run", "../../cmd/rebuild-toolkit", filepath.Join("..", "..", "delivery", "core-release", "anf-employee", bapeSetupSHA+".json"), stage, image)
		if output, err := rebuild.CombinedOutput(); err != nil {
			t.Fatalf("rebuild employee setup: %s %v", output, err)
		}
		raw, err := os.ReadFile(filepath.Join(releaseDir, "catalog.json"))
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(image, "catalog.json"), raw, 0600); err != nil {
			t.Fatal(err)
		}
		app := &App{Config: Config{HA: &HAConfig{DeploymentEnvironment: "sit", ClusterID: sitWorkspaceCluster}}, bapeCollectorDir: image}
		root, err := os.OpenRoot(image)
		if err != nil {
			t.Fatal(err)
		}
		defer root.Close()
		for _, id := range []string{bapeToolkitApp, bapePriceApp} {
			scope := app.employeeDownloadScope(brand, id)
			if !scope.bapeEmployeeImage || !app.toolkitPinsSupported(scope) || scope.application != id || scope.catalogApplication() != bapeToolkitApp {
				t.Fatal(scope)
			}
			entries, err := readToolkit(root, scope)
			if err != nil || len(entries) != 1 || entries[bapeCollectorID].SHA256 != bapeSetupSHA {
				t.Fatal(entries, err)
			}
			info, err := root.Stat(bapeSetupSHA + ".zip")
			if err != nil || info.Size() != entries[bapeCollectorID].Size {
				t.Fatal("unexpected setup size", err)
			}
		}
		if app.employeeDownloadScope(other, bapePriceApp).brand != "" {
			t.Fatal("accepted foreign brand")
		}
		scope := app.employeeDownloadScope(brand, bapeToolkitApp)
		altered := bytes.ReplaceAll(raw, []byte(bapeSetupSHA), []byte(bapeCollectorSHA))
		if err := os.WriteFile(filepath.Join(image, "catalog.json"), altered, 0600); err != nil {
			t.Fatal(err)
		}
		if _, err := readToolkit(root, scope); err == nil {
			t.Fatal("stale collector digest accepted")
		}
		app.Config.HA.DeploymentEnvironment = "prod"
		if app.employeeDownloadScope(brand, bapePriceApp).brand != "" {
			t.Fatal("extended Shanghai setup to production")
		}
	})
	// Both replicas can stay on the exact old NAS releases even with the new ZIP present in the image.
	sitConfig := Config{HA: &HAConfig{ClusterID: sitWorkspaceCluster, DeploymentEnvironment: "sit"}}
	one.legacyBAPEToolkit = useLegacyBAPEToolkit(sitConfig, "")
	two.legacyBAPEToolkit = useLegacyBAPEToolkit(sitConfig, "unrecognized")
	nasCatalog, err := json.Marshal(brandToolkitCatalog{BrandID: brand, ApplicationID: bapeToolkitApp, Items: []toolkitRelease{legacy, worker}})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(nas, "catalog.json"), nasCatalog, 0600); err != nil {
		t.Fatal(err)
	}
	for _, fixture := range []struct {
		item toolkitRelease
		body string
	}{{legacy, "old-zip"}, {worker, "old-p4!"}} {
		if err := os.WriteFile(filepath.Join(nas, fixture.item.SHA256+".zip"), []byte(fixture.body), 0600); err != nil {
			t.Fatal(err)
		}
	}
	items = mgRequest(t, one, "GET", catalogURL, "user", "", nil, 200)["items"].([]any)
	if len(items) != 2 {
		t.Fatal(items)
	}
	for index, item := range []toolkitRelease{legacy, worker} {
		entry := items[index].(map[string]any)
		if entry["id"] != item.ID || entry["available"] != true || entry["sha256"] != item.SHA256 {
			t.Fatal(entry)
		}
		oldURL := catalogURL + "/" + item.ID + "/content"
		req := httptest.NewRequest("GET", "/api/core/v1"+oldURL, nil)
		req.Header.Set("X-Synthetic-Identity", "user")
		res := httptest.NewRecorder()
		two.ServeHTTP(res, req)
		if res.Code != 200 || textHash(res.Body.String()) != item.SHA256 {
			t.Fatalf("legacy download: %d", res.Code)
		}
	}
	mgRequest(t, two, "GET", downloadURL, "user", "", nil, 404)
	mgRequest(t, two, "GET", downloadURL, "", "", nil, 401)
	mgRequest(t, two, "GET", base+other+"/"+bapeToolkitApp, "user", "", nil, 403)
	two.legacyBAPEToolkit = useLegacyBAPEToolkit(sitConfig, bapeCollectorSHA)
	mgRequest(t, two, "GET", catalogURL+"/bape-v24/content", "user", "", nil, 404)
	items = mgRequest(t, two, "GET", catalogURL, "user", "", nil, 200)["items"].([]any)
	if len(items) != 1 || items[0].(map[string]any)["sha256"] != bapeCollectorSHA {
		t.Fatal(items)
	}
	if script := os.Getenv("BAPE_COLLECTOR_PROBE_SCRIPT"); script != "" {
		download := filepath.Join(t.TempDir(), "collector.zip")
		if err := os.WriteFile(download, out.Body.Bytes(), 0600); err != nil {
			t.Fatal(err)
		}
		cmd := exec.Command(os.Getenv("BAPE_COLLECTOR_PROBE_PYTHON"), script, download)
		if log, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("synthetic collector probe: %v: %s", err, log)
		} else {
			t.Logf("synthetic collector probe: %s", log)
		}
	}
	file, err := os.OpenFile(filepath.Join(dir, bapeCollectorSHA+".zip"), os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	_, err = file.WriteAt([]byte("corrupt"), 0)
	file.Close()
	if err != nil {
		t.Fatal(err)
	}
	mgRequest(t, two, http.MethodGet, downloadURL, "user", "", nil, http.StatusServiceUnavailable)
}

func TestAnfHcoApplicationToolkitSeparatesBrandsAndVerifiesDownloads(t *testing.T) {
	seed := testApp(t)
	const (
		anf   = "e4df136a99874a164cf5910e8f8921c9"
		hco   = "ac21743329a6a4f80f7be4438c19c5ef"
		other = "another-brand"
		appID = "p4-anf-hco-review"
	)
	mgWrite(t, seed, "POST", "/applications", map[string]any{
		"application_id": appID, "module_id": "P4", "name": "ANF HCO fixture", "actions": []string{"view"},
	}, 201)
	for _, brand := range []string{anf, hco, other} {
		if err := seed.DB.Create(&Brand{ID: brand, Name: brand, Status: "ACTIVE", Epoch: 1, Revision: 1}).Error; err != nil {
			t.Fatal(err)
		}
		mgWrite(t, seed, "PUT", "/brands/"+brand+"/applications/"+appID, map[string]any{
			"module_id": "P4", "enabled": true, "expected_revision": 0, "reason": "fixture",
		}, 200)
	}
	grantView := func(brand string, employeeRevision int) {
		t.Helper()
		for _, suffix := range []string{"", "/modules/P4"} {
			mgWrite(t, seed, "PUT", "/employees/user/brands/"+brand+suffix, map[string]any{
				"active": true, "expected_revision": 0, "expected_brand_epoch": 1, "reason": "fixture",
			}, 200)
		}
		mgWrite(t, seed, "POST", "/employees/user/grants", map[string]any{
			"brand_id": brand, "module_id": "P4", "application_id": appID,
			"actions": []string{"view"}, "expected_revision": employeeRevision, "reason": "fixture",
		}, 201)
	}
	grantView(anf, 1)
	cfg := seed.Config
	cfg.EnableLocal = false
	cfg.SharedNASRoot = t.TempDir()
	one, err := NewApp(cfg, seed.DB, seed.Vault, seed.Identity)
	if err != nil {
		t.Fatal(err)
	}
	two, err := NewApp(cfg, seed.DB, seed.Vault, seed.Identity)
	if err != nil {
		t.Fatal(err)
	}
	catalogURL := func(brand string) string { return "/application-toolkits/" + brand + "/" + appID }
	mgRequest(t, one, http.MethodGet, catalogURL(anf), "", "", nil, http.StatusUnauthorized)
	mgRequest(t, one, http.MethodGet, catalogURL(other), "admin", "", nil, http.StatusForbidden)
	mgRequest(t, two, http.MethodGet, catalogURL(other)+"/p4-pilot-worker/content", "admin", "", nil, http.StatusForbidden)
	items := mgRequest(t, one, http.MethodGet, catalogURL(anf), "user", "", nil, http.StatusOK)["items"].([]any)
	if len(items) != 2 || items[0].(map[string]any)["id"] != "anf-hco-review-tool" ||
		items[1].(map[string]any)["id"] != "p4-pilot-worker" || items[1].(map[string]any)["available"] != false {
		t.Fatalf("incorrect unpublished ANF catalogue: %v", items)
	}
	toolBytes, workerBytes := []byte("fixture ANF/HCO tool"), []byte("fixture P4 worker")
	releases := []toolkitRelease{
		{ID: "anf-hco-review-tool", Version: "2.0", Size: int64(len(toolBytes)), SHA256: textHash(string(toolBytes))},
		{ID: "p4-pilot-worker", Version: "1.0", Size: int64(len(workerBytes)), SHA256: textHash(string(workerBytes))},
	}
	writeCatalog := func(directoryBrand, brand, app string, entries []toolkitRelease) {
		t.Helper()
		dir := filepath.Join(cfg.SharedNASRoot, "brand-toolkits", directoryBrand, appID)
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
		catalog, err := json.Marshal(brandToolkitCatalog{BrandID: brand, ApplicationID: app, Items: entries})
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "catalog.json"), catalog, 0600); err != nil {
			t.Fatal(err)
		}
	}
	writePackage := func(brand string, release toolkitRelease, data []byte) {
		t.Helper()
		path := filepath.Join(cfg.SharedNASRoot, "brand-toolkits", brand, appID, release.SHA256+".zip")
		if err := os.WriteFile(path, data, 0600); err != nil {
			t.Fatal(err)
		}
	}
	writeCatalog(anf, hco, appID, releases)
	mgRequest(t, one, http.MethodGet, catalogURL(anf), "user", "", nil, http.StatusServiceUnavailable)
	writeCatalog(anf, anf, bapeToolkitApp, releases)
	mgRequest(t, one, http.MethodGet, catalogURL(anf), "user", "", nil, http.StatusServiceUnavailable)
	writeCatalog(anf, anf, appID, releases)
	writeCatalog(hco, hco, appID, releases)
	writePackage(hco, releases[1], workerBytes)
	mgRequest(t, one, http.MethodGet, catalogURL(hco), "user", "", nil, http.StatusNotFound)
	mgRequest(t, two, http.MethodGet, catalogURL(hco)+"/p4-pilot-worker/content", "user", "", nil, http.StatusNotFound)
	grantView(hco, 2)
	for _, brand := range []string{anf, hco} {
		t.Run(brand, func(t *testing.T) {
			writePackage(brand, releases[0], toolBytes)
			writePackage(brand, releases[1], workerBytes)
			catalog := mgRequest(t, one, http.MethodGet, catalogURL(brand), "user", "", nil, http.StatusOK)
			if catalog["brand_id"] != brand || catalog["application_id"] != appID {
				t.Fatalf("incorrect ANF/HCO scope: %v", catalog)
			}
			items := catalog["items"].([]any)
			if len(items) != len(releases) {
				t.Fatalf("incorrect component count: %v", items)
			}
			for i, body := range [][]byte{toolBytes, workerBytes} {
				release := releases[i]
				path := "/api/core/v1" + catalogURL(brand) + "/" + release.ID + "/content"
				if item := items[i].(map[string]any); item["available"] != true || item["path"] != path {
					t.Fatalf("incorrect published release: %v", item)
				}
				request := httptest.NewRequest(http.MethodGet, path, nil)
				request.Header.Set("X-Synthetic-Identity", "user")
				out := httptest.NewRecorder()
				two.ServeHTTP(out, request)
				if out.Code != http.StatusOK || !bytes.Equal(out.Body.Bytes(), body) ||
					out.Header().Get("X-File-SHA256") != release.SHA256 ||
					out.Header().Get("Content-Length") != strconv.Itoa(len(body)) {
					t.Fatalf("incorrect verified download: %d %v", out.Code, out.Header())
				}
			}
		})
	}
	workerURL := catalogURL(hco) + "/p4-pilot-worker/content"
	writePackage(hco, releases[1], workerBytes[:len(workerBytes)-1])
	items = mgRequest(t, one, http.MethodGet, catalogURL(hco), "user", "", nil, http.StatusOK)["items"].([]any)
	if items[1].(map[string]any)["available"] != false {
		t.Fatalf("catalogue offered incorrect size: %v", items[1])
	}
	mgRequest(t, two, http.MethodGet, workerURL, "user", "", nil, http.StatusServiceUnavailable)
	writePackage(hco, releases[1], bytes.Repeat([]byte{'x'}, len(workerBytes)))
	mgRequest(t, two, http.MethodGet, workerURL, "user", "", nil, http.StatusServiceUnavailable)
	var downloads int64
	if err := seed.DB.Model(&AuditEvent{}).Where("action = ? AND application_id = ? AND actor_id = ?", "file.download", appID, "user").Count(&downloads).Error; err != nil || downloads != 4 {
		t.Fatalf("download audit count %d: %v", downloads, err)
	}
	t.Run("both employee catalogues follow one committed registration", func(t *testing.T) {
		writePackage(hco, releases[1], workerBytes)
		before, after := HAContract{ID: "core", SourceVersion: "fixture-old"}, HAContract{ID: "core", SourceVersion: "fixture-new"}
		if err := seed.DB.AutoMigrate(&HAContract{}); err != nil {
			t.Fatal(err)
		}
		if err := seed.DB.Save(&before).Error; err != nil {
			t.Fatal(err)
		}
		currentBytes := []byte("new employee installer")
		newWorker := toolkitRelease{ID: p4PilotWorkerID, Version: "2.0", Size: int64(len(currentBytes)), SHA256: textHash(string(currentBytes))}
		image := t.TempDir()
		imageDirs := map[string]string{anf: "anf", hco: "hco"}
		for brand, name := range imageDirs {
			dir := filepath.Join(image, name)
			if err := os.Mkdir(dir, 0700); err != nil {
				t.Fatal(err)
			}
			catalog, err := json.Marshal(brandToolkitCatalog{BrandID: brand, ApplicationID: appID, Items: []toolkitRelease{releases[0], newWorker}})
			if err != nil {
				t.Fatal(err)
			}
			for name, data := range map[string][]byte{"catalog.json": catalog, releases[0].SHA256 + ".zip": toolBytes, newWorker.SHA256 + ".zip": currentBytes} {
				if err := os.WriteFile(filepath.Join(dir, name), data, 0600); err != nil {
					t.Fatal(err)
				}
			}
		}
		if err := VerifyANFEmployeeToolkits(cfg, image, true); err != nil {
			t.Fatal(err)
		}
		bad := filepath.Join(image, "hco", newWorker.SHA256+".zip")
		if err := os.WriteFile(bad, []byte("broken"), 0600); err != nil {
			t.Fatal(err)
		}
		if VerifyANFEmployeeToolkits(cfg, image, true) == nil {
			t.Fatal("corrupt second brand passed")
		}
		if err := VerifyANFEmployeeToolkits(cfg, image, false); err != nil {
			t.Fatal("rollback dependent on broken new package")
		}
		if err := os.WriteFile(bad, currentBytes, 0600); err != nil {
			t.Fatal(err)
		}
		for _, app := range []*App{one, two} {
			app.anfToolkits = &anfToolkitRelease{active: after, predecessors: [3]HAContract{before}, directory: image}
		}
		t.Run("Shanghai serves only the integrated image installer before task activation", func(t *testing.T) {
			originalHA := one.Config.HA
			one.Config.HA = &HAConfig{ClusterID: sitWorkspaceCluster, DeploymentEnvironment: "sit"}
			defer func() { one.Config.HA = originalHA }()
			for _, brand := range []string{anf, hco} {
				path := catalogURL(brand)
				items := mgRequest(t, one, "GET", path, "user", "", nil, 200)["items"].([]any)
				if len(items) != 1 {
					t.Fatalf("expected one installer, got %v", items)
				}
				item := items[0].(map[string]any)
				if item["id"] != p4PilotWorkerID || item["sha256"] != newWorker.SHA256 || item["available"] != true {
					t.Fatalf("unexpected installer: %v", item)
				}
				req := httptest.NewRequest("GET", item["path"].(string), nil)
				req.Header.Set("X-Synthetic-Identity", "user")
				out := httptest.NewRecorder()
				one.ServeHTTP(out, req)
				if out.Code != 200 || !bytes.Equal(out.Body.Bytes(), currentBytes) {
					t.Fatalf("wrong installer for %s: %d", brand, out.Code)
				}
				mgRequest(t, one, "GET", path+"/anf-hco-review-tool/content", "user", "", nil, 404)
				mgRequest(t, one, "GET", path+"/"+p4PilotWorkerID+"/content/"+releases[1].SHA256, "user", "", nil, 404)
				mgRequest(t, one, "GET", path, "", "", nil, 401)
			}
		})
		dailyURL := func(brand string) string { return "/application-toolkits/" + brand + "/" + anfHcoDailyWorkspaceApp }
		seed.Identity.(*SyntheticIdentity).Principals["reporter"] = Principal{Subject: "reporter", Kind: "employee", EmployeeID: "reporter"}
		if err := seed.DB.Create(&Employee{ID: "reporter", Name: "日报员工", Status: "ACTIVE", Revision: 1}).Error; err != nil {
			t.Fatal(err)
		}
		mgWrite(t, seed, "POST", "/applications", map[string]any{
			"application_id": anfHcoDailyWorkspaceApp, "module_id": "P1", "name": "日报", "actions": []string{"view"},
		}, 201)
		for i, brand := range []string{anf, hco} {
			mgWrite(t, seed, "PUT", "/brands/"+brand+"/applications/"+anfHcoDailyWorkspaceApp, map[string]any{
				"module_id": "P1", "enabled": true, "expected_revision": 0, "reason": "fixture",
			}, 200)
			for _, suffix := range []string{"", "/modules/P1"} {
				mgWrite(t, seed, "PUT", "/employees/reporter/brands/"+brand+suffix, map[string]any{
					"active": true, "expected_revision": 0, "expected_brand_epoch": 1, "reason": "fixture",
				}, 200)
			}
			mgWrite(t, seed, "POST", "/employees/reporter/grants", map[string]any{
				"brand_id": brand, "module_id": "P1", "application_id": anfHcoDailyWorkspaceApp,
				"actions": []string{"view"}, "expected_revision": i + 1, "reason": "fixture",
			}, 201)
		}
		dailyItem := func(brand string) map[string]any {
			catalog := mgRequest(t, one, "GET", dailyURL(brand), "reporter", "", nil, 200)
			items := catalog["items"].([]any)
			if catalog["application_id"] != anfHcoDailyWorkspaceApp || len(items) != 1 || items[0].(map[string]any)["id"] != p4PilotWorkerID {
				t.Fatal("daily catalogue exposed unrelated component", catalog)
			}
			return items[0].(map[string]any)
		}
		item := func(app *App, brand string) map[string]any {
			return mgRequest(t, app, "GET", catalogURL(brand), "user", "", nil, 200)["items"].([]any)[1].(map[string]any)
		}
		download := func(path string, body []byte) {
			r := httptest.NewRequest("GET", path, nil)
			r.Header.Set("X-Synthetic-Identity", "user")
			w := httptest.NewRecorder()
			two.ServeHTTP(w, r)
			if w.Code != 200 || !bytes.Equal(w.Body.Bytes(), body) {
				t.Fatalf("wrong version at %s (%d)", path, w.Code)
			}
		}
		for _, brand := range []string{anf, hco} {
			download(item(one, brand)["path"].(string), workerBytes)
			if dailyItem(brand)["available"] != false {
				t.Fatal("daily grant exposed legacy worker")
			}
		}
		// A failed SQL commit cannot switch either catalogue or its old ZIPs.
		tx := seed.DB.Begin()
		if err := tx.Save(&after).Error; err != nil {
			t.Fatal(err)
		}
		if err := tx.Rollback().Error; err != nil {
			t.Fatal(err)
		}
		for _, brand := range []string{anf, hco} {
			download(item(two, brand)["path"].(string), workerBytes)
		}
		if err := seed.DB.Save(&after).Error; err != nil {
			t.Fatal(err)
		}
		issued := map[string]string{}
		for _, brand := range []string{anf, hco} {
			worker := item(one, brand)
			issued[brand] = worker["path"].(string)
			download(issued[brand], currentBytes)
			prior := worker["previous_release"].(map[string]any)
			download(prior["path"].(string), workerBytes)
			daily := dailyItem(brand)
			dailyPath := "/api/core/v1" + dailyURL(brand) + "/" + p4PilotWorkerID + "/content/" + newWorker.SHA256
			if daily["path"] != dailyPath || daily["previous_release"] != nil {
				t.Fatal("wrong daily worker", daily)
			}
			req := httptest.NewRequest("GET", dailyPath, nil)
			req.Header.Set("X-Synthetic-Identity", "reporter")
			rec := httptest.NewRecorder()
			two.ServeHTTP(rec, req)
			if rec.Code != 200 || !bytes.Equal(rec.Body.Bytes(), currentBytes) {
				t.Fatal("daily-only employee could not obtain worker", rec.Code)
			}
			mgRequest(t, two, "GET", dailyURL(brand)+"/anf-hco-review-tool/content", "reporter", "", nil, 404)
			mgRequest(t, two, "GET", dailyURL(brand)+"/"+p4PilotWorkerID+"/content/"+releases[1].SHA256, "reporter", "", nil, 404)
			mgRequest(t, two, "GET", dailyURL(brand), "user", "", nil, 403)
			mgRequest(t, two, "GET", catalogURL(brand), "reporter", "", nil, 403)
			mgRequest(t, two, "GET", catalogURL(brand)+"/p4-pilot-worker/content/"+textHash("unregistered"), "user", "", nil, 404)
		}
		if err := seed.DB.Save(&before).Error; err != nil {
			t.Fatal(err)
		}
		for _, brand := range []string{anf, hco} {
			download(item(two, brand)["path"].(string), workerBytes)
			if dailyItem(brand)["available"] != false {
				t.Fatal("withdrawn daily worker listed")
			}
			req := httptest.NewRequest("GET", issued[brand], nil)
			req.Header.Set("X-Synthetic-Identity", "user")
			rec := httptest.NewRecorder()
			one.ServeHTTP(rec, req)
			if rec.Code != 404 {
				t.Fatal("rolled back package still served", rec.Code)
			}
		}
	})
}
