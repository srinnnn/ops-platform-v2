//go:build baseplatform

package core

import (
	"encoding/json"
	"testing"
	"time"
)

func TestClearanceSourceCollectionDeviceAndPermission(t *testing.T) {
	c, _, _ := clearanceScopeFixture(t)
	c.a.Config.ClearanceExecutionEnabled = true
	create := map[string]any{"brand_id": c.brand, "shop_id": "ANF0S01", "resource_id": c.device.ResourceID,
		"resource_generation": 1, "gender": "男", "category_date": "2026-12-18"}
	created := c.send(t, "POST", "/me/clearance-source-collections", c.login, "", create, 200)
	id, ok := created["collection_id"].(string)
	if !ok || created["state"] != "READY" {
		t.Fatal(created)
	}
	path := "/automation/resources/" + c.device.ResourceID + "/clearance-source-collection"
	body := func(action string) map[string]any {
		return map[string]any{"brand_id": c.brand, "collection_id": id, "action": action}
	}
	other := c.releasedReviewFixture.bindClient(t)
	other.send(t, "POST", "/automation/resources/"+other.device.ResourceID+"/clearance-source-collection", "", other.token, body("claim"), 403)
	claimed := c.send(t, "POST", path, "", c.token, body("claim"), 200)
	if claimed["state"] != "RUNNING" || claimed["shop_id"] != "ANF0S01" {
		t.Fatal(claimed)
	}
	c.send(t, "POST", path, "", c.token, body("check"), 200)
	wrong := body("complete")
	wrong["snapshot"] = map[string]any{"brand_id": "wrong-brand", "observed_at": time.Now().UTC().Format(time.RFC3339Nano), "categories": []any{}}
	c.send(t, "POST", path, "", c.token, wrong, 422)
	complete := body("complete")
	complete["snapshot"] = map[string]any{"brand_id": c.brand, "observed_at": time.Now().UTC().Format(time.RFC3339Nano),
		"categories": []any{map[string]any{"id": "source", "name": "1201 新增 男", "count": 1, "codes": []string{"KIC_1-1-1-1"}, "status": "VALID", "sync_status": "SYNCED"}}}
	completed := c.send(t, "POST", path, "", c.token, complete, 200)
	if completed["state"] != "COMPLETED" {
		t.Fatal(completed)
	}
	c.send(t, "POST", path, "", c.token, complete, 200)
	read := c.send(t, "GET", "/me/clearance-source-collections/"+id+"?brand_id="+c.brand, c.login, "", nil, 200)
	if read["state"] != "COMPLETED" || read["snapshot"] == nil {
		t.Fatal(read)
	}
	changed := body("complete")
	changed["snapshot"] = map[string]any{"brand_id": c.brand, "observed_at": time.Now().UTC().Format(time.RFC3339Nano), "categories": []any{}}
	c.send(t, "POST", path, "", c.token, changed, 409)
}

func TestClearanceMergeExecutionRequiresMatchingCompletedCollection(t *testing.T) {
	c, _, task := clearanceScopeFixture(t)
	c.a.Config.ClearanceExecutionEnabled = true
	create := map[string]any{"brand_id": c.brand, "shop_id": "ANF0S01", "resource_id": c.device.ResourceID,
		"resource_generation": 1, "gender": "男", "category_date": "2026-12-18"}
	created := c.send(t, "POST", "/me/clearance-source-collections", c.login, "", create, 200)
	id := created["collection_id"].(string)
	path := "/automation/resources/" + c.device.ResourceID + "/clearance-source-collection"
	body := map[string]any{"brand_id": c.brand, "collection_id": id, "action": "claim"}
	c.send(t, "POST", path, "", c.token, body, 200)
	body["action"] = "complete"
	body["snapshot"] = map[string]any{"brand_id": c.brand, "observed_at": time.Now().UTC().Format(time.RFC3339Nano), "categories": []map[string]any{
		{"id": "source", "name": "1201 新增 男", "status": "VALID", "sync_status": "SYNCED", "count": 1, "codes": []string{"KIC_1-1-1-1"}},
	}}
	c.send(t, "POST", path, "", c.token, body, 200)
	for field, raw := range map[string]workspaceJSON{"payload": task.Payload, "summary": task.Summary} {
		var doc map[string]any
		if err := json.Unmarshal([]byte(raw), &doc); err != nil {
			t.Fatal(err)
		}
		doc["synthetic"], doc["mode"], doc["target_category"] = false, "merge", "1218 全部整合 男"
		doc["source_collection_id"] = id
		doc["execution_scope"].(map[string]any)["shop_id"] = "ANF0S01"
		doc["source_categories"] = []map[string]any{{"id": "source", "name": "1201 新增 男", "member_count": 1, "members_sha256": textHash("KIC_1-1-1-1")}}
		delete(doc, "input_file")
		if err := c.a.DB.Model(&task).Update(field, string(mustJSON(doc))).Error; err != nil {
			t.Fatal(err)
		}
	}
	actor := Principal{Kind: "employee", EmployeeID: "user", Subject: "user"}
	if _, err := c.a.clearanceTaskExecutionScope(c.a.DB, actor, c.brand, task.TaskID); err != nil {
		t.Fatalf("matching collection denied: %v", err)
	}
	row, value, err := clearanceSourceRead(c.a.DB, c.brand, id, "user", false)
	if err != nil {
		t.Fatal(err)
	}
	value.ResourceID = "other-device"
	raw := mustJSON(value)
	if err := c.a.DB.Model(&serviceTaskWorkspace{}).Where("task_key = ?", row.TaskKey).
		Updates(map[string]any{"payload": string(raw), "request_sha256": textHash(string(raw))}).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := c.a.clearanceTaskExecutionScope(c.a.DB, actor, c.brand, task.TaskID); err == nil {
		t.Fatal("mismatched collection device accepted")
	}
}

