package core

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"testing"
)

// Compare all persisted rows in the isolated fixture, including revisions
// and leases. A rejected operation must not update an existing row either.
func unchangedRows[T any](t *testing.T, a *App) func() {
	t.Helper()
	read := func() []T {
		t.Helper()
		var rows []T
		if err := a.DB.Order("1").Find(&rows).Error; err != nil {
			t.Fatal(err)
		}
		return rows
	}
	before := read()
	return func() {
		t.Helper()
		if !reflect.DeepEqual(before, read()) {
			t.Fatalf("denied request changed %T", before)
		}
	}
}

func requireClosedBusinessRoute(t *testing.T, reply map[string]any) {
	t.Helper()
	failure, ok := reply["error"].(map[string]any)
	if !ok || failure["code"] != "BUSINESS_FUNCTION_NOT_RELEASED" || failure["outcome"] != "NOT_APPLIED" || len(reply) != 1 {
		t.Fatal("expected only a business route rejection without a result")
	}
}

// Isolate the historical handlers in local fixtures only. Never admit a
// request on the public base endpoint to test an inner authorization rule.
func historicalAuthorizationHandler(t *testing.T, a *App) http.Handler {
	t.Helper()
	if !basePlatformDelivery {
		t.Fatal("historical handler test requires a base fixture")
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w, r = beginRequest(w, r)
		if !employeeDeviceRequestAllowed(r) {
			a.error(w, fail("UNAUTHENTICATED", http.StatusUnauthorized))
			return
		}
		if a.haCheck != nil {
			if err := a.haCheck(r.Context()); err != nil {
				a.error(w, err)
				return
			}
		}
		a.Mux.ServeHTTP(w, r)
	})
}

func checkHistoricalHandler(t *testing.T, a *App, req *http.Request, status int) map[string]any {
	t.Helper()
	out := httptest.NewRecorder()
	historicalAuthorizationHandler(t, a).ServeHTTP(out, req)
	var reply map[string]any
	if err := json.Unmarshal(out.Body.Bytes(), &reply); err != nil || out.Code != status {
		t.Fatalf("internal handler %s %s: got %d want %d, decode error %v", req.Method, req.URL.Path, out.Code, status, err)
	}
	t.Logf("internal handler %s %s: %d", req.Method, req.URL.Path, out.Code)
	return reply
}

func checkHistoricalWorkspaceRequest(t *testing.T, a *App, method, path, token string, body []byte, status int) map[string]any {
	t.Helper()
	if !basePlatformDelivery {
		return archiveTestRequest(t, a, method, path, token, bytes.NewReader(body), nil, status)
	}
	checkWorkspaces := unchangedRows[serviceTaskWorkspace](t, a)
	checkBindings := unchangedRows[serviceTaskBinding](t, a)
	requireClosedBusinessRoute(t, archiveTestRequest(t, a, method, path, token, bytes.NewReader(body), nil, 503))
	checkWorkspaces()
	checkBindings()
	t.Logf("base public HTTP %s %s: 503 NOT_APPLIED, workspaces and bindings unchanged", method, path)
	req := httptest.NewRequest(method, "/api/core/v1"+path, bytes.NewReader(body))
	req.Header.Set("Authorization", "Bearer "+token)
	reply := checkHistoricalHandler(t, a, req, status)
	if status >= 400 {
		checkWorkspaces()
		checkBindings()
	}
	return reply
}

