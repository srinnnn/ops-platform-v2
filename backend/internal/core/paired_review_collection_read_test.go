package core

import (
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"
)

func reviewCollectionFixture(t *testing.T) *App {
	t.Helper()
	a := testApp(t)
	for _, run := range []func() error{func() error { return MigrateTaskBindings(a.DB) }, func() error { return MigrateTaskWorkspaces(a.DB) }} {
		if err := run(); err != nil {
			t.Fatal(err)
		}
	}
	if err := a.DB.Create(&Application{ID: "p4-paired-review", ModuleID: "P4", Name: "Synthetic review", Active: true, Actions: []string{"view", "execute"}, Revision: 1}).Error; err != nil {
		t.Fatal(err)
	}
	start := now().Add(-time.Hour)
	cfg := &SharedWorkloadConfig{ServiceID: "synthetic-p4", VerifierRef: "synthetic-service-verifier", SigningKeyRef: "synthetic-signing"}
	a.taskWorkspaceGrants = map[taskWorkspaceScopeKey]taskWorkspaceGrant{}
	for _, brand := range []string{"11111111111111111111111111111111", "22222222222222222222222222222222"} {
		for _, row := range []any{
			&Brand{ID: brand, Name: "Synthetic brand", Status: "ACTIVE", Epoch: 1, Revision: 1},
			&BrandApplication{BrandID: brand, ApplicationID: "p4-paired-review", Active: true, Revision: 1},
			&BrandMembership{EmployeeID: "user", BrandID: brand, Active: true, Confirmed: true, Epoch: 1, Revision: 1},
			&ModuleMembership{EmployeeID: "user", BrandID: brand, ModuleID: "P4", Active: true, Confirmed: true, Epoch: 1, Revision: 1},
			&Grant{ID: newID(), EmployeeID: "user", BrandID: brand, Epoch: 1, ModuleID: "P4", ApplicationID: "p4-paired-review", Actions: []string{"view"}, StartsAt: &start, Status: "ACTIVE", Revision: 1},
		} {
			if err := a.DB.Create(row).Error; err != nil {
				t.Fatal(err)
			}
		}
		cfg.WorkspaceScopes = append(cfg.WorkspaceScopes, TaskWorkspaceScope{ModuleID: "P4", ApplicationID: "p4-paired-review", BrandID: brand, VerifierRef: "synthetic-" + brand})
		a.taskWorkspaceGrants[taskWorkspaceScopeKey{"P4", "p4-paired-review", brand}] = taskWorkspaceGrant{verifier: strings.Repeat("a", 64)}
	}
	a.Config.SharedWorkload = cfg
	return a
}

func reviewCollectionPath(admin bool, brand, task string) string {
	prefix := "/me/review-collections"
	if admin {
		prefix = "/admin/review-collections"
	}
	if task != "" {
		prefix += "/" + task
	}
	return prefix + "?brand_id=" + brand + "&application_id=" + "p4-paired-review"
}

func reviewCollectionRow(t *testing.T, a *App, brand, task, owner string) serviceTaskWorkspace {
	t.Helper()
	scope := workspaceScope{service: a.Config.SharedWorkload.ServiceID, module: "P4", app: "p4-paired-review", brand: brand}
	summary, _ := json.Marshal(map[string]any{"task_id": task, "brand_id": brand, "application_id": "p4-paired-review", "employee_id": owner, "state": "RUNNING", "progress_revision": 2, "shop_id": "PRIMARY0S01", "raw_token": "never-return-this", "collection": map[string]any{"state": "SUCCESS", "total": 10}})
	row := serviceTaskWorkspace{TaskKey: scope.key("task", task), OwnerKey: scope.key("request", owner, task), EmployeeScope: scope.key("employee", owner), CreationNonce: newID(), TaskID: task, EmployeeID: owner, IdempotencyKey: task, RequestSHA256: strings.Repeat("a", 64), Revision: 1, Payload: workspaceJSON(`{"raw_token":"secret-payload"}`), Summary: workspaceJSON(summary)}
	if err := a.DB.Create(&row).Error; err != nil {
		t.Fatal(err)
	}
	end := now().Add(time.Hour)
	binding := serviceTaskBinding{ID: bindingID(scope.service, task), ServiceID: scope.service, SharedTaskScope: SharedTaskScope{ModuleID: "P4", ApplicationID: scope.app, BrandID: scope.brand, TaskID: task}, EmployeeID: owner, Revision: 1, ExpiresAt: &end}
	if err := a.DB.Create(&binding).Error; err != nil {
		t.Fatal(err)
	}
	return row
}

