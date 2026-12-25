package core

import (
	"bytes"
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"
)

func mgRequest(t *testing.T, a *App, method, path, actor, key string, body any, status int) map[string]any {
	t.Helper()
	raw, _ := json.Marshal(body)
	req := httptest.NewRequest(method, "/api/core/v1"+path, bytes.NewReader(raw))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Synthetic-Identity", actor)
	if key != "" {
		req.Header.Set("Idempotency-Key", key)
	}
	w := httptest.NewRecorder()
	a.ServeHTTP(w, req)
	if w.Code != status {
		t.Fatalf("%s %s: status %d want %d: %s", method, path, w.Code, status, w.Body.String())
	}
	var result map[string]any
	if e := json.Unmarshal(w.Body.Bytes(), &result); e != nil {
		t.Fatal(e)
	}
	return result
}
func mgWrite(t *testing.T, a *App, method, path string, body any, status int) map[string]any {
	if method == "POST" && strings.HasSuffix(path, "/grants") && status == 201 {
		if values, ok := body.(map[string]any); ok {
			copyValues := make(map[string]any, len(values)+1)
			for k, v := range values {
				copyValues[k] = v
			}
			if _, exists := copyValues["starts_at"]; !exists {
				copyValues["starts_at"] = syntheticGrantStart()
			}
			body = copyValues
		}
	}
	if method == "POST" && strings.HasSuffix(path, "/grants") && status == 201 {
		if values, ok := body.(map[string]any); ok {
			copyValues := make(map[string]any, len(values)+1)
			for k, v := range values {
				copyValues[k] = v
			}
			if _, exists := copyValues["starts_at"]; !exists {
				copyValues["starts_at"] = syntheticGrantStart()
			}
			body = copyValues
		}
	}
	return mgRequest(t, a, method, path, "admin", newID(), body, status)
}
func mgSeed(t *testing.T, a *App) string {
	t.Helper()
	b := mgWrite(t, a, "POST", "/brands", map[string]any{"name": "合成品牌"}, 201)
	bid := b["brand_id"].(string)
	if b["status"] != "INACTIVE" {
		t.Fatal("brand starts enabled")
	}
	mgWrite(t, a, "PATCH", "/brands/"+bid, map[string]any{"status": "ACTIVE", "expected_revision": 1, "reason": "start"}, 200)
	mgWrite(t, a, "POST", "/applications", map[string]any{"application_id": "daily", "module_id": "P1", "name": "日报", "actions": []string{"view", "execute", "employee.grant.manage"}}, 201)
	mgWrite(t, a, "PUT", "/brands/"+bid+"/applications/daily", map[string]any{"module_id": "P1", "enabled": true, "expected_revision": 0, "reason": "open"}, 200)
	mgParents(t, a, bid, 1, 0)
	return bid
}
func mgParents(t *testing.T, a *App, bid string, epoch, rev int) {
	t.Helper()
	for _, suffix := range []string{"", "/modules/P1"} {
		mgWrite(t, a, "PUT", "/employees/user/brands/"+bid+suffix, map[string]any{"active": true, "expected_revision": rev, "expected_brand_epoch": epoch, "reason": "approve"}, 200)
	}
}
func mgAllow(t *testing.T, a *App, bid string, rev int, role any, actions []string) map[string]any {
	t.Helper()
	return mgWrite(t, a, "POST", "/employees/user/grants", map[string]any{"brand_id": bid, "module_id": "P1", "application_id": "daily", "role_id": role, "actions": actions, "expires_at": nil, "expected_revision": rev, "reason": "approve"}, 201)
}
func mgPermissions(t *testing.T, a *App, bid string) map[string]bool {
	t.Helper()
	v := mgRequest(t, a, "GET", "/me/permissions?brand_id="+bid, "user", "", nil, 200)
	actions := map[string]bool{}
	for _, p := range v["permissions"].([]any) {
		actions[p.(map[string]any)["action"].(string)] = true
	}
	return actions
}