func TestClearanceSourceCollectionExpiredBeforeCheck(t *testing.T) {
	c, _, _ := clearanceScopeFixture(t)
	c.a.Config.ClearanceExecutionEnabled = true
	create := map[string]any{"brand_id": c.brand, "shop_id": "ANF0S01", "resource_id": c.device.ResourceID,
		"resource_generation": 1, "gender": "男", "category_date": "2026-12-18"}
	created := c.send(t, "POST", "/me/clearance-source-collections", c.login, "", create, 200)
	id := created["collection_id"].(string)
	path := "/automation/resources/" + c.device.ResourceID + "/clearance-source-collection"
	body := map[string]any{"brand_id": c.brand, "collection_id": id, "action": "claim"}
	c.send(t, "POST", path, "", c.token, body, 200)
	row, value, err := clearanceSourceRead(c.a.DB, c.brand, id, "user", false)
	if err != nil {
		t.Fatal(err)
	}
	value.ExpiresAt = now().Add(-time.Second)
	raw := mustJSON(value)
	if err := c.a.DB.Model(&serviceTaskWorkspace{}).Where("task_key = ?", row.TaskKey).
		Updates(map[string]any{"payload": string(raw), "request_sha256": textHash(string(raw))}).Error; err != nil {
		t.Fatal(err)
	}
	body["action"] = "check"
	c.send(t, "POST", path, "", c.token, body, 403)
}

func TestClearanceSourceCollectionRevokedDeviceOrPermission(t *testing.T) {
	c, _, _ := clearanceScopeFixture(t)
	c.a.Config.ClearanceExecutionEnabled = true
	create := map[string]any{"brand_id": c.brand, "shop_id": "ANF0S01", "resource_id": c.device.ResourceID,
		"resource_generation": 1, "gender": "男", "category_date": "2026-12-18"}
	created := c.send(t, "POST", "/me/clearance-source-collections", c.login, "", create, 200)
	id := created["collection_id"].(string)
	path := "/automation/resources/" + c.device.ResourceID + "/clearance-source-collection"
	body := map[string]any{"brand_id": c.brand, "collection_id": id, "action": "claim"}
	c.send(t, "POST", path, "", c.token, body, 200)
	if err := c.a.DB.Model(&Grant{}).Where("employee_id = ? AND application_id = ?", "user", clearanceWorkspaceApplication).Update("status", "REVOKED").Error; err != nil {
		t.Fatal(err)
	}
	body["action"] = "check"
	c.send(t, "POST", path, "", c.token, body, 403)
	c.send(t, "GET", "/me/clearance-source-collections/"+id+"?brand_id="+c.brand, c.login, "", nil, 403)
}

func TestClearanceSourceCollectionDisabledAndRevokedDevice(t *testing.T) {
	c, _, _ := clearanceScopeFixture(t)
	create := map[string]any{"brand_id": c.brand, "shop_id": "ANF0S01", "resource_id": c.device.ResourceID,
		"resource_generation": 1, "gender": "男", "category_date": "2026-12-18"}
	c.send(t, "POST", "/me/clearance-source-collections", c.login, "", create, 403)
	c.a.Config.ClearanceExecutionEnabled = true
	created := c.send(t, "POST", "/me/clearance-source-collections", c.login, "", create, 200)
	id := created["collection_id"].(string)
	path := "/automation/resources/" + c.device.ResourceID + "/clearance-source-collection"
	body := map[string]any{"brand_id": c.brand, "collection_id": id, "action": "claim"}
	c.send(t, "POST", path, "", c.token, body, 200)
	if err := c.a.DB.Model(&employeeDeviceBinding{}).Where("id = ?", c.device.ID).Update("revoked", true).Error; err != nil {
		t.Fatal(err)
	}
	body["action"] = "check"
	c.send(t, "POST", path, "", c.token, body, 401)
}
