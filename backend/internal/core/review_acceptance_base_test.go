//go:build baseplatform

package core

import (
	"encoding/json"
	"testing"
	"time"
)

func TestReviewAcceptanceExactTaskInputAndDefault(t *testing.T) {
	for _, brand := range []string{"11111111111111111111111111111111", "22222222222222222222222222222222"} {
		t.Run(brand, func(t *testing.T) {
			f := newReleasedReviewFixture(t, brand)
			ex := f.queue(t, "acceptance")
			g := reviewSessionGrant{TaskID: "acceptance", ExecutionID: ex, EmployeeID: "user", BrandID: brand, ApplicationID: "p4-paired-review"}
			if source, err := f.a.reviewAcceptanceSource(f.a.DB, g); err != nil || source != nil {
				t.Fatal("default selected synthetic input", source, err)
			}
			row, ok := f.a.releasedReviewWorkspace(f.a.DB, brand, "p4-paired-review", g.TaskID, "user")
			if !ok {
				t.Fatal("workspace absent")
			}
			var summary, payload map[string]any
			_ = json.Unmarshal([]byte(row.Summary), &summary)
			_ = json.Unmarshal([]byte(row.Payload), &payload)
			sum := textHash("synthetic workbook")
			summary["standard_sha256"] = sum
			payload["task"].(map[string]any)["standard_sha256"] = sum
			row.Summary, row.Payload = workspaceJSON(mustJSON(summary)), workspaceJSON(mustJSON(payload))
			if err := f.a.DB.Save(&row).Error; err != nil {
				t.Fatal(err)
			}
			f.a.Config.HA = &HAConfig{DeploymentEnvironment: "sit"}
			f.a.Config.PublicOrigin = setTestSITPortalOrigin(t)
			item := ReviewAcceptanceTask{TaskID: g.TaskID, ExecutionID: ex, EmployeeID: "user", BrandID: brand, StandardSHA256: sum, ExpiresAt: now().Add(time.Hour)}
			f.a.Config.ReviewAcceptanceTasks = []ReviewAcceptanceTask{item}
			source, err := f.a.reviewAcceptanceSource(f.a.DB, g)
			if err != nil || source["mode"] != reviewAcceptanceMode || source["standard_sha256"] != sum || source["execution_id"] != ex {
				t.Fatal(source, err)
			}
			without := f.a.Config
			without.ReviewAcceptanceTasks = nil
			if haConfigDigest(without, HAContract{}, nil, nil) == haConfigDigest(f.a.Config, HAContract{}, nil, nil) {
				t.Fatal("acceptance scope omitted from HA fingerprint")
			}
			// Exercise the public approval/redemption path, not just the helper.
			// The fixture uses an isolated database; no deployment is involved.
			var live HAContract
			if err := f.a.DB.Where("id = ?", "core").FirstOrCreate(&live, HAContract{ID: "core"}).Error; err != nil {
				t.Fatal(err)
			}
			f.a.Config.HA.SourceVersion = live.SourceVersion
			proof := portableTestProof(t)
			f.send(t, "POST", "/automation/my-review-session-grants", f.login, "", map[string]any{
				"brand_id": brand, "application_id": "p4-paired-review", "task_id": g.TaskID, "code_challenge": reviewProofDigest(proof)}, 200)
			grant := f.send(t, "POST", "/automation/review-session-grants/redeem", "", "", map[string]any{"code_verifier": proof, "collection_source_protocol": "paired-synthetic-v1"}, 200)
			returned := grant["collection_source"].(map[string]any)
			if returned["mode"] != reviewAcceptanceMode || returned["execution_id"] != ex {
				t.Fatal(returned)
			}
			replay := f.send(t, "POST", "/automation/review-session-grants/redeem", "", "", map[string]any{"code_verifier": proof, "collection_source_protocol": "paired-synthetic-v1"}, 200)
			if replay["resource_id"] != grant["resource_id"] {
				t.Fatal("retry created another resource")
			}
			for _, mutate := range []func(*reviewSessionGrant){
				func(x *reviewSessionGrant) { x.EmployeeID = "other" },
				func(x *reviewSessionGrant) { x.ExecutionID = "other" },
				func(x *reviewSessionGrant) { x.BrandID = "other" },
				func(x *reviewSessionGrant) { x.ApplicationID = "other" },
			} {
				bad := g
				mutate(&bad)
				if _, err := f.a.reviewAcceptanceSource(f.a.DB, bad); err == nil {
					t.Fatal("wrong scope accepted")
				}
			}
			f.a.Config.ReviewAcceptanceTasks[0].StandardSHA256 = textHash("other")
			if _, err := f.a.reviewAcceptanceSource(f.a.DB, g); err == nil {
				t.Fatal("changed input accepted")
			}
			f.a.Config.ReviewAcceptanceTasks[0] = item
			f.a.Config.ReviewAcceptanceTasks[0].ExpiresAt = now().Add(-time.Second)
			if _, err := f.a.reviewAcceptanceSource(f.a.DB, g); err == nil {
				t.Fatal("expired acceptance accepted")
			}
			f.send(t, "GET", "/automation/resources/"+grant["resource_id"].(string), "", grant["device_bearer"].(string), nil, 409)
			f.a.Config.ReviewAcceptanceTasks[0] = item
			for _, mutate := range []func(*Config){
				func(c *Config) { c.HA = nil },
				func(c *Config) { c.HA = &HAConfig{DeploymentEnvironment: "production"} },
				func(c *Config) { c.PublicOrigin = "https://other.invalid" },
				func(c *Config) { c.ReviewAcceptanceTasks = append(c.ReviewAcceptanceTasks, item) },
				func(c *Config) { c.ReleasedReviewScopes = nil },
				func(c *Config) { c.PortableReviewSessions = false },
			} {
				cfg := f.a.Config
				mutate(&cfg)
				if cfg.validateReviewAcceptance() == nil {
					t.Fatal("unsafe acceptance configuration accepted")
				}
			}
		})
	}
}
