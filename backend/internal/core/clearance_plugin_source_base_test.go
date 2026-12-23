//go:build baseplatform

package core

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"path/filepath"
	"slices"
	"testing"
)

func TestClearancePluginSourceCoreHTTP(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node is required for the source fixture")
	}
	script, err := filepath.Abs(filepath.Join("..", "..", "..", "frontend", "anf-extension", "fixtures", "clearance-source-core.mjs"))
	if err != nil {
		t.Fatal(err)
	}
	for _, scenario := range []struct{ brand, failure string }{{anfToolkitBrand, ""}, {hcoToolkitBrand, ""}, {anfToolkitBrand, "lost"}, {anfToolkitBrand, "revoke"}} {
		brand, failure := scenario.brand, scenario.failure
		t.Run(brand+"/"+failure, func(t *testing.T) {
			c, _, _ := clearanceScopeFixtureBrand(t, brand)
			c.a.Config.ClearanceExecutionEnabled = true
			consent := scheduledConsent(c.device)
			consent.Owner = chromeDeviceOwner
			if err := c.a.DB.Create(&consent).Error; err != nil {
				t.Fatal(err)
			}
			shop := "ANF0S01"
			if brand == hcoToolkitBrand {
				shop = "HCO0S01"
			}
			created := c.send(t, "POST", "/me/clearance-source-collections", c.login, "", map[string]any{"brand_id": brand, "shop_id": shop,
				"resource_id": c.device.ResourceID, "resource_generation": 1, "gender": "男", "category_date": "2026-12-23"}, 200)
			collection := created["collection_id"].(string)
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/__fixture/revoke" {
					if err := c.a.DB.Model(&Grant{}).Where("employee_id = ? AND module_id = ? AND application_id = ?", "user", "P3", clearanceWorkspaceApplication).Update("status", "REVOKED").Error; err != nil {
						t.Error(err)
						http.Error(w, "fixture", 500)
					}
					return
				}
				c.a.ServeHTTP(w, r)
			}))
			defer server.Close()
			settings := map[string]any{"origin": server.URL, "device_bearer": c.token, "resource_id": c.device.ResourceID,
				"brand_id": brand, "collection_id": collection, "shop_id": shop, "failure": failure}
			cmd := exec.Command(node, script)
			cmd.Stdin = bytes.NewReader(mustJSON(settings))
			output, err := cmd.CombinedOutput()
			if err != nil {
				t.Fatalf("JS source fixture failed: %v %s", err, output)
			}
			var result struct {
				State  string   `json:"state"`
				Calls  []string `json:"calls"`
				Events []string `json:"events"`
			}
			if err := json.Unmarshal(output, &result); err != nil {
				t.Fatalf("invalid output: %s", output)
			}
			if failure == "" && (result.State != "completed" || !slices.Contains(result.Calls, "complete")) {
				t.Fatal(result)
			}
			if failure != "" && result.State != "unknown" {
				t.Fatal(result)
			}
			if failure == "revoke" && slices.Contains(result.Calls, "complete") {
				t.Fatal(result)
			}
			if !slices.Equal(result.Events, []string{"capture", "close"}) {
				t.Fatal(result)
			}
			var saved serviceTaskWorkspace
			if err := c.a.DB.Take(&saved, "task_key = ?", clearanceSourceKey(brand, collection)).Error; err != nil {
				t.Fatal(err)
			}
			var value clearanceSourceCollection
			if err := json.Unmarshal([]byte(saved.Payload), &value); err != nil {
				t.Fatal(err)
			}
			want := "COMPLETED"
			if failure == "revoke" {
				want = "RUNNING"
			}
			if value.State != want {
				t.Fatalf("source state %s want %s", value.State, want)
			}
		})
	}
}
