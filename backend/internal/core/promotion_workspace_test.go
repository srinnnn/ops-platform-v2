package core

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

const (
	promotionPath        = "/api/core/v1/service-task-workspaces/P3/" + bapePromotionApp + "/" + bapeToolkitBrand + "/tasks"
	promotionQuery       = "brand_id=" + bapeToolkitBrand + "&application_id=" + bapePromotionApp
	promotionPermissions = "/api/core/v1/me/permissions?" + promotionQuery + "&module_id=P3"
	promotionEntry       = "/api/core/v1/me/workbench-task-entry?" + promotionQuery
)

func newPromotionWorkspaceTestApp(t *testing.T, seed *App, bearer string) *App {
	t.Helper()
	if err := MigrateTaskBindings(seed.DB); err != nil {
		t.Fatal(err)
	}
	if err := MigrateTaskWorkspaces(seed.DB); err != nil {
		t.Fatal(err)
	}
	cfg := seed.Config
	cfg.EnableLocal = false
	cfg.SharedWorkload = &SharedWorkloadConfig{
		ServiceID: "fixture", VerifierRef: "archive-ref", SigningKeyRef: "signing-ref",
		WorkspaceScopes: []TaskWorkspaceScope{{"P3", bapePromotionApp, bapeToolkitBrand, "promotion-ref", ""}},
	}
	vault := &MemoryVault{Values: map[string]string{
		"archive-ref": textHash(portableTestProof(t)), "promotion-ref": textHash(bearer),
	}}
	app, err := NewApp(cfg, seed.DB, vault, seed.Identity)
	if err != nil {
		t.Fatal(err)
	}
	return app
}

func TestBAPEPromotionWorkspaceOnlyExplicitScope(t *testing.T) {
	cfg := SharedWorkloadConfig{VerifierRef: "archive-ref", SigningKeyRef: "signing-ref"}
	scope := TaskWorkspaceScope{"P3", bapePromotionApp, bapeToolkitBrand, "promotion-ref", ""}
	for _, mutate := range []func(*TaskWorkspaceScope){
		func(s *TaskWorkspaceScope) { s.BrandID = plannedBrandID("AAPE") },
		func(s *TaskWorkspaceScope) { s.ApplicationID = "p3-aape-promotion-config" },
		func(s *TaskWorkspaceScope) { s.ApplicationID = bapePriceApp },
		func(s *TaskWorkspaceScope) { s.ApplicationID = bapeToolkitApp },
		func(s *TaskWorkspaceScope) { s.ModuleID = "P4" },
		func(s *TaskWorkspaceScope) { s.Report = "other" },
		func(s *TaskWorkspaceScope) { s.VerifierRef = cfg.VerifierRef },
	} {
		cfg.WorkspaceScopes = []TaskWorkspaceScope{scope}
		mutate(&cfg.WorkspaceScopes[0])
		if cfg.validateWorkspaceScopes(nil) == nil {
			t.Fatalf("accepted invalid promotion scope: %+v", cfg.WorkspaceScopes[0])
		}
	}
	cfg.RapidoCollection = &ReviewPilotScope{BrandID: scope.BrandID, ApplicationID: scope.ApplicationID}
	scope.ModuleID = "P4"
	cfg.WorkspaceScopes = []TaskWorkspaceScope{scope}
	if cfg.validateWorkspaceScopes(nil) == nil {
		t.Fatal("the P3 application cannot be registered for P4 collection")
	}
}

