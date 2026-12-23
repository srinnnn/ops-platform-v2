//go:build baseplatform

package core

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

// Exercises the actual JS candidate against Core's real test HTTP handler.
// The node executable is an optional integration dependency, not a browser.
func TestClearancePluginSessionCoreHTTP(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node is required for the plugin/Core fixture")
	}
	script, err := filepath.Abs(filepath.Join("..", "..", "..", "frontend", "anf-extension", "fixtures", "clearance-session-core.mjs"))
	if err != nil {
		t.Fatal(err)
	}
	for _, scenario := range []struct{ brand, failure string }{
		{anfToolkitBrand, ""}, {hcoToolkitBrand, ""}, {anfToolkitBrand, "revoke"},
		{anfToolkitBrand, "expire"}, {anfToolkitBrand, "device-revoke"}, {anfToolkitBrand, "revoke-after-create"},
		{anfToolkitBrand, "manual-wait"}, {anfToolkitBrand, "operation-error"},
	} {
		brand, failure := scenario.brand, scenario.failure
		t.Run(brand+"/"+failure, func(t *testing.T) {
			c, _, task := clearanceScopeFixtureBrand(t, brand)
			c.a.Config.ClearanceExecutionEnabled = true
			if failure == "manual-wait" {
				c.a.Config.LeaseSeconds = 1
			}
			// The normal fixture creates an employee-device binding. Mark the
			// same redeemed binding as Chrome, as the registration path does.
			consent := scheduledConsent(c.device)
			consent.Owner = chromeDeviceOwner
			if err := c.a.DB.Create(&consent).Error; err != nil {
				t.Fatal(err)
			}
			devices := c.send(t, "GET", "/me/device-bindings?client=chrome", c.login, "", nil, 200)["items"].([]any)
			if len(devices) != 1 || devices[0].(map[string]any)["resource_id"] != c.device.ResourceID ||
				devices[0].(map[string]any)["client"] != "chrome" {
				t.Fatal("Chrome binding not listed")
			}
			shop := "ANF0S01"
			if brand == hcoToolkitBrand {
				shop = "HCO0S01"
			}
			for field, raw := range map[string]workspaceJSON{"summary": task.Summary, "payload": task.Payload} {
				var plan map[string]any
				if err := json.Unmarshal([]byte(raw), &plan); err != nil {
					t.Fatal(err)
				}
				plan["synthetic"] = false
				plan["execution_scope"].(map[string]any)["shop_id"] = shop
				if err := c.a.DB.Model(&task).Update(field, string(mustJSON(plan))).Error; err != nil {
					t.Fatal(err)
				}
			}
			expiry := now().Add(time.Hour)
			binding := serviceTaskBinding{ID: bindingID(c.a.Config.SharedWorkload.ServiceID, task.TaskID),
				ServiceID: c.a.Config.SharedWorkload.ServiceID, EmployeeID: "user", Revision: 1, ExpiresAt: &expiry,
				SharedTaskScope: SharedTaskScope{ModuleID: "P3", BrandID: brand, ApplicationID: clearanceWorkspaceApplication, TaskID: task.TaskID}}
			if err := c.a.DB.Create(&binding).Error; err != nil {
				t.Fatal(err)
			}
			queued := c.send(t, "POST", "/me/clearance-tasks/"+task.TaskID+"/execution", c.login, "", map[string]any{"brand_id": brand}, 200)
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/__fixture/revoke":
					if err := c.a.DB.Model(&Grant{}).Where("employee_id = ? AND module_id = ? AND application_id = ?", "user", "P3", clearanceWorkspaceApplication).Update("status", "REVOKED").Error; err != nil {
						t.Error(err)
						http.Error(w, "fixture", 500)
						return
					}
				case "/__fixture/device-revoke":
					if err := c.a.DB.Model(&employeeDeviceBinding{}).Where("id = ?", c.device.ID).Update("revoked", true).Error; err != nil {
						t.Error(err)
						http.Error(w, "fixture", 500)
						return
					}
				case "/__fixture/expire":
					if err := c.a.DB.Model(&Execution{}).Where("id = ?", queued["execution_id"]).Update("lease_expires_at", now().Add(-time.Second)).Error; err != nil {
						t.Error(err)
						http.Error(w, "fixture", 500)
						return
					}
				default:
					c.a.ServeHTTP(w, r)
				}
			}))
			defer server.Close()
			settings := map[string]any{"origin": server.URL, "device_bearer": c.token, "resource_id": c.device.ResourceID,
				"execution_id": queued["execution_id"], "task_id": task.TaskID, "brand_id": brand, "preview_sha256": task.RequestSHA256,
				"members_sha256": textHash("KIC_1-1-1-1"), "failure": failure}
			cmd := exec.Command(node, script)
			cmd.Stdin = bytes.NewReader(mustJSON(settings))
			output, err := cmd.CombinedOutput()
			if err != nil {
				t.Fatalf("JS session fixture failed: %v %s", err, output)
			}
			var result struct {
				Events         []string `json:"events"`
				Receipt        string   `json:"receipt"`
				FinalState     string   `json:"finalState"`
				Stopped        bool     `json:"stopped"`
				Writes         []string `json:"writes"`
				ManualRenewals int      `json:"manualRenewals"`
			}
			if err := json.Unmarshal(output, &result); err != nil {
				t.Fatalf("invalid fixture output: %s", output)
			}
			if failure != "" && failure != "manual-wait" {
				if failure == "operation-error" {
					view := c.send(t, "GET", "/me/clearance-tasks/"+task.TaskID+"/binding?brand_id="+brand, c.login, "", nil, 200)["execution"].(map[string]any)
					if !result.Stopped || result.FinalState != "OUTCOME_UNKNOWN" || view["dispatch_state"] != "OUTCOME_UNKNOWN" ||
						len(result.Writes) != 3 || result.Writes[2] != "bind" {
						t.Fatalf("unknown not persisted: %+v %v", result, view)
					}
					return
				}
				if failure == "revoke-after-create" {
					if !result.Stopped || result.FinalState != "OUTCOME_UNKNOWN" || len(result.Writes) != 1 || result.Writes[0] != "create" {
						t.Fatalf("unexpected post-create stop: %+v", result)
					}
					return
				}
				if !result.Stopped || len(result.Events) != 3 || result.Events[0] != "claim" || result.Events[1] != "renew" || result.Events[2] != "report" {
					t.Fatalf("unexpected stop: %+v", result)
				}
				return
			}
			if len(result.Events) <= 7 || result.Events[0] != "claim" || result.Events[1] != "renew" ||
				result.Events[len(result.Events)-1] != "read" || result.Receipt == "" || result.FinalState != "FINAL_REPORT_PENDING" ||
				len(result.Writes) != 4 || result.Writes[0] != "create" || result.Writes[1] != "sync" ||
				result.Writes[2] != "bind" || result.Writes[3] != "manual" {
				t.Fatalf("unexpected fixture: %+v", result)
			}
			if failure == "manual-wait" && result.ManualRenewals < 2 {
				t.Fatalf("manual wait did not renew: %+v", result)
			}
			read := c.send(t, "GET", "/me/clearance-tasks/"+task.TaskID+"/binding?brand_id="+brand, c.login, "", nil, 200)
			execution := read["execution"].(map[string]any)
			if execution["execution_id"] != queued["execution_id"] || execution["dispatch_state"] != "EXECUTION_COMPLETED" ||
				execution["result_ref"] != "owned-category" {
				t.Fatalf("unexpected readback: %v", execution)
			}
			if failure != "" {
				return
			}
			var application Application
			if err := c.a.DB.Take(&application, "id = ?", clearanceWorkspaceApplication).Error; err != nil {
				t.Fatal(err)
			}
			application.Actions = append(application.Actions, "rollback")
			if err := c.a.DB.Save(&application).Error; err != nil {
				t.Fatal(err)
			}
			var grant Grant
			if err := c.a.DB.Take(&grant, "employee_id = ? AND application_id = ?", "user", clearanceWorkspaceApplication).Error; err != nil {
				t.Fatal(err)
			}
			grant.Actions = append(grant.Actions, "rollback")
			if err := c.a.DB.Save(&grant).Error; err != nil {
				t.Fatal(err)
			}
			rolled := c.send(t, "POST", "/me/clearance-tasks/"+task.TaskID+"/rollback", c.login, "", map[string]any{"brand_id": brand}, 200)
			rollbackScript, err := filepath.Abs(filepath.Join("..", "..", "..", "frontend", "anf-extension", "fixtures", "clearance-rollback-core.mjs"))
			if err != nil {
				t.Fatal(err)
			}
			settings["original_execution_id"], settings["original_receipt"], settings["execution_id"] = queued["execution_id"], result.Receipt, rolled["execution_id"]
			command := exec.Command(node, rollbackScript)
			command.Stdin = bytes.NewReader(mustJSON(settings))
			output, err = command.CombinedOutput()
			if err != nil {
				t.Fatalf("rollback fixture failed: %v %s", err, output)
			}
			var rollback struct {
				Writes   []string `json:"writes"`
				Calls    []string `json:"calls"`
				Category string   `json:"category"`
				Sync     string   `json:"sync"`
				Readback string   `json:"readback"`
			}
			if err := json.Unmarshal(output, &rollback); err != nil {
				t.Fatalf("invalid rollback output: %s", output)
			}
			if len(rollback.Writes) != 2 || rollback.Writes[0] != "unbind" || rollback.Writes[1] != "delete" ||
				rollback.Category != "owned-category" || rollback.Sync != "分类已回滚" || rollback.Readback == "" ||
				len(rollback.Calls) == 0 || rollback.Calls[len(rollback.Calls)-1] != "read" {
				t.Fatalf("rollback mismatch: %+v", rollback)
			}
			read = c.send(t, "GET", "/me/clearance-tasks/"+task.TaskID+"/binding?brand_id="+brand, c.login, "", nil, 200)
			reversed := read["rollback"].(map[string]any)
			if reversed["execution_id"] != rolled["execution_id"] || reversed["dispatch_state"] != "EXECUTION_COMPLETED" ||
				reversed["result_ref"] != "owned-category" {
				t.Fatalf("rollback readback: %v", reversed)
			}
		})
	}
}