func TestScopedTaskWorkspacesProtectEachApplicationAndBrand(t *testing.T) {
	seed := seedLegacyApp(t, "view", "execute")
	const report = "daily"
	const primary = "p4-paired-review"
	const export = "p4-export-price-verification"
	const daily = "fixture-period"
	const document = "document-price-audit"
	specs := []TaskWorkspaceScope{
		{ModuleID: "P4", ApplicationID: primary, BrandID: "primary-fixture", VerifierRef: "scope-primary"},
		{ModuleID: "P4", ApplicationID: primary, BrandID: "partner-fixture", VerifierRef: "scope-partner"},
		{ModuleID: "P4", ApplicationID: export, BrandID: "export-fixture", VerifierRef: "scope-export"},
		{ModuleID: "P1", ApplicationID: daily, BrandID: "77777777777777777777777777777777", VerifierRef: "scope-daily", Report: report},
		{ModuleID: "P4", ApplicationID: document, BrandID: "document-fixture", VerifierRef: "scope-document"},
	}
	for _, brand := range []string{"primary-fixture", "partner-fixture", "export-fixture", "document-fixture"} {
		if err := seed.DB.Create(&Brand{ID: brand, Name: brand, Status: "ACTIVE", Epoch: 1, Revision: 1}).Error; err != nil {
			t.Fatal(err)
		}
	}
	actions := []string{"view", "execute", "file.upload"}
	mgWrite(t, seed, "POST", "/applications", map[string]any{"application_id": primary, "module_id": "P4", "name": "PRIMARY/PARTNER", "actions": actions}, 201)
	mgWrite(t, seed, "POST", "/applications", map[string]any{"application_id": export, "module_id": "P4", "name": "EXPORT", "actions": actions}, 201)
	mgWrite(t, seed, "POST", "/applications", map[string]any{"application_id": document, "module_id": "P4", "name": "Document", "actions": actions}, 201)
	mgWrite(t, seed, "POST", "/applications", map[string]any{"application_id": daily, "module_id": "P1", "name": "Daily report", "actions": []string{"view", "execute", "dictionary.read"}}, 201)
	for i, scope := range specs {
		brand, app, module := scope.BrandID, scope.ApplicationID, scope.ModuleID
		mgWrite(t, seed, "PUT", "/brands/"+brand+"/applications/"+app, map[string]any{
			"module_id": module, "enabled": true, "expected_revision": 0, "reason": "fixture",
		}, 200)
		if module == "P4" {
			mgWrite(t, seed, "PUT", "/employees/user/brands/"+brand, map[string]any{"active": true, "expected_revision": 0, "expected_brand_epoch": 1, "reason": "fixture"}, 200)
		}
		mgWrite(t, seed, "PUT", "/employees/user/brands/"+brand+"/modules/"+module, map[string]any{"active": true, "expected_revision": 0, "expected_brand_epoch": 1, "reason": "fixture"}, 200)
		pilotActions := actions
		if module == "P1" {
			pilotActions = []string{"view", "execute", "dictionary.read"}
		}
		mgWrite(t, seed, "POST", "/employees/user/grants", map[string]any{
			"brand_id": brand, "module_id": module, "application_id": app,
			"actions": pilotActions, "expected_revision": i + 1, "reason": "fixture",
		}, 201)
	}
	cfg := seed.Config
	cfg.EnableLocal = false
	cfg.SharedWorkload = &SharedWorkloadConfig{
		ServiceID: "fixture", VerifierRef: "archive-verify", SigningKeyRef: "archive-sign",
		WorkspaceVerifierRef: "scope-legacy",
		ReviewPilots:         []ReviewPilotScope{{"primary-fixture", primary}, {"partner-fixture", primary}, {"export-fixture", export}},
	}
	fixture := *cfg.SharedWorkload
	fixture.WorkspaceScopes = specs
	for _, s := range specs {
		if s.ModuleID != "P1" {
			cfg.SharedWorkload.WorkspaceScopes = append(cfg.SharedWorkload.WorkspaceScopes, s)
		}
	}
	key := func(value byte) string { return base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{value}, 32)) }
	vault := &MemoryVault{Values: map[string]string{
		"archive-verify": textHash(key(1)), "scope-legacy": textHash(key(2)), "scope-primary": textHash(key(3)),
		"scope-partner": textHash(key(4)), "scope-export": textHash(key(5)), "scope-daily": textHash(key(6)), "scope-document": textHash(key(7)),
	}}
	if err := MigrateTaskBindings(seed.DB); err != nil {
		t.Fatal(err)
	}
	if _, err := NewApp(cfg, seed.DB, vault, seed.Identity); err == nil || err.Error() != "TASK_WORKSPACE_MIGRATION_REQUIRED" {
		t.Fatalf("expected 0011 prerequisite, got %v", err)
	}
	if err := MigrateTaskWorkspaces(seed.DB); err != nil {
		t.Fatal(err)
	}
	open := func() *App {
		t.Helper()
		a, err := NewApp(cfg, seed.DB, vault, seed.Identity)
		if err != nil {
			t.Fatal(err)
		}
		installFileTestGrants(t, a, &fixture, vault)
		return a
	}
	one, two := open(), open()
	create := func(owner string) []byte {
		body, _ := json.Marshal(createWorkspaceRequest{
			TaskID: "task-a", EmployeeID: owner, IdempotencyKey: "same-request", RequestSHA256: textHash("fixture"),
			Payload: json.RawMessage(`{"state":"ready"}`), Summary: json.RawMessage(`{"state":"ready"}`),
		})
		return body
	}
	request := func(i int, scope TaskWorkspaceScope) {
		t.Helper()
		path := "/service-task-workspaces/" + scope.ModuleID + "/" + scope.ApplicationID + "/" + scope.BrandID + "/tasks"
		token := key(byte(3 + i))
		archiveTestRequest(t, one, "GET", path+"?employee_id=user", key(1), nil, nil, 401)
		archiveTestRequest(t, one, "GET", path+"?employee_id=user", key(2), nil, nil, 403)
		archiveTestRequest(t, one, "GET", path+"?employee_id=user", key(byte(3+(i+1)%len(specs))), nil, nil, 403)
		checkHistoricalWorkspaceRequest(t, one, "POST", path, token, create("unknown-employee"), 403)
		created := checkHistoricalWorkspaceRequest(t, one, "POST", path, token, create("user"), 201)
		replayed := checkHistoricalWorkspaceRequest(t, two, "POST", path, token, create("user"), 200)
		if created["task_id"] != replayed["task_id"] || replayed["revision"] != float64(1) {
			t.Fatalf("unexpected replay: %v", replayed)
		}
		archiveTestRequest(t, two, "GET", path+"/task-a", token, nil, nil, 200)
	}
	for i, scope := range specs {
		request(i, scope)
	}
	for _, value := range []string{"different-report", report} {
		data, _ := json.Marshal(map[string]any{"task_id": "task-a", "employee_id": "user", "module_id": "P1", "brand_id": "77777777777777777777777777777777", "application_id": daily, "report": value})
		status := 409
		if value == report {
			status = 200
		}
		checkHistoricalWorkspaceRequest(t, two, "POST", "/service-task-intents", key(1), data, status)
	}
	for _, reused := range []byte{1, 2, 3} {
		vault.Values["scope-partner"] = textHash(key(reused))
		if _, err := NewApp(cfg, seed.DB, vault, seed.Identity); err == nil || err.Error() != "TASK_WORKSPACE_VERIFIER_UNAVAILABLE" {
			t.Fatalf("reuse of verifier %d accepted: %v", reused, err)
		}
	}
}

