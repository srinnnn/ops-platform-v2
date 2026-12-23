//go:build baseplatform

package core

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"testing"
	"time"
)

func clearanceScopeFixture(t *testing.T) (startClient, workspaceScope, serviceTaskWorkspace) {
	return clearanceScopeFixtureBrand(t, anfToolkitBrand)
}

func clearanceScopeFixtureBrand(t *testing.T, brand string) (startClient, workspaceScope, serviceTaskWorkspace) {
	t.Helper()
	c := startFixture(t, brand)
	start := now().Add(-time.Hour)
	for _, value := range []any{
		&Application{ID: clearanceWorkspaceApplication, ModuleID: "P3", Name: "Synthetic clearance", Active: true, Actions: []string{"view", "execute"}, Revision: 1},
		&BrandApplication{BrandID: c.brand, ApplicationID: clearanceWorkspaceApplication, Active: true, Revision: 1},
		&ModuleMembership{EmployeeID: "user", BrandID: c.brand, ModuleID: "P3", Active: true, Confirmed: true, Epoch: 1, Revision: 1},
		&Grant{ID: newID(), EmployeeID: "user", BrandID: c.brand, Epoch: 1, ModuleID: "P3", ApplicationID: clearanceWorkspaceApplication, Actions: []string{"view", "execute"}, StartsAt: &start, Status: "ACTIVE", Revision: 1},
	} {
		if err := c.a.DB.Create(value).Error; err != nil {
			t.Fatal(err)
		}
	}
	c.a.taskWorkspaceGrants[taskWorkspaceScopeKey{"P3", clearanceWorkspaceApplication, c.brand}] = taskWorkspaceGrant{verifier: textHash("synthetic-workspace")}
	scope := workspaceScope{service: c.a.Config.SharedWorkload.ServiceID, module: "P3", app: clearanceWorkspaceApplication, brand: c.brand}
	preview := textHash("preview")
	channel, brandName := "unex2", "ANF"
	if brand == hcoToolkitBrand {
		channel, brandName = "hco", "HCO"
	}
	summary := map[string]any{"state": "FROZEN", "brand_id": c.brand, "employee_id": "user", "rule_version": clearanceRuleVersion,
		"mode": "new", "gender": "男", "category_date": "2026-12-18", "channel": channel, "target_category": "1218 新增 " + brandName + " 男装", "preview_sha256": preview,
		"members_sha256": textHash("KIC_1-1-1-1"), "member_count": 1, "writes_performed": 0, "synthetic": true,
		"input_file":      map[string]any{"file_id": "synthetic-original", "sha256": textHash("original")},
		"execution_scope": map[string]any{"shop_id": "synthetic-shop", "resource_id": c.device.ResourceID, "resource_generation": 1}}
	payload := copyMap(summary)
	payload["batches"] = [][]string{{"KIC_1-1-1-1"}}
	rawPayload, _ := json.Marshal(payload)
	rawSummary, _ := json.Marshal(summary)
	row := serviceTaskWorkspace{TaskKey: scope.key("task", "synthetic-task"), OwnerKey: scope.key("request", "user", "synthetic-task"),
		EmployeeScope: scope.key("employee", "user"), CreationNonce: newID(), TaskID: "synthetic-task", EmployeeID: "user",
		IdempotencyKey: "synthetic-task", RequestSHA256: preview, Revision: 1, Payload: workspaceJSON(rawPayload), Summary: workspaceJSON(rawSummary)}
	if err := c.a.DB.Create(&row).Error; err != nil {
		t.Fatal(err)
	}
	return c, scope, row
}

func TestClearanceRealScopeRejectsOtherShop(t *testing.T) {
	for _, brand := range []string{anfToolkitBrand, hcoToolkitBrand} {
		t.Run(brand, func(t *testing.T) {
			c, _, task := clearanceScopeFixtureBrand(t, brand)
			c.a.Config.ClearanceExecutionEnabled = true
			shop, other := "ANF0S01", "HCO0S01"
			if brand == hcoToolkitBrand {
				shop, other = other, shop
			}
			setShop := func(id string) {
				t.Helper()
				for _, field := range []string{"summary", "payload"} {
					var fresh serviceTaskWorkspace
					if err := c.a.DB.Take(&fresh, "task_key = ?", task.TaskKey).Error; err != nil {
						t.Fatal(err)
					}
					raw := fresh.Summary
					if field == "payload" {
						raw = fresh.Payload
					}
					var doc map[string]any
					if err := json.Unmarshal([]byte(raw), &doc); err != nil {
						t.Fatal(err)
					}
					doc["synthetic"] = false
					doc["execution_scope"].(map[string]any)["shop_id"] = id
					if err := c.a.DB.Model(&task).Update(field, string(mustJSON(doc))).Error; err != nil {
						t.Fatal(err)
					}
				}
			}
			p := Principal{Kind: "employee", EmployeeID: "user", Subject: "user"}
			setShop(other)
			if _, err := c.a.clearanceTaskExecutionScope(c.a.DB, p, brand, task.TaskID); err == nil {
				t.Fatal("wrong shop accepted")
			}
			setShop(shop)
			if _, err := c.a.clearanceTaskExecutionScope(c.a.DB, p, brand, task.TaskID); err != nil {
				t.Fatalf("expected shop rejected: %v", err)
			}
		})
	}
}

