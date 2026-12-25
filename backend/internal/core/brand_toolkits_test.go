package core

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

func seedLegacyApp(t *testing.T, actions ...string) *App {
	t.Helper()
	seed := testApp(t)
	if err := seed.DB.Create(&Brand{ID: "77777777777777777777777777777777", Name: "Fixture brand", Status: "ACTIVE", Epoch: 1, Revision: 1}).Error; err != nil {
		t.Fatal(err)
	}
	mgWrite(t, seed, "POST", "/applications", map[string]any{
		"application_id": "p4-legacy-review", "module_id": "P4", "name": "Fixture app", "actions": actions,
	}, 201)
	mgWrite(t, seed, "PUT", "/brands/"+"77777777777777777777777777777777"+"/applications/"+"p4-legacy-review", map[string]any{
		"module_id": "P4", "enabled": true, "expected_revision": 0, "reason": "fixture",
	}, 200)
	for _, suffix := range []string{"", "/modules/P4"} {
		mgWrite(t, seed, "PUT", "/employees/user/brands/"+"77777777777777777777777777777777"+suffix, map[string]any{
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
	seed := seedLegacyApp(t, "view")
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
	const catalogURL = "/brand-toolkits/" + "77777777777777777777777777777777"
	const workerURL = catalogURL + "/fixture/content"
	checkRetiredToolkit(t, one, catalogURL, "", http.StatusUnauthorized)
	checkRetiredToolkit(t, one, catalogURL, "user", http.StatusForbidden)
	checkRetiredToolkit(t, one, workerURL, "user", http.StatusForbidden)
	checkRetiredToolkit(t, one, "/brand-toolkits/wrong-brand", "admin", http.StatusForbidden)
	mgWrite(t, one, "POST", "/employees/user/grants", map[string]any{
		"brand_id": "77777777777777777777777777777777", "module_id": "P4", "application_id": "p4-legacy-review",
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
	mgWrite(t, one, "PUT", "/brands/"+"77777777777777777777777777777777"+"/applications/"+"p4-legacy-review", map[string]any{
		"module_id": "P4", "enabled": false, "expected_revision": 1, "reason": "fixture",
	}, 200)
	checkRetiredToolkit(t, two, workerURL, "user", http.StatusForbidden)
}

func TestExportApplicationToolkitChecksBrandAndApplication(t *testing.T) {
	seed := testApp(t)
	const brand = "33333333333333333333333333333333"
	const other = "brand-other"
	mgWrite(t, seed, "POST", "/applications", map[string]any{
		"application_id": "p4-export-price-verification", "module_id": "P4", "name": "Fixture app", "actions": []string{"view"},
	}, 201)
	for _, id := range []string{brand, other} {
		if err := seed.DB.Create(&Brand{ID: id, Name: "fixture", Status: "ACTIVE", Epoch: 1, Revision: 1}).Error; err != nil {
			t.Fatal(err)
		}
		mgWrite(t, seed, "PUT", "/brands/"+id+"/applications/"+"p4-export-price-verification", map[string]any{
			"module_id": "P4", "enabled": true, "expected_revision": 0, "reason": "fixture",
		}, 200)
	}
	for _, suffix := range []string{"", "/modules/P4"} {
		mgWrite(t, seed, "PUT", "/employees/user/brands/"+brand+suffix, map[string]any{
			"active": true, "expected_revision": 0, "expected_brand_epoch": 1, "reason": "fixture",
		}, 200)
	}
	mgWrite(t, seed, "POST", "/employees/user/grants", map[string]any{
		"brand_id": brand, "module_id": "P4", "application_id": "p4-export-price-verification",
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
	catalogURL := base + brand + "/" + "p4-export-price-verification"
	checkRetiredToolkit(t, one, base+brand+"/"+"p4-legacy-review", "user", http.StatusForbidden)
	checkRetiredToolkit(t, one, base+other+"/"+"p4-export-price-verification", "user", http.StatusForbidden)
	if err := authorize(seed.DB, Principal{Kind: "employee", EmployeeID: "user"}, brand, "P4", "p4-export-price-verification", "view"); err != nil {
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
		primary = "11111111111111111111111111111111"
		partner = "22222222222222222222222222222222"
		other   = "another-brand"
		appID   = "p4-paired-review"
	)
	mgWrite(t, seed, "POST", "/applications", map[string]any{
		"application_id": appID, "module_id": "P4", "name": "Fixture app", "actions": []string{"view"},
	}, 201)
	for _, brand := range []string{primary, partner, other} {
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
	grantView(primary, 1)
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
	checkRetiredToolkit(t, one, catalogURL(primary), "", http.StatusUnauthorized)
	checkRetiredToolkit(t, one, catalogURL(other), "admin", http.StatusForbidden)
	checkRetiredToolkit(t, two, catalogURL(other)+"/fixture/content", "admin", http.StatusForbidden)
	checkRetiredToolkit(t, one, catalogURL(partner), "user", http.StatusNotFound)
	checkRetiredToolkit(t, two, catalogURL(partner)+"/fixture/content", "user", http.StatusNotFound)
	grantView(partner, 2)
	seed.Identity.(*SyntheticIdentity).Principals["reporter"] = Principal{Subject: "reporter", Kind: "employee", EmployeeID: "reporter"}
	if err := seed.DB.Create(&Employee{ID: "reporter", Name: "fixture", Status: "ACTIVE", Revision: 1}).Error; err != nil {
		t.Fatal(err)
	}
	seedHistoricalDailyAccess(t, seed, "reporter", []string{"view"})
	for _, app := range []*App{one, two} {
		for _, brand := range []string{primary, partner} {
			for _, path := range []string{catalogURL(brand), "/application-toolkits/" + brand + "/" + pairedDailyWorkspaceApp} {
				for _, suffix := range []string{"", "/fixture/content", "/fixture/content/" + textHash("current"), "/fixture/content/" + textHash("previous")} {
					checkRetiredToolkit(t, app, path+suffix, "reporter", 403)
					checkRetiredToolkit(t, app, path+suffix, "user", 403)
				}
			}
		}
	}
	assertNoToolkitDownload(t, seed)
}

// Synthetic identifiers exist only in the test binary.
func init() {
	profiles := []reviewProfile{
		{"primary", "11111111111111111111111111111111", "p4-paired-review", "PRIMARY0S01", "PRIMARY", "bee-pilot-primary", "OPS_CORE_TASK_WORKSPACE_PRIMARY_SECRET_SHA256", "PRIMARY"},
		{"partner", "22222222222222222222222222222222", "p4-paired-review", "PARTNER0S01", "PARTNER", "bee-pilot-partner", "OPS_CORE_TASK_WORKSPACE_PARTNER_SECRET_SHA256", "PARTNER"},
		{"export", "33333333333333333333333333333333", "p4-export-price-verification", "22", "EXPORT", "bee-export-workspace", "OPS_CORE_TASK_WORKSPACE_EXPORT_SECRET_SHA256", "EXPORT"},
		{"coupon", "44444444444444444444444444444444", "p4-coupon-review", "sit-coupon-review", "Coupon", "bee-coupon-workspace", "OPS_CORE_TASK_WORKSPACE_COUPON_SECRET_SHA256", "COUPON"},
		{"workbook", "55555555555555555555555555555555", "p4-workbook-review", "sit-workbook-review", "Workbook", "bee-workbook-workspace", "OPS_CORE_TASK_WORKSPACE_WORKBOOK_SECRET_SHA256", "WORKBOOK"},
		{"document", "66666666666666666666666666666666", "document-price-audit", "sit-document-review", "Document", "bee-document-workspace", "OPS_CORE_TASK_WORKSPACE_DOCUMENT_SECRET_SHA256", "DOCUMENT"},
		{"legacy", "77777777777777777777777777777777", "p4-legacy-review", "legacy-shop", "Legacy", "bee-legacy-workspace", "OPS_CORE_TASK_WORKSPACE_LEGACY_SECRET_SHA256", "LEGACY"},
	}
	reviewProfiles = readReviewProfiles(string(mustJSON(profiles)))
	if len(reviewProfiles) != len(profiles) {
		panic("invalid test review registration")
	}
	exportParts.brand, exportParts.app = reviewProfiles["export"].BrandID, reviewProfiles["export"].ApplicationID
	documentPDFParts.brand, documentPDFParts.app = reviewProfiles["document"].BrandID, reviewProfiles["document"].ApplicationID
	legacyWorkspaceScope = taskWorkspaceScopeKey{"P4", reviewProfiles["legacy"].ApplicationID, reviewProfiles["legacy"].BrandID}
}

func TestRegisteredP4ProfilesRejectAmbiguousOrIncompleteBindings(t *testing.T) {
	p, q := reviewProfiles["primary"], reviewProfiles["partner"]
	wrong := q
	wrong.Environment = p.Environment
	for _, group := range [][]reviewProfile{{p}, {p, p}, {p, wrong}, {p, q, q}, {p, q, {Role: "other"}}} {
		if len(readReviewProfiles(string(mustJSON(group)))) != 0 {
			t.Fatal("ambiguous registration accepted")
		}
	}
	if len(readReviewProfiles("")) != 0 || len(readReviewProfiles(string(mustJSON([]reviewProfile{p, q})))) != 2 {
		t.Fatal("registration must be complete")
	}
}

func TestRegisteredP4MissingDeploymentDoesNotGrantAccess(t *testing.T) {
	const legacySecret = "OPS_CORE_P4_LEGACY_WORKSPACE_SECRET_SHA256"
	if !beeWorkspaceVerifierRole.accepts(legacySecret) || beeWorkspaceVerifierRole.accepts("OPS_CORE_P4_OTHER_WORKSPACE_SECRET_SHA256") {
		t.Fatal("legacy credential not bound to its registered identity")
	}
	app := testApp(t)
	original := reviewProfiles
	reviewProfiles = nil
	t.Cleanup(func() { reviewProfiles = original })
	if beeWorkspaceVerifierRole.accepts(legacySecret) || registeredPilotPair("", "") || additionalCallbackWorkspace(taskWorkspaceScopeKey{module: "P4"}) || primaryActivityScope("", "") || isPartnerClosureScope("", "") || platformReviewScope("P4", "") {
		t.Fatal("missing deployment resolved as a valid scope")
	}
	app.registerExportEmployeePortal(http.DefaultClient, "")
	h := app.registerExportShops(http.DefaultClient, "")
	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest(http.MethodGet, ExportShopsPath, nil))
	if w.Code != http.StatusNotFound {
		t.Fatal("unexpected shop route", w.Code)
	}
	w = httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/api/core/v1/me/permissions?module_id=P4&brand_id=&application_id=", nil))
	if w.Code != http.StatusForbidden {
		t.Fatal("unregistered permission scope", w.Code)
	}
	if !retiredReportApplication("P1-Former-Daily-Report") || retiredReportApplication("p1-current-report") {
		t.Fatal("retired report boundary changed")
	}
}