func TestManagementPreopenIdempotencyAndLastAdmin(t *testing.T) {
	a := testApp(t)
	one := mgRequest(t, a, "POST", "/employees", "admin", "same", map[string]any{"name": "Alice"}, 201)
	two := mgRequest(t, a, "POST", "/employees", "admin", "same", map[string]any{"name": "Alice"}, 201)
	if one["employee_id"] != two["employee_id"] || one["is_superadmin"] != false {
		t.Fatal("idempotency or privilege default failed")
	}
	mgRequest(t, a, "POST", "/employees", "admin", "same", map[string]any{"name": "Bob"}, 409)
	mgRequest(t, a, "POST", "/employees", "user", newID(), map[string]any{"name": "Evil"}, 403)
	mgWrite(t, a, "POST", "/employees", map[string]any{"name": "Evil", "is_superadmin": true}, 422)
	mgRequest(t, a, "PUT", "/employees/user/superadmin", "user", newID(), map[string]any{"enabled": true, "expected_revision": 1, "reason": "self"}, 403)
	mgWrite(t, a, "PUT", "/employees/admin/superadmin", map[string]any{"enabled": false, "expected_revision": 1, "reason": "last"}, 409)
	mgWrite(t, a, "PATCH", "/employees/admin", map[string]any{"status": "INACTIVE", "expected_revision": 1, "reason": "last"}, 409)
}

func TestManagementFourLevelsRoleUnionAndRevocation(t *testing.T) {
	a := testApp(t)
	bid := mgSeed(t, a)
	if len(mgPermissions(t, a, bid)) != 0 {
		t.Fatal("parent memberships grant actions implicitly")
	}
	role := mgWrite(t, a, "POST", "/roles", map[string]any{"name": "viewer", "permissions": []Permission{{ModuleID: "P1", ApplicationID: "daily", Action: "view"}}}, 201)
	rg := mgAllow(t, a, bid, 1, role["role_id"], []string{})
	pg := mgAllow(t, a, bid, 2, nil, []string{"execute"})
	perms := mgPermissions(t, a, bid)
	if len(perms) != 2 || !perms["view"] || !perms["execute"] {
		t.Fatal("role and personal permissions must combine")
	}
	mgWrite(t, a, "POST", "/employees/user/grants/"+pg["grant_id"].(string)+"/revoke", map[string]any{"brand_id": bid, "expected_revision": 1, "reason": "withdraw"}, 200)
	perms = mgPermissions(t, a, bid)
	if len(perms) != 1 || !perms["view"] {
		t.Fatal("personal revoke must preserve role")
	}
	mgWrite(t, a, "POST", "/employees/user/grants/"+rg["grant_id"].(string)+"/revoke", map[string]any{"brand_id": bid, "expected_revision": 1, "reason": "withdraw"}, 200)
	if len(mgPermissions(t, a, bid)) != 0 {
		t.Fatal("revocation must apply immediately")
	}
}