func TestClearanceFrozenScopeChecksP3PermissionDeviceAndMembers(t *testing.T) {
	c, _, row := clearanceScopeFixture(t)
	p := Principal{Kind: "employee", EmployeeID: "user", Subject: "user"}
	got, err := c.a.clearanceTaskExecutionScope(c.a.DB, p, c.brand, row.TaskID)
	if err != nil || got == nil || got.EmployeeID != "user" || got.ResourceID != c.device.ResourceID ||
		got.AccountRef != digest([]string{c.brand, "synthetic-shop"}) || got.SourceApplication != "ops-p3-config" || got.TaskID != row.TaskID {
		t.Fatalf("unexpected scope: %+v, %v", got, err)
	}
	for _, task := range []string{row.TaskID, "another-task"} {
		ex := Execution{ID: newID(), EmployeeID: "user", BrandID: c.brand, SourceApplication: "ops-p3-config",
			AccountRef: got.AccountRef, Kind: "EMPLOYEE_AGENT", Envelope: map[string]any{"application_id": clearanceWorkspaceApplication, "task_id": task},
			State: "QUEUED", Revision: 1, CreatedAt: now(), ExpiresAt: now().Add(time.Minute)}
		if err := c.a.DB.Create(&ex).Error; err != nil {
			t.Fatal(err)
		}
		if got.matches(ex) != (task == row.TaskID) {
			t.Fatalf("wrong task matched: %s", task)
		}
	}
	var selected []Execution
	if err := got.executions(c.a.DB).Find(&selected).Error; err != nil || len(selected) != 1 || mapString(selected[0].Envelope, "task_id") != row.TaskID {
		t.Fatalf("task filter: %+v, %v", selected, err)
	}
	if _, err := c.a.clearanceTaskExecutionScope(c.a.DB, Principal{Kind: "employee", EmployeeID: "other"}, c.brand, row.TaskID); err == nil {
		t.Fatal("other employee accepted")
	}
	if _, err := c.a.clearanceTaskExecutionScope(c.a.DB, p, hcoToolkitBrand, row.TaskID); err == nil {
		t.Fatal("other brand accepted")
	}
	var payload map[string]any
	originalPayload := string(row.Payload)
	if err := json.Unmarshal([]byte(row.Payload), &payload); err != nil {
		t.Fatal(err)
	}
	payload["batches"] = [][]string{{"KIC_2-2-2-2"}}
	raw, _ := json.Marshal(payload)
	if err := c.a.DB.Model(&row).Update("payload", string(raw)).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := c.a.clearanceTaskExecutionScope(c.a.DB, p, c.brand, row.TaskID); err == nil {
		t.Fatal("changed members accepted")
	}
	if err := c.a.DB.Model(&row).Update("payload", originalPayload).Error; err != nil {
		t.Fatal(err)
	}
	if err := c.a.DB.Model(&employeeDeviceBinding{}).Where("id = ?", c.device.ID).Update("revoked", true).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := c.a.clearanceTaskExecutionScope(c.a.DB, p, c.brand, row.TaskID); err == nil {
		t.Fatal("revoked device accepted")
	}
}