func TestOwnerReviewCollectionSessionBoundariesAndUnavailable(t *testing.T) {
	a := reviewCollectionFixture(t)
	path := reviewCollectionPath(false, "11111111111111111111111111111111", "")
	mgRequest(t, a, "GET", path, "", "", nil, 401)
	mgRequest(t, a, "GET", reviewCollectionPath(true, "11111111111111111111111111111111", ""), "user", "", nil, 403)
	mgRequest(t, a, "GET", path+"&employee_id=admin", "user", "", nil, 403)
	for _, extra := range []string{"&state=SUCCESS", "&from=2026-01-01", "&limit=0", "&brand_id=" + "22222222222222222222222222222222"} {
		mgRequest(t, a, "GET", path+extra, "user", "", nil, 422)
	}
	mgRequest(t, a, "GET", "/me/review-collections?brand_id="+"11111111111111111111111111111111", "user", "", nil, 422)
	_, err := a.readReviewCollections(false)(a.DB, httptest.NewRequest("GET", "/api/core/v1"+path, nil), Principal{Kind: "service", EmployeeID: "admin"})
	if api, ok := err.(*APIError); !ok || api.Status != 403 {
		t.Fatalf("service principal admitted: %v", err)
	}
	a.Config.SharedWorkload = nil
	mgRequest(t, a, "GET", path, "user", "", nil, 503)
}

func TestOwnerReviewCollectionWhitelistOwnershipAndScope(t *testing.T) {
	a := reviewCollectionFixture(t)
	row := reviewCollectionRow(t, a, "11111111111111111111111111111111", "own-task", "user")
	reviewCollectionRow(t, a, "11111111111111111111111111111111", "admin-task", "admin")
	path := reviewCollectionPath(false, "11111111111111111111111111111111", "own-task")
	out := mgRequest(t, a, "GET", path, "user", "", nil, 200)
	raw, _ := json.Marshal(out)
	if strings.Contains(string(raw), "token") || strings.Contains(string(raw), "payload") || strings.Contains(string(raw), "SUCCESS") || out["state"] != "RUNNING" {
		t.Fatalf("unsafe projection: %s", raw)
	}
	collection := out["collection"].(map[string]any)
	if collection["source_state"] != "UNAVAILABLE" || collection["state"] != "UNKNOWN" {
		t.Fatal(collection)
	}
	mgRequest(t, a, "GET", reviewCollectionPath(false, "11111111111111111111111111111111", "admin-task"), "user", "", nil, 404)
	mgRequest(t, a, "GET", reviewCollectionPath(false, "22222222222222222222222222222222", "own-task"), "user", "", nil, 404)
	items := mrItems(t, mgRequest(t, a, "GET", reviewCollectionPath(false, "11111111111111111111111111111111", ""), "user", "", nil, 200))
	if len(items) != 1 || items[0]["task_id"] != "own-task" {
		t.Fatal(items)
	}
	if err := a.DB.Model(&serviceTaskWorkspace{}).Where("task_key = ?", row.TaskKey).Update("summary", `{"task_id":"own-task","employee_id":"user","brand_id":"forged","application_id":"p4-paired-review","state":"COMPLETED"}`).Error; err != nil {
		t.Fatal(err)
	}
	mgRequest(t, a, "GET", path, "user", "", nil, 404)
}

