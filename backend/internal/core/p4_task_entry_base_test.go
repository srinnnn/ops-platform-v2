//go:build baseplatform

package core

import "testing"

func TestRegisteredP4TaskEntryRequiresCurrentEnrollmentAndActions(t *testing.T) {
	for _, tool := range []string{"export", "coupon", "workbook", "document"} {
		t.Run(tool, func(t *testing.T) {
			f := newP4RegisteredFixture(t, tool)
			entry := "P4_COLLECTOR_REVIEW"
			if tool == "document" {
				entry = "DOCUMENT_REVIEW"
			}
			path := "/me/workbench-task-entry?brand_id=" + f.brand + "&application_id=" + f.app
			check := func(entry, reason string) {
				t.Helper()
				out := f.send(t, "GET", path, f.login, "", nil, 200)
				if len(out) != 5 || out["brand_id"] != f.brand || out["application_id"] != f.app || out["module_id"] != "P4" || out["entry"] != entry || out["reason"] != reason {
					t.Fatalf("unexpected task entry: %#v", out)
				}
			}
			check(entry, "AVAILABLE")
			var grant Grant
			if err := f.a.DB.Take(&grant, "employee_id = ? AND brand_id = ? AND application_id = ?", "user", f.brand, f.app).Error; err != nil {
				t.Fatal(err)
			}
			for _, actions := range [][]string{{"view", "execute"}, {"view", "file.upload"}, {"view", "execute", "file.upload"}} {
				grant.Actions = actions
				if err := f.a.DB.Model(&grant).Select("Actions").Updates(&grant).Error; err != nil {
					t.Fatal(err)
				}
				if len(actions) == 3 {
					check(entry, "AVAILABLE")
				} else {
					check("", "NO_EXECUTE_PERMISSION")
				}
			}
			f.a.taskWorkspaceGrants = nil
			check("", "NOT_RELEASED")
		})
	}
}