func TestWorkspaceScopeConfigAndHADigest(t *testing.T) {
	c := Config{Mode: "test", SharedWorkload: &SharedWorkloadConfig{
		ServiceID: "service", VerifierRef: "archive-proof", SigningKeyRef: "service-sign",
		WorkspaceVerifierRef: "legacy-proof",
	}}
	row := HAContract{ConfigDigest: "legacy-config"}
	signer := bytes.Repeat([]byte{1}, 32)
	archive := textHash("archive")
	legacyProof := textHash("legacy")
	vault := &MemoryVault{Values: map[string]string{
		"archive-proof": archive, "legacy-proof": legacyProof, "primary-proof": textHash("primary"),
		"service-sign": base64.StdEncoding.EncodeToString(signer),
	}}
	legacy, err := withWorkloadConfigDigest(c, vault, row)
	want := digest([]string{digest([]string{row.ConfigDigest, digest([]string{textHash(string(signer)), archive})}), legacyProof})
	if err != nil || legacy.ConfigDigest != want {
		t.Fatalf("legacy HA digest changed: %v", err)
	}
	scope := TaskWorkspaceScope{ModuleID: "P4", ApplicationID: "p4-paired-review", BrandID: "primary-fixture", VerifierRef: "primary-proof"}
	c.SharedWorkload.WorkspaceScopes = []TaskWorkspaceScope{scope}
	if err := c.validateSharedWorkload(); err == nil {
		t.Fatal("accepted grant without a matching registered P4 pilot")
	}
	c.SharedWorkload.ReviewPilots = []ReviewPilotScope{{scope.BrandID, scope.ApplicationID}}
	if err := c.validateSharedWorkload(); err != nil {
		t.Fatal(err)
	}
	newHA, err := withWorkloadConfigDigest(c, vault, row)
	if err != nil || newHA.ConfigDigest == legacy.ConfigDigest {
		t.Fatalf("scoped configuration not bound into digest: %v", err)
	}
	vault.Values["primary-proof"] = textHash("rotated")
	rotated, err := withWorkloadConfigDigest(c, vault, row)
	if err != nil || rotated.ConfigDigest == newHA.ConfigDigest {
		t.Fatalf("rotated verifier not bound into digest: %v", err)
	}
	c.SharedWorkload.WorkspaceScopes = append(c.SharedWorkload.WorkspaceScopes, scope)
	if err := c.validateSharedWorkload(); err == nil {
		t.Fatal("accepted repeated scope")
	}
	if !beeScopedWorkspaceRole.accepts("OPS_CORE_TASK_WORKSPACE_PRIMARY_SECRET_SHA256") ||
		beeScopedWorkspaceRole.accepts("OPS_CORE_P4_LEGACY_WORKSPACE_SECRET_SHA256") ||
		beeScopedWorkspaceRole.accepts("OPS_CORE_TASK_WORKSPACE_PRIMARY_SECRET") {
		t.Fatal("invalid BEE scoped workspace verifier role")
	}
}