func TestOwnerReviewCollectionBindingIntegrityAndRevocation(t *testing.T) {
	for _, change := range []string{"no-binding", "revoked", "wrong-owner", "wrong-key", "wrong-employee-scope", "wrong-binding-brand", "wrong-execution"} {
		t.Run(change, func(t *testing.T) {
			a := reviewCollectionFixture(t)
			row := reviewCollectionRow(t, a, "11111111111111111111111111111111", "task", "user")
			var err error
			switch change {
			case "no-binding":
				err = a.DB.Where("task_id = ?", "task").Delete(&serviceTaskBinding{}).Error
			case "revoked":
				err = a.DB.Model(&serviceTaskBinding{}).Where("task_id = ?", "task").Update("revoked", true).Error
			case "wrong-owner":
				err = a.DB.Model(&serviceTaskBinding{}).Where("task_id = ?", "task").Update("employee_id", "admin").Error
			case "wrong-key":
				err = a.DB.Model(&serviceTaskWorkspace{}).Where("task_key = ?", row.TaskKey).Update("task_key", strings.Repeat("b", 64)).Error
			case "wrong-employee-scope":
				err = a.DB.Model(&serviceTaskWorkspace{}).Where("task_key = ?", row.TaskKey).Update("employee_scope", strings.Repeat("c", 64)).Error
			case "wrong-binding-brand":
				err = a.DB.Model(&serviceTaskBinding{}).Where("task_id = ?", "task").Update("brand_id", "22222222222222222222222222222222").Error
			case "wrong-execution":
				err = a.DB.Model(&serviceTaskBinding{}).Where("task_id = ?", "task").Update("execution_id", "missing-execution").Error
			}
			if err != nil {
				t.Fatal(err)
			}
			mgRequest(t, a, "GET", reviewCollectionPath(false, "11111111111111111111111111111111", "task"), "user", "", nil, 404)
		})
	}
}

func TestOwnerReviewCollectionExpiredHistoryStillRequiresCurrentPermission(t *testing.T) {
	a := reviewCollectionFixture(t)
	reviewCollectionRow(t, a, "11111111111111111111111111111111", "past-task", "user")
	past := now().Add(-time.Hour)
	if err := a.DB.Model(&serviceTaskBinding{}).Where("task_id = ?", "past-task").Update("expires_at", past).Error; err != nil {
		t.Fatal(err)
	}
	path := reviewCollectionPath(false, "11111111111111111111111111111111", "past-task")
	mgRequest(t, a, "GET", path, "user", "", nil, 200)
	if err := a.DB.Model(&Grant{}).Where("employee_id = ?", "user").Update("status", "REVOKED").Error; err != nil {
		t.Fatal(err)
	}
	mgRequest(t, a, "GET", path, "user", "", nil, 403)
	if err := a.DB.Model(&Brand{}).Where("id = ?", "11111111111111111111111111111111").Update("status", "INACTIVE").Error; err != nil {
		t.Fatal(err)
	}
	mgRequest(t, a, "GET", reviewCollectionPath(true, "11111111111111111111111111111111", "past-task"), "admin", "", nil, 403)
}

