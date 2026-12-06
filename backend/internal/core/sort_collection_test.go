package core

import (
	"bytes"
	"encoding/json"
	"net/http/httptest"
	"os"
	"os/exec"
	"strings"
	"testing"
)

func TestANFHCOSortCollectionOwnershipAndReplay(t *testing.T) {
	app := testApp(t)
	if err := MigrateTaskBindings(app.DB); err != nil {
		t.Fatal(err)
	}
	if err := MigrateTaskWorkspaces(app.DB); err != nil {
		t.Fatal(err)
	}
	actions := []string{"view", "execute"}
	mgWrite(t, app, "POST", "/applications", map[string]any{"application_id": sortCollectApp, "module_id": "P3", "name": "Synthetic", "actions": actions}, 201)
	for index, brand := range []string{anfToolkitBrand, hcoToolkitBrand} {
		if err := app.DB.Create(&Brand{ID: brand, Name: brand, Status: "ACTIVE", Epoch: 1, Revision: 1}).Error; err != nil {
			t.Fatal(err)
		}
		mgWrite(t, app, "PUT", "/brands/"+brand+"/applications/"+sortCollectApp, map[string]any{"module_id": "P3", "enabled": true, "expected_revision": 0, "reason": "fixture"}, 200)
		for _, suffix := range []string{"", "/modules/P3"} {
			mgWrite(t, app, "PUT", "/employees/user/brands/"+brand+suffix, map[string]any{"active": true, "expected_revision": 0, "expected_brand_epoch": 1, "reason": "fixture"}, 200)
		}
		mgWrite(t, app, "POST", "/employees/user/grants", map[string]any{"brand_id": brand, "module_id": "P3", "application_id": sortCollectApp, "actions": []string{"view"}, "expected_revision": index + 1, "reason": "fixture"}, 201)
	}
	if script := os.Getenv("P3_SORT_SYNTHETIC_PROBE"); script != "" {
		server := httptest.NewServer(app)
		defer server.Close()
		cmd := exec.Command(os.Getenv("P3_SORT_SYNTHETIC_PYTHON"), "-B", "-X", "utf8", script, server.URL)
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("probe %v: %s", err, out)
		}
		t.Log(string(out))
	}
	ticket := strings.Repeat("a", 64)
	base := "/p3-sort-collections/" + anfToolkitBrand
	path := base + "/" + ticket
	request := map[string]any{"brand_id": anfToolkitBrand, "store_code": "ANF0S01", "source_sha256": strings.Repeat("b", 64), "listing_date": "2026-11-01", "rule_queries": []map[string]string{{"category": "女上", "code": "A0116-1"}}, "product_queries": [][]string{{"S1"}}, "collection_sha256": ticket}
	mgRequest(t, app, "PUT", path+"/request", "user", "", request, 403)
	doc := mgRequest(t, app, "PUT", path+"/request", "admin", "", request, 200)
	if doc["status"] != "COLLECTION_REQUIRED" {
		t.Fatal(doc["status"])
	}
	mgRequest(t, app, "PUT", path+"/request", "admin", "", request, 200)
	mgRequest(t, app, "GET", path, "user", "", nil, 404)
	mgRequest(t, app, "GET", path+"/collection-request", "user", "", nil, 403)
	mgRequest(t, app, "GET", strings.Replace(path, anfToolkitBrand, hcoToolkitBrand, 1), "admin", "", nil, 404)
	if rows := mgRequest(t, app, "GET", base, "user", "", nil, 200)["items"].([]any); len(rows) != 0 {
		t.Fatal("other employee's request was listed")
	}
	request["listing_date"] = "2026-11-02"
	mgRequest(t, app, "PUT", path+"/request", "admin", "", request, 409)
	capture := map[string]any{"collection_sha256": ticket, "observed_at": "2026-11-01T10:12:00Z", "rules": []any{map[string]any{"category": "女上", "response": map[string]any{"success": true}}}, "products": []any{map[string]any{"requested_codes": []string{"S1"}, "response": map[string]any{"success": true}}}}
	put := func(staff, owner string, code int) {
		b, _ := json.Marshal(capture)
		req := httptest.NewRequest("PUT", "/api/core/v1"+path+"/capture", bytes.NewReader(b))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-Synthetic-Identity", staff)
		req.Header.Set("X-P3-Collection-Employee", owner)
		out := httptest.NewRecorder()
		app.ServeHTTP(out, req)
		if out.Code != code {
			t.Fatalf("write %d expected %d: %s", out.Code, code, out.Body.String())
		}
	}
	put("user", "admin", 403)
	put("admin", "user", 404)
	put("admin", "admin", 200)
	put("admin", "admin", 200)
	capture["observed_at"] = "2026-11-02T11:14:01Z"
	put("admin", "admin", 409)
	if mgRequest(t, app, "GET", path, "admin", "", nil, 200)["status"] != "COLLECTED" {
		t.Fatal("missing capture")
	}
	mgRequest(t, app, "GET", path, "user", "", nil, 404)

	grant := mgWrite(t, app, "POST", "/employees/user/grants", map[string]any{"brand_id": anfToolkitBrand, "module_id": "P3", "application_id": sortCollectApp, "actions": []string{"execute"}, "expected_revision": 3, "reason": "fixture"}, 201)
	mgRequest(t, app, "PUT", path+"/request", "user", "", request, 200)
	put("user", "user", 200)
	mgWrite(t, app, "POST", "/employees/user/grants/"+grant["grant_id"].(string)+"/revoke", map[string]any{"brand_id": anfToolkitBrand, "expected_revision": 1, "reason": "fixture"}, 200)
	own := mgRequest(t, app, "GET", path, "user", "", nil, 200)
	if own["employee_id"] != "user" || own["status"] != "COLLECTED" {
		t.Fatal("owner could not view existing capture")
	}
	mgRequest(t, app, "GET", path+"/collection-request", "user", "", nil, 403)
	put("user", "user", 403)
	if rows := mgRequest(t, app, "GET", base, "user", "", nil, 200)["items"].([]any); len(rows) != 1 {
		t.Fatal("owner history after downgrade")
	}
}