func TestManagementRevokeChangesGrantOnlyOnce(t *testing.T) {
	a := testApp(t)
	brandID := mgSeed(t, a)
	grantID := mgAllow(t, a, brandID, 1, nil, []string{"view"})["grant_id"].(string)
	endpoint := "/employees/user/grants/" + grantID + "/revoke"

	var employeeBefore Employee
	if err := a.DB.First(&employeeBefore, "id = ?", "user").Error; err != nil {
		t.Fatal(err)
	}

	const originalKey = "first-revocation"
	original := map[string]any{"brand_id": brandID, "expected_revision": 1, "reason": "withdraw"}
	first := mgRequest(t, a, "POST", endpoint, "admin", originalKey, original, 200)
	replayed := mgRequest(t, a, "POST", endpoint, "admin", originalKey, original, 200)
	for _, receipt := range []map[string]any{first, replayed} {
		if receipt["grant_id"] != grantID || receipt["status"] != "REVOKED" || receipt["revision"] != float64(2) {
			t.Fatalf("unexpected revocation receipt: %v", receipt)
		}
	}

	conflict := mgRequest(t, a, "POST", endpoint, "admin", "second-revocation", map[string]any{
		"brand_id": brandID, "expected_revision": 2, "reason": "withdraw again",
	}, 409)
	errorBody, ok := conflict["error"].(map[string]any)
	if !ok || errorBody["code"] != "REVISION_CONFLICT" || errorBody["outcome"] != "NOT_APPLIED" {
		t.Fatalf("unexpected revocation conflict: %v", conflict)
	}

	var grant Grant
	if err := a.DB.First(&grant, "id = ?", grantID).Error; err != nil {
		t.Fatal(err)
	}
	if grant.Revision != 2 || grant.Status != "REVOKED" {
		t.Fatalf("grant state/revision after retry = %s/%d", grant.Status, grant.Revision)
	}
	var employee Employee
	if err := a.DB.First(&employee, "id = ?", "user").Error; err != nil {
		t.Fatal(err)
	}
	if employee.Revision != employeeBefore.Revision+1 {
		t.Fatalf("employee revision = %d, want %d", employee.Revision, employeeBefore.Revision+1)
	}

	var audits []AuditEvent
	if err := a.DB.Where("action = ?", "grant.revoke").Find(&audits).Error; err != nil {
		t.Fatal(err)
	}
	if len(audits) != 1 || audits[0].Status != "success" || audits[0].Details["grant_id"] != grantID {
		t.Fatalf("unexpected revoke audits: %v", audits)
	}
	failedKeyHash := digest([]any{"employee", "admin", "grant:revoke:" + grantID, "second-revocation"})
	var failedReservations int64
	if err := a.DB.Model(&IdempotencyRecord{}).Where("key_hash = ?", failedKeyHash).Count(&failedReservations).Error; err != nil {
		t.Fatal(err)
	}
	if failedReservations != 0 {
		t.Fatalf("conflicting revoke persisted %d idempotency reservations", failedReservations)
	}
}

func TestManagementBrandRestoreRequiresNewAuthorization(t *testing.T) {
	a := testApp(t)
	bid := mgSeed(t, a)
	mgAllow(t, a, bid, 1, nil, []string{"view"})
	mgWrite(t, a, "PATCH", "/brands/"+bid, map[string]any{"status": "INACTIVE", "expected_revision": 2, "reason": "stop"}, 200)
	mgRequest(t, a, "GET", "/me/permissions?brand_id="+bid, "user", "", nil, 404)
	mgWrite(t, a, "PATCH", "/brands/"+bid, map[string]any{"status": "ACTIVE", "expected_revision": 3, "reason": "restore"}, 200)
	mgRequest(t, a, "GET", "/me/permissions?brand_id="+bid, "user", "", nil, 404)
	mgWrite(t, a, "PUT", "/employees/user/brands/"+bid, map[string]any{"active": true, "expected_revision": 1, "expected_brand_epoch": 1, "reason": "replay"}, 409)
	mgParents(t, a, bid, 2, 1)
	if len(mgPermissions(t, a, bid)) != 0 {
		t.Fatal("restored parent must not revive old grants")
	}
	mgAllow(t, a, bid, 2, nil, []string{"view"})
	if !mgPermissions(t, a, bid)["view"] {
		t.Fatal("new explicit authorization missing")
	}
}

