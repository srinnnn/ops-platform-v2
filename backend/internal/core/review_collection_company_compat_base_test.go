//go:build baseplatform

package core

import (
	"testing"
	"time"
)

func companyMonitorAdmin(t *testing.T, a *App, csrf string) string {
	t.Helper()
	login := portableTestProof(t)
	if err := a.DB.Create(&LoginSession{SessionHash: textHash(login), CSRFHash: textHash(csrf), EmployeeID: "admin", Active: true, ExpiresAt: now().Add(time.Hour)}).Error; err != nil {
		t.Fatal(err)
	}
	return login
}

func TestCompanyPrimaryMonitorRemainsReadableAlongsideRegisteredPilots(t *testing.T) {
	for _, brand := range []string{"11111111111111111111111111111111", "22222222222222222222222222222222"} {
		t.Run(brand, func(t *testing.T) {
			f := newReleasedReviewFixture(t, brand)
			f.queue(t, "company-monitor-task")
			path := "/me/review-collections/company-monitor-task?brand_id=" + brand + "&application_id=" + "p4-paired-review"
			result := f.send(t, "GET", path, f.login, "", nil, 200)
			if result["task_id"] != "company-monitor-task" || result["employee_id"] != "user" {
				t.Fatal("original employee projection changed task ownership")
			}
			facts := result["review_result"].(map[string]any)
			if facts["producer"] == "FUNCTIONS" {
				t.Fatal("PRIMARY result was confused with the three-brand result contract")
			}
			admin := companyMonitorAdmin(t, f.a, "fixture-csrf")
			adminPath := "/admin/review-collections/company-monitor-task?brand_id=" + brand + "&application_id=" + "p4-paired-review"
			adminResult := f.send(t, "GET", adminPath, admin, "", nil, 200)
			if adminResult["task_id"] != result["task_id"] || adminResult["review_result"].(map[string]any)["producer"] == "FUNCTIONS" {
				t.Fatal("admin URL selected the wrong response contract")
			}
			f.send(t, "GET", adminPath, f.login, "", nil, 403)
		})
	}
	for _, tool := range []string{"export", "coupon", "workbook"} {
		t.Run(tool, func(t *testing.T) {
			f := newP4RegisteredFixture(t, tool)
			const task = "registered-monitor-task"
			f.send(t, "POST", f.workspacePath(), "", f.workspace, f.source(task), 201)
			f.prepareOriginal(t, task)
			admin := companyMonitorAdmin(t, f.a, "synthetic-csrf")
			query := "?brand_id=" + f.brand + "&application_id=" + f.app
			result := f.send(t, "GET", "/admin/review-collections/"+task+query, admin, "", nil, 200)
			if result["source_state"] != "AVAILABLE" || result["outcome"] != "UNKNOWN" || result["review_result"] != nil {
				t.Fatal("draft monitor stopped using the existing three-brand unknown projection")
			}
			f.send(t, "GET", "/me/review-collections/"+task+query, f.login, "", nil, 422)
			f.send(t, "GET", "/admin/review-collections/"+task+query, f.login, "", nil, 403)
		})
	}
}
