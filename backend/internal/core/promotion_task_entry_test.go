package core

import "testing"

func TestPromotionTaskEntryRequiresVerifiedBrandAndOwnCurrentActions(t *testing.T) {
	for _, tc := range []struct{ brand, name, app string }{
		{bapeToolkitBrand, "BAPE", "p3-bape-promotion-config"},
		{plannedBrandID("AAPE"), "AAPE", "p3-aape-promotion-config"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			a := testApp(t)
			actions := []string{"view", "execute", "file.upload", "file.download"}
			b := Brand{ID: tc.brand, Name: tc.name, VerificationStatus: "VERIFIED", Status: "ACTIVE", Epoch: 1}
			g := Grant{ID: "promo", EmployeeID: "user", BrandID: b.ID, ModuleID: "P3", ApplicationID: tc.app, Actions: actions, Status: "ACTIVE", Epoch: 1, StartsAt: syntheticGrantStart()}
			for _, row := range []any{
				&b,
				&Application{ID: tc.app, ModuleID: "P3", Active: true, Actions: actions},
				&BrandApplication{BrandID: b.ID, ApplicationID: tc.app, Active: true},
				&BrandMembership{EmployeeID: "user", BrandID: b.ID, Active: true, Confirmed: true, Epoch: 1},
				&ModuleMembership{EmployeeID: "user", BrandID: b.ID, ModuleID: "P3", Active: true, Confirmed: true, Epoch: 1},
				&g,
			} {
				if err := a.DB.Create(row).Error; err != nil {
					t.Fatal(err)
				}
			}
			path := "/me/workbench-task-entry?brand_id=" + b.ID + "&application_id=" + tc.app
			check := func(entry, reason string) {
				t.Helper()
				out := mgRequest(t, a, "GET", path, "user", "", nil, 200)
				if out["entry"] != entry || out["reason"] != reason || out["brand_id"] != b.ID || out["application_id"] != tc.app || out["module_id"] != "P3" {
					t.Fatal(out)
				}
			}
			check("P3_PROMOTION_PREVIEW", "AVAILABLE")
			mgRequest(t, a, "GET", path, "admin", "", nil, 404)
			for i := 1; i < len(actions); i++ {
				g.Actions = append(append([]string{}, actions[:i]...), actions[i+1:]...)
				if err := a.DB.Save(&g).Error; err != nil {
					t.Fatal(err)
				}
				check("", "NO_EXECUTE_PERMISSION")
			}
			g.Actions = actions
			if err := a.DB.Save(&g).Error; err != nil {
				t.Fatal(err)
			}
			b.VerificationStatus = "PENDING"
			if err := a.DB.Save(&b).Error; err != nil {
				t.Fatal(err)
			}
			check("", "NOT_RELEASED")
			b.VerificationStatus, b.Name = "VERIFIED", "Other"
			if err := a.DB.Save(&b).Error; err != nil {
				t.Fatal(err)
			}
			check("", "NOT_RELEASED")
			// Even a verified name is insufficient when bound to a different ID.
			other := "p3-aape-promotion-config"
			wrongName := "AAPE"
			if tc.name == "AAPE" {
				other, wrongName = "p3-bape-promotion-config", "BAPE"
			}
			if err := a.DB.Model(&Brand{}).Where("id = ?", b.ID).Update("name", wrongName).Error; err != nil {
				t.Fatal(err)
			}
			for _, row := range []any{
				&Application{ID: other, ModuleID: "P3", Active: true, Actions: actions},
				&BrandApplication{BrandID: b.ID, ApplicationID: other, Active: true},
				&Grant{ID: "wrong", EmployeeID: "user", BrandID: b.ID, ModuleID: "P3", ApplicationID: other, Actions: actions, Status: "ACTIVE", Epoch: 1, StartsAt: syntheticGrantStart()},
			} {
				if err := a.DB.Create(row).Error; err != nil {
					t.Fatal(err)
				}
			}
			wrong := mgRequest(t, a, "GET", "/me/workbench-task-entry?brand_id="+b.ID+"&application_id="+other, "user", "", nil, 200)
			if wrong["entry"] != "" || wrong["reason"] != "NOT_RELEASED" {
				t.Fatal(wrong)
			}
			g.Status = "REVOKED"
			if err := a.DB.Save(&g).Error; err != nil {
				t.Fatal(err)
			}
			mgRequest(t, a, "GET", path, "user", "", nil, 404)
		})
	}
}
