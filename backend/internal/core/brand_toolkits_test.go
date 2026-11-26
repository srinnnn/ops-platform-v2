package core

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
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
	const brand = "brand-bape"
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
	downloadURL := catalogURL + "/bape-v24/content"
	mgRequest(t, one, http.MethodGet, catalogURL, "", "", nil, http.StatusUnauthorized)
	mgRequest(t, one, http.MethodGet, base+brand+"/"+bioreToolkitApp, "user", "", nil, http.StatusForbidden)
	mgRequest(t, one, http.MethodGet, base+other+"/"+bapeToolkitApp, "user", "", nil, http.StatusNotFound)
	mgRequest(t, one, http.MethodGet, downloadURL, "user", "", nil, http.StatusNotFound)

	dir := filepath.Join(config.SharedNASRoot, "brand-toolkits", brand, bapeToolkitApp)
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	payload := []byte("fixture BAPE package bytes")
	release := toolkitRelease{ID: "bape-v24", Version: "24", Size: int64(len(payload)), SHA256: textHash(string(payload))}
	pkg := filepath.Join(dir, release.SHA256+".zip")
	if err := os.WriteFile(pkg, payload, 0600); err != nil {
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
	writeCatalog(bioreToolkitApp, release)
	mgRequest(t, one, http.MethodGet, catalogURL, "user", "", nil, http.StatusServiceUnavailable)
	writeCatalog(bapeToolkitApp, release)
	catalog := mgRequest(t, one, http.MethodGet, catalogURL, "user", "", nil, http.StatusOK)
	items := catalog["items"].([]any)
	if catalog["application_id"] != bapeToolkitApp || len(items) != 1 ||
		items[0].(map[string]any)["path"] != "/api/core/v1"+downloadURL ||
		items[0].(map[string]any)["available"] != true {
		t.Fatalf("incorrect scoped toolkit catalogue: %v", catalog)
	}
	req := httptest.NewRequest(http.MethodGet, "/api/core/v1"+downloadURL, nil)
	req.Header.Set("X-Synthetic-Identity", "user")
	out := httptest.NewRecorder()
	two.ServeHTTP(out, req)
	if out.Code != http.StatusOK || !bytes.Equal(out.Body.Bytes(), payload) || out.Header().Get("X-File-SHA256") != release.SHA256 {
		t.Fatalf("incorrect download: %d", out.Code)
	}
	const workerID = "p4-pilot-worker"
	workerURL := catalogURL + "/" + workerID + "/content"
	mgRequest(t, two, http.MethodGet, workerURL, "user", "", nil, http.StatusNotFound)
	workerBytes := []byte("fixture shared P4 worker installation package")
	worker := toolkitRelease{ID: workerID, Version: "1.0", Size: int64(len(workerBytes)), SHA256: textHash(string(workerBytes))}
	writeCatalog(bapeToolkitApp, worker, release)
	items = mgRequest(t, one, http.MethodGet, catalogURL, "user", "", nil, http.StatusOK)["items"].([]any)
	if len(items) != 2 || items[0].(map[string]any)["id"] != release.ID ||
		items[1].(map[string]any)["id"] != workerID || items[1].(map[string]any)["available"] != false {
		t.Fatalf("incorrect optional worker status: %v", items)
	}
	if err := os.WriteFile(filepath.Join(dir, worker.SHA256+".zip"), workerBytes, 0600); err != nil {
		t.Fatal(err)
	}
	items = mgRequest(t, one, http.MethodGet, catalogURL, "user", "", nil, http.StatusOK)["items"].([]any)
	if item := items[1].(map[string]any); item["path"] != "/api/core/v1"+workerURL || item["available"] != true {
		t.Fatalf("worker not listed for BAPE: %v", item)
	}
	workerRequest := httptest.NewRequest(http.MethodGet, "/api/core/v1"+workerURL, nil)
	workerRequest.Header.Set("X-Synthetic-Identity", "user")
	workerOutput := httptest.NewRecorder()
	two.ServeHTTP(workerOutput, workerRequest)
	if workerOutput.Code != http.StatusOK || !bytes.Equal(workerOutput.Body.Bytes(), workerBytes) ||
		workerOutput.Header().Get("X-File-SHA256") != worker.SHA256 {
		t.Fatalf("worker was not downloaded from the second replica: %d", workerOutput.Code)
	}
	payload[0] ^= 1
	if err := os.WriteFile(pkg, payload, 0600); err != nil {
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
}