func TestPairedDailyWorkspaceConfigRequiresExactFileScopeAndIndependentVerifier(t *testing.T) {
	primary := TaskWorkspaceScope{ModuleID: "P1", ApplicationID: pairedDailyWorkspaceApp, BrandID: "11111111111111111111111111111111", VerifierRef: "primary-daily-proof"}
	partner := TaskWorkspaceScope{ModuleID: "P1", ApplicationID: pairedDailyWorkspaceApp, BrandID: "22222222222222222222222222222222", VerifierRef: "partner-daily-proof"}
	cfg := Config{Mode: "test", SharedWorkload: &SharedWorkloadConfig{
		ServiceID: "fixture", VerifierRef: "archive-proof", SigningKeyRef: "service-sign",
	}}
	for _, scopes := range [][]TaskWorkspaceScope{{primary}, {partner}, {primary, partner}} {
		cfg.SharedWorkload.WorkspaceScopes = scopes
		if err := cfg.validateSharedWorkload(); err != nil {
			t.Fatalf("valid explicit file scope rejected: %v", err)
		}
	}
	for _, changes := range []func(*TaskWorkspaceScope){
		func(scope *TaskWorkspaceScope) { scope.BrandID = "77777777777777777777777777777777" },
		func(scope *TaskWorkspaceScope) { scope.BrandID = "another-brand" },
		func(scope *TaskWorkspaceScope) { scope.ApplicationID = "p1-other-report" },
		func(scope *TaskWorkspaceScope) { scope.ApplicationID = "p1-legacy-daily-report" },
		func(scope *TaskWorkspaceScope) { scope.ModuleID = "P4" },
		func(scope *TaskWorkspaceScope) { scope.Report = "daily" },
		func(scope *TaskWorkspaceScope) { scope.VerifierRef = cfg.SharedWorkload.VerifierRef },
	} {
		bad := primary
		changes(&bad)
		cfg.SharedWorkload.WorkspaceScopes = []TaskWorkspaceScope{bad}
		if err := cfg.validateSharedWorkload(); err == nil {
			t.Fatalf("unexpectedly accepted %+v", bad)
		}
	}
	bad := partner
	bad.VerifierRef = primary.VerifierRef
	cfg.SharedWorkload.WorkspaceScopes = []TaskWorkspaceScope{primary, bad}
	if err := cfg.validateSharedWorkload(); err == nil {
		t.Fatal("accepted the same verifier reference for PRIMARY and PARTNER")
	}

	proof := textHash("fixture-primary-proof")
	archive := textHash("fixture-archive-proof")
	vault := &MemoryVault{Values: map[string]string{primary.VerifierRef: proof, partner.VerifierRef: proof}}
	cfg.SharedWorkload.WorkspaceScopes = []TaskWorkspaceScope{primary}
	grants, err := loadWorkspaceGrants(cfg.SharedWorkload, vault, archive)
	if err != nil || len(grants) != 1 || grants[primary.scopeKey()].verifier != proof {
		t.Fatalf("unconfigured PARTNER scope received a grant: %v", err)
	}
	cfg.SharedWorkload.WorkspaceScopes = []TaskWorkspaceScope{primary, partner}
	if _, err := loadWorkspaceGrants(cfg.SharedWorkload, vault, archive); err == nil {
		t.Fatal("accepted different references to the same verifier")
	}
	delete(vault.Values, partner.VerifierRef)
	if _, err := loadWorkspaceGrants(cfg.SharedWorkload, vault, archive); err == nil {
		t.Fatal("accepted missing PARTNER verifier")
	}
}