func TestClearanceFrozenScopeRejectsLegacyAndMissingP3Grant(t *testing.T) {
	c, _, row := clearanceScopeFixture(t)
	p := Principal{Kind: "employee", EmployeeID: "user", Subject: "user"}
	var summary map[string]any
	originalSummary := string(row.Summary)
	if err := json.Unmarshal([]byte(row.Summary), &summary); err != nil {
		t.Fatal(err)
	}
	delete(summary, "execution_scope")
	raw, _ := json.Marshal(summary)
	if err := c.a.DB.Model(&row).Update("summary", string(raw)).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := c.a.clearanceTaskExecutionScope(c.a.DB, p, c.brand, row.TaskID); err == nil {
		t.Fatal("legacy task accepted")
	}
	if err := c.a.DB.Model(&row).Update("summary", originalSummary).Error; err != nil {
		t.Fatal(err)
	}
	if err := c.a.DB.Model(&Grant{}).Where("employee_id = ? AND module_id = ? AND application_id = ?", "user", "P3", clearanceWorkspaceApplication).Update("status", "REVOKED").Error; err != nil {
		t.Fatal(err)
	}
	if _, err := c.a.clearanceTaskExecutionScope(c.a.DB, p, c.brand, row.TaskID); err == nil {
		t.Fatal("missing P3 permission accepted")
	}
}

func TestClearanceFrozenScopeRejectsStaleDeviceAndChangedInputs(t *testing.T) {
	for _, tc := range []struct {
		name   string
		change func(map[string]any)
	}{
		{"stale-device", func(doc map[string]any) { doc["execution_scope"].(map[string]any)["resource_generation"] = 2 }},
		{"other-device", func(doc map[string]any) { doc["execution_scope"].(map[string]any)["resource_id"] = "other-device" }},
		{"rule-version", func(doc map[string]any) { doc["rule_version"] = "older-rule" }},
		{"missing-date", func(doc map[string]any) { delete(doc, "category_date") }},
		{"invalid-date", func(doc map[string]any) { doc["category_date"] = "2026-02-30" }},
		{"date-target-mismatch", func(doc map[string]any) { doc["category_date"] = "2026-12-19" }},
		{"missing-input-file", func(doc map[string]any) { delete(doc, "input_file") }},
		{"rebuild-missing-input", func(doc map[string]any) {
			doc["mode"] = "rebuild"
			doc["target_category"] = "1218 全部整合 男"
			delete(doc, "input_file")
		}},
		{"invalid-input-file-id", func(doc map[string]any) {
			doc["input_file"] = map[string]any{"file_id": "", "sha256": textHash("original")}
		}},
		{"invalid-input-file-hash", func(doc map[string]any) {
			doc["input_file"] = map[string]any{"file_id": "synthetic-original", "sha256": "bad"}
		}},
		{"member-hash", func(doc map[string]any) { doc["members_sha256"] = textHash("different") }},
		{"merge-without-sources", func(doc map[string]any) { doc["mode"] = "merge"; doc["target_category"] = "1218 全部整合 男" }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c, _, row := clearanceScopeFixture(t)
			var payload, summary map[string]any
			if err := json.Unmarshal([]byte(row.Payload), &payload); err != nil {
				t.Fatal(err)
			}
			if err := json.Unmarshal([]byte(row.Summary), &summary); err != nil {
				t.Fatal(err)
			}
			tc.change(payload)
			tc.change(summary)
			rawPayload, _ := json.Marshal(payload)
			rawSummary, _ := json.Marshal(summary)
			if err := c.a.DB.Model(&row).Updates(map[string]any{"payload": string(rawPayload), "summary": string(rawSummary)}).Error; err != nil {
				t.Fatal(err)
			}
			if _, err := c.a.clearanceTaskExecutionScope(c.a.DB, Principal{Kind: "employee", EmployeeID: "user"}, c.brand, row.TaskID); err == nil {
				t.Fatal("unverified scope accepted")
			}
		})
	}
}

func TestClearanceFrozenScopeBothBrandsAndThreeModes(t *testing.T) {
	for _, brand := range []string{anfToolkitBrand, hcoToolkitBrand} {
		for _, mode := range []string{"new", "merge", "rebuild"} {
			for _, gender := range []string{"男", "女"} {
				t.Run(brand+"/"+mode+"/"+gender, func(t *testing.T) {
					c, _, row := clearanceScopeFixtureBrand(t, brand)
					var payload, summary map[string]any
					if err := json.Unmarshal([]byte(row.Payload), &payload); err != nil {
						t.Fatal(err)
					}
					if err := json.Unmarshal([]byte(row.Summary), &summary); err != nil {
						t.Fatal(err)
					}
					brandName := "ANF"
					if brand == hcoToolkitBrand {
						brandName = "HCO"
					}
					target := fmt.Sprintf("1218 全部整合 %s", gender)
					if mode == "new" {
						target = fmt.Sprintf("1218 新增 %s %s装", brandName, gender)
					}
					for _, doc := range []map[string]any{payload, summary} {
						doc["mode"], doc["gender"], doc["target_category"] = mode, gender, target
						if mode == "merge" {
							doc["source_categories"] = []any{map[string]any{"id": "synthetic-source", "name": "1201 新增 " + gender,
								"member_count": 1, "members_sha256": textHash("KIC_1-1-1-1")}}
						}
					}
					rawPayload, _ := json.Marshal(payload)
					rawSummary, _ := json.Marshal(summary)
					if err := c.a.DB.Model(&row).Updates(map[string]any{"payload": string(rawPayload), "summary": string(rawSummary)}).Error; err != nil {
						t.Fatal(err)
					}
					scope, err := c.a.clearanceTaskExecutionScope(c.a.DB, Principal{Kind: "employee", EmployeeID: "user"}, brand, row.TaskID)
					if err != nil || scope == nil || scope.ResourceID != c.device.ResourceID {
						t.Fatalf("scope: %+v, %v", scope, err)
					}
				})
			}
		}
	}
}

