//go:build baseplatform

package core

import (
	"context"
	"encoding/json"
	"fmt"
	"testing"
	"time"
)

func TestClearanceLeaseExpiryReconciliation(t *testing.T) {
	for _, tc := range []struct{ brand, state, closure string }{
		{anfToolkitBrand, "CLAIMED", ""}, {hcoToolkitBrand, "CLAIMED", ""},
		{anfToolkitBrand, "CANCEL_REQUESTED", ""}, {hcoToolkitBrand, "CLEANUP_PENDING", "CLEANUP_PENDING"},
	} {
		brand := tc.brand
		t.Run(brand+"/"+tc.state, func(t *testing.T) {
			c, _, task := clearanceScopeFixtureBrand(t, brand)
			shop := "ANF0S01"
			if brand == hcoToolkitBrand {
				shop = "HCO0S01"
			}
			for field, raw := range map[string]workspaceJSON{"summary": task.Summary, "payload": task.Payload} {
				var doc map[string]any
				if err := json.Unmarshal([]byte(raw), &doc); err != nil {
					t.Fatal(err)
				}
				doc["synthetic"] = false
				doc["execution_scope"].(map[string]any)["shop_id"] = shop
				if err := c.a.DB.Model(&task).Update(field, string(mustJSON(doc))).Error; err != nil {
					t.Fatal(err)
				}
			}
			expiry := now().Add(time.Hour)
			binding := serviceTaskBinding{ID: bindingID(c.a.Config.SharedWorkload.ServiceID, task.TaskID), ServiceID: c.a.Config.SharedWorkload.ServiceID, EmployeeID: "user", Revision: 1, ExpiresAt: &expiry, SharedTaskScope: SharedTaskScope{ModuleID: "P3", BrandID: brand, ApplicationID: clearanceWorkspaceApplication, TaskID: task.TaskID}}
			if err := c.a.DB.Create(&binding).Error; err != nil {
				t.Fatal(err)
			}
			c.a.Config.ClearanceExecutionEnabled = true
			queued := c.send(t, "POST", "/me/clearance-tasks/"+task.TaskID+"/execution", c.login, "", map[string]any{"brand_id": brand}, 200)
			id := queued["execution_id"].(string)
			path := "/automation/resources/" + c.device.ResourceID + "/clearance-session"
			c.send(t, "POST", path, "", c.token, map[string]any{"execution_id": id, "action": "claim", "body": map[string]any{"idempotency_key": newID()}}, 200)
			check := func(state string) Execution {
				t.Helper()
				var ex Execution
				if err := c.a.DB.Take(&ex, "id = ?", id).Error; err != nil || ex.State != state {
					t.Fatalf("state: %+v %v", ex, err)
				}
				return ex
			}
			if _, failures, err := c.a.ReconcileClearanceLeasesPage(context.Background(), ClearanceLeaseCursor{}); err != nil || len(failures) != 0 {
				t.Fatalf("scan: %v %v", failures, err)
			}
			check("CLAIMED")
			if err := c.a.DB.Model(&Execution{}).Where("id = ?", id).Updates(map[string]any{"state": tc.state, "closure_state": tc.closure}).Error; err != nil {
				t.Fatal(err)
			}
			if err := c.a.DB.Model(&Execution{}).Where("id = ?", id).Update("lease_expires_at", now().Add(-time.Second)).Error; err != nil {
				t.Fatal(err)
			}
			c.a.Config.ClearanceExecutionEnabled = false
			if brand == anfToolkitBrand && tc.state == "CLAIMED" {
				// A full page of corrupt historical candidates cannot prevent a
				// later valid execution being visited on the next tick.
				for i := 0; i < 16; i++ {
					old := now().Add(-time.Second)
					bad := Execution{ID: fmt.Sprintf("!bad-%02d", i), ResourceID: "missing", SourceApplication: "ops-p3-config", Kind: "EMPLOYEE_AGENT", AccountRef: digest([]string{brand, shop}), State: "CLAIMED", LeaseExpiresAt: &old}
					if err := c.a.DB.Create(&bad).Error; err != nil {
						t.Fatal(err)
					}
				}
				cursor, failures, err := c.a.ReconcileClearanceLeasesPage(context.Background(), ClearanceLeaseCursor{})
				if err != nil || len(failures) != 16 || cursor.After != "!bad-15" || failures[0].Code != "CLEARANCE_EXPIRY_DEPENDENCY_FAILED" || failures[0].ExecutionRef != textHash("!bad-00")[:32] {
					t.Fatalf("invalid page: %+v %+v %v", cursor, failures, err)
				}
				late := Execution{ID: "zz-new", ResourceID: "missing", SourceApplication: "ops-p3-config", Kind: "EMPLOYEE_AGENT", AccountRef: digest([]string{brand, shop}), State: "CLAIMED"}
				if err := c.a.DB.Create(&late).Error; err != nil {
					t.Fatal(err)
				}
				if cursor, failures, err = c.a.ReconcileClearanceLeasesPage(context.Background(), cursor); err != nil || len(failures) != 0 {
					t.Fatalf("next page: %+v %v", failures, err)
				}
				if cursor, failures, err = c.a.ReconcileClearanceLeasesPage(context.Background(), cursor); err != nil || len(failures) != 0 || cursor != (ClearanceLeaseCursor{}) {
					t.Fatalf("round did not end: %+v %+v %v", cursor, failures, err)
				}
				if err := c.a.DB.Delete(&late).Error; err != nil {
					t.Fatal(err)
				}
				ex := check("OUTCOME_UNKNOWN")
				if err := c.a.DB.Where("id LIKE ?", "!bad-%").Delete(&Execution{}).Error; err != nil {
					t.Fatal(err)
				}
				if ex.Fence <= 0 {
					t.Fatal("lost fence")
				}
			}
			for i := 0; i < 2; i++ {
				if _, failures, err := c.a.ReconcileClearanceLeasesPage(context.Background(), ClearanceLeaseCursor{}); err != nil || len(failures) != 0 {
					t.Fatalf("scan: %v %v", failures, err)
				}
			}
			ex := check("OUTCOME_UNKNOWN")
			var resource Resource
			if err := c.a.DB.Take(&resource, "id = ?", ex.ResourceID).Error; err != nil || resource.State != "QUARANTINED" {
				t.Fatalf("resource: %+v %v", resource, err)
			}
			var account AccountLock
			if err := c.a.DB.Take(&account, "account_ref = ?", ex.AccountRef).Error; err != nil || account.ExecutionID != id || account.Fence != ex.Fence {
				t.Fatalf("account: %+v %v", account, err)
			}
			if tc.state == "CLAIMED" && brand == anfToolkitBrand {
				if err := c.a.DB.Model(&Execution{}).Where("id = ?", id).Updates(map[string]any{"state": "RUNNING", "lease_expires_at": nil}).Error; err != nil {
					t.Fatal(err)
				}
				_, failures, err := c.a.ReconcileClearanceLeasesPage(context.Background(), ClearanceLeaseCursor{})
				if err != nil || len(failures) != 1 || failures[0].Code != "CLEARANCE_EXPIRY_SCOPE_INVALID" || failures[0].ExecutionRef != textHash(id)[:32] {
					t.Fatalf("missing lease diagnostic: %+v %v", failures, err)
				}
				check("RUNNING")
				var retained AccountLock
				if err := c.a.DB.Take(&retained, "account_ref = ?", ex.AccountRef).Error; err != nil || retained.ExecutionID != id || retained.Fence != ex.Fence {
					t.Fatalf("missing lease fence: %+v %v", retained, err)
				}
			}
		})
	}
}