func TestPairedDailyWorkspaceExplicitBeeBindings(t *testing.T) {
	cfg, _ := reviewEnrollmentFixture(t)
	checkPairedCredentials(t, cfg)
}
func TestPairedDailyWorkspaceInstalledProfile(t *testing.T) {
	_, cfg, err := SITPilotWorkspaceProfiles(bundledSITWorkspaceConfig(t))
	if err != nil {
		t.Fatal(err)
	}
	checkPairedCredentials(t, cfg)
}
func checkPairedCredentials(t *testing.T, cfg Config) {
	t.Helper()
	cfg.SharedWorkload.WorkspaceScopes = append(cfg.SharedWorkload.WorkspaceScopes,
		TaskWorkspaceScope{ModuleID: "P1", ApplicationID: pairedDailyWorkspaceApp, BrandID: "11111111111111111111111111111111", VerifierRef: "primary-daily-proof"},
		TaskWorkspaceScope{ModuleID: "P1", ApplicationID: pairedDailyWorkspaceApp, BrandID: "22222222222222222222222222222222", VerifierRef: "partner-daily-proof"},
	)
	cfg.SecretProvider.Bindings["primary-daily-proof"] = "OPS_CORE_TASK_WORKSPACE_PRIMARY_P1_SECRET_SHA256"
	cfg.SecretProvider.Bindings["partner-daily-proof"] = "OPS_CORE_TASK_WORKSPACE_PARTNER_P1_SECRET_SHA256"
	if err := cfg.Validate(); err != nil {
		t.Fatalf("valid BEE bindings rejected: %v", err)
	}
	cfg.SecretProvider.Bindings["partner-daily-proof"] = cfg.SecretProvider.Bindings["primary-daily-proof"]
	if err := cfg.Validate(); err == nil {
		t.Fatal("accepted the same BEE variable for both brands")
	}
}

func TestRetiredReportRegistrationAndLegacyGrants(t *testing.T) {
	for _, legacy := range []string{pairedDailyWorkspaceApp, legacyDailyApp} {
		t.Run(legacy, func(t *testing.T) {
			testRetiredReportAccess(t, legacy)
		})
	}
}
