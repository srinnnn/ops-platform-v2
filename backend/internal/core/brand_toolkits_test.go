package core

import (
	"net/http"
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

func checkRetiredToolkit(t *testing.T, a *App, path, actor string, want int) {
	t.Helper()
	if basePlatformDelivery {
		want = http.StatusServiceUnavailable
	}
	response := mgRequest(t, a, "GET", path, actor, "", nil, want)
	if response["error"] == nil || response["items"] != nil || response["path"] != nil {
		t.Fatalf("unexpected response to retired URL %s: %v", path, response)
	}
}

func assertNoToolkitDownload(t *testing.T, a *App) {
	t.Helper()
	var count int64
	if err := a.DB.Model(&AuditEvent{}).Where("action = ?", "file.download").Count(&count).Error; err != nil || count != 0 {
		t.Fatalf("unexpected download audit count %d: %v", count, err)
	}
}

func TestRetiredBrandToolkitDeniedAcrossReplicas(t *testing.T) {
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
	const workerURL = catalogURL + "/fixture/content"
	checkRetiredToolkit(t, one, catalogURL, "", http.StatusUnauthorized)
	checkRetiredToolkit(t, one, catalogURL, "user", http.StatusForbidden)
	checkRetiredToolkit(t, one, workerURL, "user", http.StatusForbidden)
	checkRetiredToolkit(t, one, "/brand-toolkits/wrong-brand", "admin", http.StatusForbidden)
	mgWrite(t, one, "POST", "/employees/user/grants", map[string]any{
		"brand_id": bioreToolkitBrand, "module_id": "P4", "application_id": bioreToolkitApp,
		"actions": []string{"view"}, "expected_revision": 1, "reason": "fixture",
	}, 201)
	for _, app := range []*App{one, two} {
		for _, url := range []string{catalogURL, workerURL} {
			checkRetiredToolkit(t, app, url, "", 401)
			checkRetiredToolkit(t, app, url, "user", 403)
			checkRetiredToolkit(t, app, url, "admin", 403)
		}
	}
	assertNoToolkitDownload(t, seed)
	mgWrite(t, one, "PUT", "/brands/"+bioreToolkitBrand+"/applications/"+bioreToolkitApp, map[string]any{
		"module_id": "P4", "enabled": false, "expected_revision": 1, "reason": "fixture",
	}, 200)
	checkRetiredToolkit(t, two, workerURL, "user", http.StatusForbidden)
}

func TestBapeApplicationToolkitChecksBrandAndApplication(t *testing.T) {
	seed := testApp(t)
	const brand = bapeToolkitBrand
	const other = "brand-other"
	mgWrite(t, seed, "POST", "/applications", map[string]any{
		"application_id": bapeToolkitApp, "module_id": "P4", "name": "Fixture app", "actions": []string{"view"},
	}, 201)
	for _, id := range []string{brand, other} {
		if err := seed.DB.Create(&Brand{ID: id, Name: "fixture", Status: "ACTIVE", Epoch: 1, Revision: 1}).Error; err != nil {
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
	checkRetiredToolkit(t, one, base+brand+"/"+bioreToolkitApp, "user", http.StatusForbidden)
	checkRetiredToolkit(t, one, base+other+"/"+bapeToolkitApp, "user", http.StatusForbidden)
	if err := authorize(seed.DB, Principal{Kind: "employee", EmployeeID: "user"}, brand, "P4", bapeToolkitApp, "view"); err != nil {
		t.Fatal("fixture must have current view permission", err)
	}
	for _, app := range []*App{one, two} {
		for _, suffix := range []string{"", "/fixture/content", "/fixture/content/" + textHash("fixture")} {
			checkRetiredToolkit(t, app, catalogURL+suffix, "", 401)
			checkRetiredToolkit(t, app, catalogURL+suffix, "user", 403)
			checkRetiredToolkit(t, app, catalogURL+suffix, "admin", 403)
		}
	}
	if err := seed.DB.Model(&Employee{}).Where("id = ?", "user").Update("status", "INACTIVE").Error; err != nil {
		t.Fatal(err)
	}
	checkRetiredToolkit(t, two, catalogURL+"/fixture/content", "user", 401)
	assertNoToolkitDownload(t, seed)
}

func TestRetiredApplicationToolkitSeparatesBrandsAndRejectsOldGrants(t *testing.T) {
	seed := testApp(t)
	const (
		anf   = anfToolkitBrand
		hco   = hcoToolkitBrand
		other = "another-brand"
		appID = anfHcoToolkitApp
	)
	mgWrite(t, seed, "POST", "/applications", map[string]any{
		"application_id": appID, "module_id": "P4", "name": "Fixture app", "actions": []string{"view"},
	}, 201)
	for _, brand := range []string{anf, hco, other} {
		if err := seed.DB.Create(&Brand{ID: brand, Name: "fixture", Status: "ACTIVE", Epoch: 1, Revision: 1}).Error; err != nil {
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
	checkRetiredToolkit(t, one, catalogURL(anf), "", http.StatusUnauthorized)
	checkRetiredToolkit(t, one, catalogURL(other), "admin", http.StatusForbidden)
	checkRetiredToolkit(t, two, catalogURL(other)+"/fixture/content", "admin", http.StatusForbidden)
	checkRetiredToolkit(t, one, catalogURL(hco), "user", http.StatusNotFound)
	checkRetiredToolkit(t, two, catalogURL(hco)+"/fixture/content", "user", http.StatusNotFound)
	grantView(hco, 2)
	seed.Identity.(*SyntheticIdentity).Principals["reporter"] = Principal{Subject: "reporter", Kind: "employee", EmployeeID: "reporter"}
	if err := seed.DB.Create(&Employee{ID: "reporter", Name: "fixture", Status: "ACTIVE", Revision: 1}).Error; err != nil {
		t.Fatal(err)
	}
	seedHistoricalDailyAccess(t, seed, "reporter", []string{"view"})
	for _, app := range []*App{one, two} {
		for _, brand := range []string{anf, hco} {
			for _, path := range []string{catalogURL(brand), "/application-toolkits/" + brand + "/" + anfHcoDailyWorkspaceApp} {
				for _, suffix := range []string{"", "/fixture/content", "/fixture/content/" + textHash("current"), "/fixture/content/" + textHash("previous")} {
					checkRetiredToolkit(t, app, path+suffix, "reporter", 403)
					checkRetiredToolkit(t, app, path+suffix, "user", 403)
				}
			}
		}
	}
	assertNoToolkitDownload(t, seed)
}