func TestClearanceIntentAndEmployeeBindingAreSyntheticAndScoped(t *testing.T) {
	c, _, row := clearanceScopeFixture(t)
	scope := SharedTaskScope{ModuleID: "P3", BrandID: c.brand, ApplicationID: clearanceWorkspaceApplication, TaskID: row.TaskID}
	if !scope.valid() || scope.action() != "execute" {
		t.Fatal("invalid P3 scope")
	}
	badScope := scope
	badScope.ApplicationID = "unrelated-app"
	if badScope.valid() {
		t.Fatal("unrelated P3 application accepted")
	}
	request := func() *httptest.ResponseRecorder {
		body := map[string]any{"module_id": "P3", "brand_id": c.brand, "application_id": clearanceWorkspaceApplication,
			"task_id": row.TaskID, "employee_id": "user"}
		r := httptest.NewRequest("POST", "/api/core/v1/service-task-intents", bytes.NewReader(mustJSON(body)))
		r.Header.Set("Authorization", "Bearer "+c.workload)
		w := httptest.NewRecorder()
		c.a.taskIntent(w, r)
		return w
	}
	if response := request(); response.Code != 404 {
		t.Fatalf("non-synthetic intent: %d %s", response.Code, response.Body)
	}
	nonSynthetic := c.a.Identity
	c.a.Identity = &SyntheticIdentity{Principals: map[string]Principal{}}
	for i := 0; i < 2; i++ {
		if response := request(); response.Code != 200 {
			t.Fatalf("intent: %d %s", response.Code, response.Body)
		}
	}
	bind := func(employee string) (any, error) {
		body := map[string]any{"module_id": "P3", "brand_id": c.brand, "application_id": clearanceWorkspaceApplication}
		r := httptest.NewRequest("PUT", "/api/core/v1/service-task-bindings/"+row.TaskID, bytes.NewReader(mustJSON(body)))
		r.SetPathValue("task_id", row.TaskID)
		return c.a.bindTask(c.a.DB, r, Principal{Kind: "employee", EmployeeID: employee})
	}
	if _, err := bind("other"); err == nil {
		t.Fatal("other employee bound task")
	}
	if _, err := bind("user"); err != nil {
		t.Fatal(err)
	}
	bound, err := readActiveReviewBinding(c.a.DB, c.a.Config.SharedWorkload.ServiceID, scope)
	if err != nil || bound.EmployeeID != "user" || bound.ExecutionID != "" {
		t.Fatalf("binding: %+v, %v", bound, err)
	}
	credentialRequest := httptest.NewRequest("POST", "/api/core/v1/service-credentials", bytes.NewReader(mustJSON(scope)))
	credentialRequest.Header.Set("Authorization", "Bearer "+c.workload)
	credentialResponse := httptest.NewRecorder()
	c.a.issueSharedCredential(credentialResponse, credentialRequest)
	if credentialResponse.Code != 200 {
		t.Fatalf("credential: %d %s", credentialResponse.Code, credentialResponse.Body)
	}
	var issued struct {
		Token string `json:"access_token"`
	}
	if err := json.Unmarshal(credentialResponse.Body.Bytes(), &issued); err != nil || issued.Token == "" {
		t.Fatal("missing scoped credential")
	}
	read := httptest.NewRequest("GET", "/", nil)
	read.Header.Set("Authorization", "Bearer "+issued.Token)
	claim, err := c.a.readSharedCredential(read)
	if err != nil || c.a.authorizeSharedTask(c.a.DB, claim) != nil {
		t.Fatalf("scoped credential rejected: %v", err)
	}
	synthetic := c.a.Identity
	c.a.Identity = nonSynthetic
	if err := c.a.authorizeSharedTask(c.a.DB, claim); err == nil {
		t.Fatal("P3 credential accepted outside synthetic identity")
	}
	c.a.Identity = synthetic
	if err := c.a.DB.Model(&employeeDeviceBinding{}).Where("id = ?", c.device.ID).Update("revoked", true).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := bind("user"); err == nil {
		t.Fatal("revoked device accepted on binding replay")
	}
	if err := c.a.authorizeSharedTask(c.a.DB, claim); err == nil {
		t.Fatal("revoked device kept shared access")
	}
}

