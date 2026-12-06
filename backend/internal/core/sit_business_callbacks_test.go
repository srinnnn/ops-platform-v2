package core

import (
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"
)

func TestSITBusinessCallbacksOverTLS(t *testing.T) {
	a := seedBioreApp(t, "view", "execute")
	mgWrite(t, a, "POST", "/employees/user/grants", map[string]any{"brand_id": bioreToolkitBrand, "module_id": "P4", "application_id": bioreToolkitApp, "actions": []string{"view"}, "expected_revision": 1, "reason": "fixture"}, 201)
	if err := MigrateTaskBindings(a.DB); err != nil {
		t.Fatal(err)
	}
	if err := MigrateTaskWorkspaces(a.DB); err != nil {
		t.Fatal(err)
	}
	biore := taskWorkspaceScopeKey{"P1", bioreDailyApp, bioreToolkitBrand}
	scopes := []taskWorkspaceScopeKey{biore, bioreWorkspaceScope, {"P4", anfHcoToolkitApp, anfToolkitBrand}, {"P4", anfHcoToolkitApp, hcoToolkitBrand}}
	for _, cfg := range sitFiveWorkspaceScopes {
		if cfg.scope.ModuleID == "P4" {
			scopes = append(scopes, cfg.scope.scopeKey())
		}
	}
	cfg := a.Config
	cfg.EnableLocal = false
	cfg.SharedNASRoot = t.TempDir()
	cfg.SharedWorkload = &SharedWorkloadConfig{ServiceID: "fixture", VerifierRef: "service", SigningKeyRef: "signing", WorkspaceVerifierRef: "biore"}
	vault := &MemoryVault{Values: map[string]string{"service": textHash(portableTestProof(t)), "signing": base64.StdEncoding.EncodeToString([]byte(strings.Repeat("s", 32)))}}
	tokens := map[taskWorkspaceScopeKey]string{}
	for _, s := range scopes {
		token := portableTestProof(t)
		tokens[s] = token
		if s == bioreWorkspaceScope {
			vault.Values["biore"] = textHash(token)
			continue
		}
		ref := "fixture-" + s.brand[:8]
		ws := TaskWorkspaceScope{ModuleID: s.module, ApplicationID: s.application, BrandID: s.brand, VerifierRef: ref}
		if s == biore {
			ws.Report = "daily"
		}
		vault.Values[ref] = textHash(token)
		cfg.SharedWorkload.WorkspaceScopes = append(cfg.SharedWorkload.WorkspaceScopes, ws)
		if s.application == anfHcoToolkitApp {
			cfg.SharedWorkload.ReviewPilots = append(cfg.SharedWorkload.ReviewPilots, ReviewPilotScope{BrandID: s.brand, ApplicationID: s.application})
		}
		if s.application == rapidoSITApplication {
			cfg.SharedWorkload.RapidoCollection = &ReviewPilotScope{BrandID: s.brand, ApplicationID: s.application}
		}
	}
	core, err := NewApp(cfg, a.DB, vault, &SessionIdentity{})
	if err != nil {
		t.Fatal(err)
	}
	private := httptest.NewTLSServer(core.registerBAPEShops(http.DefaultClient, "https://fixture.invalid"))
	defer private.Close()
	call := func(method, path, bearer string) (int, string) {
		t.Helper()
		r, err := http.NewRequest(method, private.URL+"/api/core/v1"+path, nil)
		if err != nil {
			t.Fatal(err)
		}
		if bearer != "" {
			r.Header.Set("Authorization", "Bearer "+bearer)
		}
		response, err := private.Client().Do(r)
		if err != nil {
			t.Fatal(err)
		}
		defer response.Body.Close()
		body, err := io.ReadAll(response.Body)
		if err != nil {
			t.Fatal(err)
		}
		var result struct{ Error struct{ Code string } }
		_ = json.Unmarshal(body, &result)
		return response.StatusCode, result.Error.Code
	}
	workspace := func(s taskWorkspaceScopeKey) string {
		return "/service-task-workspaces/" + s.module + "/" + s.application + "/" + s.brand + "/tasks"
	}
	query := func(s taskWorkspaceScopeKey) string {
		return "/me/permissions?" + (url.Values{"brand_id": {s.brand}, "module_id": {s.module}, "application_id": {s.application}}).Encode()
	}
	check := func(method, path, bearer string, expected int) {
		t.Helper()
		got, detail := call(method, path, bearer)
		if got != expected {
			t.Fatalf("%s %s: got %d (%s) want %d", method, path, got, detail, expected)
		}
	}
	for _, s := range scopes {
		path := workspace(s)
		for _, op := range []struct{ method, suffix string }{{"GET", ""}, {"POST", ""}, {"GET", "/job"}, {"PUT", "/job"}} {
			check(op.method, path+op.suffix, "", 401)
		}
		check("GET", query(s), "", 401)
		other := tokens[bioreWorkspaceScope]
		if s == bioreWorkspaceScope {
			other = tokens[biore]
		}
		check("GET", path+"?employee_id=user&cursor=0", other, 403)
	}
	check("GET", workspace(bioreWorkspaceScope)+"?employee_id=user&cursor=0", tokens[bioreWorkspaceScope], 200)
	session := newID()
	if err := a.DB.Create(&LoginSession{EmployeeID: "user", SessionHash: textHash(session), CSRFHash: textHash(newID()), Active: true, ExpiresAt: now().Add(time.Hour)}).Error; err != nil {
		t.Fatal(err)
	}
	request, err := http.NewRequest("GET", private.URL+"/api/core/v1"+query(bioreWorkspaceScope), nil)
	if err != nil {
		t.Fatal(err)
	}
	request.AddCookie(&http.Cookie{Name: sessionCookie, Value: session})
	reply, err := private.Client().Do(request)
	if err != nil {
		t.Fatal(err)
	}
	var granted struct {
		EmployeeID  string `json:"employee_id"`
		BrandID     string `json:"brand_id"`
		Permissions []Permission
	}
	err = json.NewDecoder(reply.Body).Decode(&granted)
	reply.Body.Close()
	if err != nil || reply.StatusCode != 200 || granted.EmployeeID != "user" || granted.BrandID != bioreToolkitBrand || len(granted.Permissions) != 1 || granted.Permissions[0] != (Permission{"P4", bioreToolkitApp, "view"}) {
		t.Fatalf("missing original employee grant %d %v", reply.StatusCode, granted)
	}

	for _, route := range []struct{ method, suffix string }{{"GET", "/job/report-rules"}, {"GET", "/job/files/op"}, {"PUT", "/job/files/op"}, {"GET", "/job/files/op/content"}} {
		check(route.method, workspace(biore)+route.suffix, "", 401)
		check(route.method, workspace(bioreWorkspaceScope)+route.suffix, "", 404)
	}
	for _, b := range []string{anfToolkitBrand, hcoToolkitBrand} {
		path := "/p3-sort-collections/" + b + "/" + strings.Repeat("a", 64)
		check("GET", query(taskWorkspaceScopeKey{"P3", sortCollectApp, b}), "", 401)
		check("GET", path, "", 401)
		check("PUT", path+"/request", "", 401)
		check("PUT", path+"/capture", "", 404)
	}
	price := taskWorkspaceScopeKey{"P3", "p3-bape-price-adjustment", bapeToolkitBrand}
	check("GET", query(price), "", 401)
	check("GET", query(price)+"&module_id=P3", "", 403)
	check("GET", query(taskWorkspaceScopeKey{"P3", sortCollectApp, bapeToolkitBrand}), "", 403)
	check("GET", query(taskWorkspaceScopeKey{"P4", ritualsPriceAuditApp, anfToolkitBrand}), "", 403)
	check("GET", "/p3-sort-collections/"+bapeToolkitBrand+"/job", "", 404)
	check("GET", "/rituals-pdf/job/file/content", "", 401)
	dict := "/brands/" + bioreToolkitBrand + "/field-dictionary?application_id=" + bioreDailyApp + "&report=daily"
	check("GET", dict, "", 401)
	check("GET", dict+"&catalog_version=synthetic", "", 401)
	check("GET", dict+"&report=another", "", 403)
	check("GET", dict+"&extra=1", "", 403)
	check("GET", "/audit-events", "", 404)
}