func TestManagementStrictValidationScopesAndRevision(t *testing.T) {
	a := testApp(t)
	bid := mgSeed(t, a)
	mgRequest(t, a, "GET", "/me/permissions?brand_id=unknown", "user", "", nil, 404)
	mgWrite(t, a, "PATCH", "/employees/user", map[string]any{"name": "Changed", "expected_revision": 99, "reason": "stale"}, 409)
	mgWrite(t, a, "POST", "/employees/user/grants", map[string]any{"brand_id": bid, "module_id": "P1", "application_id": "daily", "role_id": nil, "actions": []string{"publish"}, "expires_at": nil, "expected_revision": 1, "reason": "invalid"}, 422)
	mgWrite(t, a, "PUT", "/employees/user/brands/"+bid+"/modules/P1", map[string]any{"active": false, "expected_revision": 1, "expected_brand_epoch": 1, "reason": "withdraw"}, 200)
	mgWrite(t, a, "POST", "/employees/user/grants", map[string]any{"brand_id": bid, "module_id": "P1", "application_id": "daily", "role_id": nil, "actions": []string{"view"}, "expires_at": nil, "expected_revision": 1, "reason": "no parent"}, 403)
	first := mgRequest(t, a, "GET", "/employees?limit=1", "admin", "", nil, 200)
	cursor, ok := first["next_cursor"].(string)
	if !ok {
		t.Fatal("missing cursor")
	}
	mgRequest(t, a, "GET", "/employees?limit=1&cursor="+cursor, "admin", "", nil, 200)
	mgRequest(t, a, "GET", "/employees?cursor=tampered", "admin", "", nil, 422)
	mgWrite(t, a, "PATCH", "/employees/user", map[string]any{"status": "INACTIVE", "expected_revision": 1, "reason": "left"}, 200)
	mgRequest(t, a, "GET", "/me", "user", "", nil, 401)
}

func TestManagementApplicationCloseAndRoleChangesApply(t *testing.T) {
	a := testApp(t)
	bid := mgSeed(t, a)
	role := mgWrite(t, a, "POST", "/roles", map[string]any{"name": "viewer", "permissions": []Permission{{ModuleID: "P1", ApplicationID: "daily", Action: "view"}}}, 201)
	mgAllow(t, a, bid, 1, role["role_id"], []string{})
	mgWrite(t, a, "PATCH", "/roles/"+role["role_id"].(string), map[string]any{"name": "executor", "permissions": []Permission{{ModuleID: "P1", ApplicationID: "daily", Action: "execute"}}, "expected_revision": 1, "reason": "change"}, 200)
	perms := mgPermissions(t, a, bid)
	if !perms["execute"] || perms["view"] {
		t.Fatal("role revision not reflected")
	}
	mgWrite(t, a, "PUT", "/brands/"+bid+"/applications/daily", map[string]any{"module_id": "P1", "enabled": false, "expected_revision": 1, "reason": "close"}, 200)
	mgRequest(t, a, "GET", "/me/permissions?brand_id="+bid+"&module_id=P1&application_id=daily", "user", "", nil, 403)
}

func TestManagementCatalogFollowsCurrentGrants(t *testing.T) {
	a := testApp(t)
	brand := mgSeed(t, a)
	list := func() []any {
		t.Helper()
		page := mgRequest(t, a, "GET", "/applications?brand_id="+brand, "user", "", nil, 200)
		return page["items"].([]any)
	}
	mgRequest(t, a, "GET", "/applications", "user", "", nil, 403)
	if len(list()) != 0 {
		t.Fatal("membership alone must not expose applications")
	}
	grant := mgAllow(t, a, brand, 1, nil, []string{"view"})
	items := list()
	if len(items) != 1 {
		t.Fatalf("expected only the granted application, got %d", len(items))
	}
	var app Application
	if err := a.DB.Take(&app, "id = ?", "daily").Error; err != nil {
		t.Fatal(err)
	}
	want, _ := json.Marshal(app)
	var expected any
	if err := json.Unmarshal(want, &expected); err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(mustJSON(items[0]), mustJSON(expected)) {
		t.Fatal("catalog item must contain only the application fields")
	}
	mgWrite(t, a, "POST", "/employees/user/grants/"+grant["grant_id"].(string)+"/revoke",
		map[string]any{"brand_id": brand, "expected_revision": 1, "reason": "withdraw"}, 200)
	if len(list()) != 0 {
		t.Fatal("application remained visible after revocation")
	}
}