func TestBAPEPromotionWorkspacePrivateCallbacks(t *testing.T) {
	seed := testApp(t)
	actions := []string{"view", "execute", "file.upload", "file.download"}
	grant := Grant{ID: "promo", EmployeeID: "user", BrandID: bapeToolkitBrand, ModuleID: "P3", ApplicationID: bapePromotionApp,
		Actions: actions, Status: "ACTIVE", Epoch: 1, StartsAt: syntheticGrantStart()}
	for _, row := range []any{
		&Brand{ID: bapeToolkitBrand, Name: "BAPE", VerificationStatus: "VERIFIED", Status: "ACTIVE", Epoch: 1},
		&Application{ID: bapePromotionApp, ModuleID: "P3", Active: true, Actions: actions},
		&BrandApplication{BrandID: bapeToolkitBrand, ApplicationID: bapePromotionApp, Active: true},
		&BrandMembership{EmployeeID: "user", BrandID: bapeToolkitBrand, Active: true, Confirmed: true, Epoch: 1},
		&ModuleMembership{EmployeeID: "user", BrandID: bapeToolkitBrand, ModuleID: "P3", Active: true, Confirmed: true, Epoch: 1},
		&grant,
	} {
		if err := seed.DB.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	bearer := portableTestProof(t)
	private := seed.registerBAPEShops(http.DefaultClient, "https://fixture.invalid")
	call := func(method, path, proof string, body any, want int) map[string]any {
		t.Helper()
		raw, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		r := httptest.NewRequest(method, path, bytes.NewReader(raw))
		r.Header.Set("Content-Type", "application/json")
		if proof == "user" || proof == "admin" {
			r.Header.Set("X-Synthetic-Identity", proof)
		} else if proof != "" {
			r.Header.Set("Authorization", "Bearer "+proof)
		}
		w := httptest.NewRecorder()
		private.ServeHTTP(w, r)
		if w.Code != want {
			t.Fatalf("%s %s returned %d, want %d: %s", method, path, w.Code, want, w.Body.String())
		}
		var result map[string]any
		if want < 300 {
			if err := json.Unmarshal(w.Body.Bytes(), &result); err != nil {
				t.Fatal(err)
			}
		}
		return result
	}
	list := promotionPath + "?employee_id=user"
	call("GET", promotionPermissions, "user", nil, 403)
	call("GET", promotionEntry, "user", nil, 404)
	call("GET", list, bearer, nil, 404)
	app := newPromotionWorkspaceTestApp(t, seed, bearer)
	private = app.registerBAPEShops(http.DefaultClient, "https://fixture.invalid")
	for _, path := range []string{promotionPermissions, promotionEntry} {
		call("GET", path, "", nil, 401)
		for _, extra := range []string{"&application_id=" + bapePromotionApp, "&brand_id=" + bapeToolkitBrand, "&module_id=P3", "&other=1"} {
			call("GET", path+extra, "user", nil, 403)
		}
		call("GET", strings.Replace(path, bapeToolkitBrand, plannedBrandID("AAPE"), 1), "user", nil, 403)
		call("GET", strings.Replace(path, bapePromotionApp, "p3-aape-promotion-config", 1), "user", nil, 403)
	}
	call("GET", strings.Replace(promotionEntry, bapePromotionApp, bapePriceApp, 1), "user", nil, 403)
	call("GET", promotionEntry, "admin", nil, 404)
	if got := call("GET", promotionPermissions, "user", nil, 200); got["employee_id"] != "user" || len(got["permissions"].([]any)) != 4 {
		t.Fatal(got)
	}
	if got := call("GET", promotionEntry, "user", nil, 200); got["entry"] != "P3_PROMOTION_PREVIEW" || got["reason"] != "AVAILABLE" {
		t.Fatal(got)
	}
	call("GET", list, "user", nil, 401)
	call("GET", list, portableTestProof(t), nil, 401)
	call("GET", list+"&employee_id=user", bearer, nil, 422)
	call("GET", strings.Replace(list, bapeToolkitBrand, plannedBrandID("AAPE"), 1), bearer, nil, 404)
	call("GET", promotionPath+"/one/execution", bearer, nil, 404)
	call("GET", promotionPath+"/one/files/op", bearer, nil, 404)
	create := createWorkspaceRequest{TaskID: "one", EmployeeID: "user", IdempotencyKey: "same-key", RequestSHA256: textHash("one"),
		Payload: json.RawMessage(`{"state":"reading"}`), Summary: json.RawMessage(`{"step":1}`)}
	if basePlatformDelivery {
		call("POST", promotionPath, bearer, create, 503)
		return
	}
	call("POST", promotionPath, bearer, create, 201)
	call("POST", promotionPath+"?employee_id=admin", bearer, create, 422)
	create.TaskID = "two"
	if got := call("POST", promotionPath, bearer, create, 200); got["task_id"] != "one" || got["revision"] != float64(1) {
		t.Fatal(got)
	}
	create.RequestSHA256 = textHash("different")
	call("POST", promotionPath, bearer, create, 409)
	if got := call("GET", list, bearer, nil, 200); len(got["items"].([]any)) != 1 {
		t.Fatal(got)
	}
	if got := call("GET", list+"&idempotency_key=same-key", bearer, nil, 200); got["items"].([]any)[0].(map[string]any)["payload"] != nil {
		t.Fatal("list returned a full workspace")
	}
	item := promotionPath + "/one"
	call("GET", item+"?employee_id=admin", bearer, nil, 422)
	update := replaceWorkspaceRequest{ExpectedRevision: 1, Payload: json.RawMessage(`{"state":"review"}`), Summary: json.RawMessage(`{"step":2}`)}
	call("PUT", item, bearer, update, 200)
	call("PUT", item+"?expected_revision=2", bearer, update, 422)
	update.Payload = create.Payload
	call("PUT", item, bearer, update, 409)
	if got := call("GET", item, bearer, nil, 200); got["employee_id"] != "user" || got["revision"] != float64(2) || got["payload"].(map[string]any)["state"] != "review" {
		t.Fatal(got)
	}
	create.EmployeeID = "admin"
	call("POST", promotionPath, bearer, create, 404)
	update.ExpectedRevision = 2
	for i := range actions {
		grant.Actions = append(append([]string{}, actions[:i]...), actions[i+1:]...)
		if err := app.DB.Save(&grant).Error; err != nil {
			t.Fatal(err)
		}
		call("GET", item, bearer, nil, 403)
		call("PUT", item, bearer, update, 403)
	}
	grant.Actions = actions
	if err := app.DB.Save(&grant).Error; err != nil {
		t.Fatal(err)
	}
	if err := app.DB.Model(&Brand{}).Where("id = ?", bapeToolkitBrand).Update("name", "AAPE").Error; err != nil {
		t.Fatal(err)
	}
	call("GET", list, bearer, nil, 403)
	call("GET", item, bearer, nil, 403)
	if got := call("GET", promotionEntry, "user", nil, 200); got["reason"] != "NOT_RELEASED" {
		t.Fatal(got)
	}
}