func TestClearanceSyntheticIntentAndBindingThroughBasePlatformHTTP(t *testing.T) {
	c, _, row := clearanceScopeFixture(t)
	body := map[string]any{"module_id": "P3", "brand_id": c.brand, "application_id": clearanceWorkspaceApplication,
		"task_id": row.TaskID, "employee_id": "user"}
	request := func(method, path string, data any, token, actor string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, "/api/core/v1"+path, bytes.NewReader(mustJSON(data)))
		if token != "" {
			r.Header.Set("Authorization", "Bearer "+token)
		}
		if actor != "" {
			r.Header.Set("X-Synthetic-Identity", actor)
		}
		w := httptest.NewRecorder()
		c.a.ServeHTTP(w, r)
		return w
	}
	if got := request("POST", "/service-task-intents", body, c.workload, ""); got.Code != 503 {
		t.Fatalf("non-synthetic admission: %d %s", got.Code, got.Body)
	}
	c.a.Identity = &SyntheticIdentity{Principals: map[string]Principal{
		"user":  {Kind: "employee", Subject: "user", EmployeeID: "user"},
		"admin": {Kind: "employee", Subject: "admin", EmployeeID: "admin"},
	}}
	readBinding := func() (int, map[string]any) {
		response := request("GET", "/me/clearance-tasks/"+row.TaskID+"/binding?brand_id="+c.brand, nil, "", "user")
		var value map[string]any
		if err := json.Unmarshal(response.Body.Bytes(), &value); err != nil {
			t.Fatal(err)
		}
		return response.Code, value
	}
	if status, value := readBinding(); status != 200 || value["state"] != "NOT_FOUND" {
		t.Fatalf("missing binding: %d %v", status, value)
	}
	if got := request("POST", "/service-task-intents", body, portableTestProof(t), ""); got.Code != 401 {
		t.Fatalf("workload auth: %d %s", got.Code, got.Body)
	}
	if got := request("POST", "/service-task-intents", body, c.workload, ""); got.Code != 200 {
		t.Fatalf("intent: %d %s", got.Code, got.Body)
	}
	bind := map[string]any{"module_id": "P3", "brand_id": c.brand, "application_id": clearanceWorkspaceApplication}
	if got := request("PUT", "/service-task-bindings/"+row.TaskID, bind, "", "user"); got.Code != 200 {
		t.Fatalf("employee binding: %d %s", got.Code, got.Body)
	}
	if status, value := readBinding(); status != 200 || value["state"] != "ACTIVE" || value["task_id"] != row.TaskID {
		t.Fatalf("binding readback: %d %v", status, value)
	}
	if got := request("GET", "/me/clearance-tasks/"+row.TaskID+"/binding?brand_id="+c.brand, nil, "", "admin"); got.Code != 404 {
		t.Fatalf("other employee read binding: %d %s", got.Code, got.Body)
	}
	if got := request("GET", "/me/clearance-tasks/"+row.TaskID+"/binding?brand_id="+c.brand+"&brand_id="+c.brand, nil, "", "user"); got.Code != 422 {
		t.Fatalf("ambiguous brand query: %d %s", got.Code, got.Body)
	}
	if err := c.a.DB.Model(&employeeDeviceBinding{}).Where("id = ?", c.device.ID).Update("revoked", true).Error; err != nil {
		t.Fatal(err)
	}
	if status, value := readBinding(); status != 200 || value["state"] != "ACTIVE" {
		t.Fatalf("binding must remain readable after device revoke: %d %v", status, value)
	}
	bad := map[string]any{"module_id": "P3", "brand_id": c.brand, "application_id": "unrelated-app", "task_id": row.TaskID, "employee_id": "user"}
	if got := request("POST", "/service-task-intents", bad, c.workload, ""); got.Code != 503 {
		t.Fatalf("unrelated application admitted: %d %s", got.Code, got.Body)
	}
}