func TestOwnerReviewCollectionPaginationFiltersBeforeLimitAndBindsCursor(t *testing.T) {
	a := reviewCollectionFixture(t)
	reviewCollectionRow(t, a, "11111111111111111111111111111111", "first", "user")
	for i := range 130 {
		row := reviewCollectionRow(t, a, "11111111111111111111111111111111", fmt.Sprintf("hidden-%03d", i), "user")
		summary := workspaceJSON(`{}`)
		if i%2 != 0 {
			var body map[string]any
			if err := json.Unmarshal([]byte(row.Summary), &body); err != nil {
				t.Fatal(err)
			}
			body["preparation_state"] = "DRAFT"
			summary = workspaceJSON(mustJSON(body))
		}
		if err := a.DB.Model(&serviceTaskWorkspace{}).Where("task_key = ?", row.TaskKey).Update("summary", string(summary)).Error; err != nil {
			t.Fatal(err)
		}
	}
	reviewCollectionRow(t, a, "11111111111111111111111111111111", "last", "user")
	path := reviewCollectionPath(false, "11111111111111111111111111111111", "") + "&limit=1"
	one := mgRequest(t, a, "GET", path, "user", "", nil, 200)
	if items := mrItems(t, one); len(items) != 1 || items[0]["task_id"] != "last" {
		t.Fatal(one)
	}
	token := one["next_cursor"].(string)
	mgRequest(t, a, "GET", reviewCollectionPath(false, "22222222222222222222222222222222", "")+"&limit=1&cursor="+url.QueryEscape(token), "user", "", nil, 422)
	mgRequest(t, a, "GET", reviewCollectionPath(true, "11111111111111111111111111111111", "")+"&limit=1&cursor="+url.QueryEscape(token), "admin", "", nil, 422)
	two := mgRequest(t, a, "GET", path+"&cursor="+url.QueryEscape(token), "user", "", nil, 200)
	if items := mrItems(t, two); len(items) != 1 || items[0]["task_id"] != "first" || two["next_cursor"] != nil {
		t.Fatal(two)
	}
	mgRequest(t, a, "GET", path+"&cursor="+url.QueryEscape(token), "user", "", nil, 409)
}

func TestOwnerReviewCollectionDraftHiddenFromEmployeeAndAdmin(t *testing.T) {
	a := reviewCollectionFixture(t)
	frozen := reviewCollectionRow(t, a, "11111111111111111111111111111111", "first-frozen", "user")
	draft := reviewCollectionRow(t, a, "11111111111111111111111111111111", "draft", "user")
	reviewCollectionRow(t, a, "11111111111111111111111111111111", "last-legacy", "user")
	var body map[string]any
	if err := json.Unmarshal([]byte(frozen.Summary), &body); err != nil {
		t.Fatal(err)
	}
	body["preparation_state"] = "FROZEN"
	if err := a.DB.Model(&frozen).Update("summary", string(mustJSON(body))).Error; err != nil {
		t.Fatal(err)
	}
	body = nil
	if err := json.Unmarshal([]byte(draft.Summary), &body); err != nil {
		t.Fatal(err)
	}
	body["preparation_state"] = "DRAFT"
	draft.Summary = workspaceJSON(mustJSON(body))
	if err := a.DB.Model(&draft).Update("summary", string(draft.Summary)).Error; err != nil {
		t.Fatal(err)
	}
	scope := workspaceScope{service: a.Config.SharedWorkload.ServiceID, module: "P4", app: "p4-paired-review", brand: "11111111111111111111111111111111"}
	if _, visible := reviewCollectionProjection(draft, scope); visible {
		t.Fatal("draft public projection accepted")
	}
	for _, admin := range []bool{false, true} {
		who := "user"
		if admin {
			who = "admin"
		}
		mgRequest(t, a, "GET", reviewCollectionPath(admin, "11111111111111111111111111111111", "draft"), who, "", nil, 404)
		path := reviewCollectionPath(admin, "11111111111111111111111111111111", "") + "&limit=1"
		one := mgRequest(t, a, "GET", path, who, "", nil, 200)
		if items := mrItems(t, one); len(items) != 1 || items[0]["task_id"] != "last-legacy" {
			t.Fatal(one)
		}
		two := mgRequest(t, a, "GET", path+"&cursor="+url.QueryEscape(one["next_cursor"].(string)), who, "", nil, 200)
		if items := mrItems(t, two); len(items) != 1 || items[0]["task_id"] != "first-frozen" || two["next_cursor"] != nil {
			t.Fatal(two)
		}
	}
}
