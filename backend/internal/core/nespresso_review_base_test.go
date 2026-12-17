//go:build baseplatform

package core

import "testing"

func TestNESPRESSODeviceAdmission(t *testing.T) {
	t.Setenv("OPS_P4_NESPRESSO_BRAND_ID", syntheticnespressoBrand)
	t.Setenv("OPS_P4_NESPRESSO_SHOP_ID", "98123")
	f := newP4RegisteredFixture(t, "nespresso")
	if !f.a.registeredPilotScope(f.brand, f.app) || f.a.registeredPilotScope(bapeToolkitBrand, f.app) {
		t.Fatal("scope mismatch")
	}
	task := newID()
	f.send(t, "POST", f.workspacePath(), "", f.workspace, f.source(task), 201)
	f.prepareOriginal(t, task)
	envelope := f.envelope(task)
	wrong := copyMap(envelope)
	wrong["target_account_ref"] = digest([]string{f.brand, "other"})
	if f.a.admittedReviewRequest(f.a.DB, wrong, "user") {
		t.Fatal("other merchant accepted")
	}
	path := "/automation/my-review-executions/" + task + "?brand_id=" + f.brand + "&application_id=" + f.app
	f.send(t, "GET", path, f.login, "", nil, 404)
	eid := f.send(t, "POST", "/automation/my-review-executions", f.login, "", envelope, 202)["execution_id"].(string)
	got := f.send(t, "GET", path, f.login, "", nil, 200)
	if got["execution_id"] != eid || got["task_id"] != task || got["source_application"] != "ops-p4-review" {
		t.Fatal("wrong dispatch receipt")
	}
	f.claimReview(t, task, eid)
	t.Setenv("OPS_P4_NESPRESSO_SHOP_ID", "")
	if f.a.registeredPilotScope(f.brand, f.app) || f.a.Config.validateSharedWorkload() == nil {
		t.Fatal("missing merchant accepted")
	}
	t.Setenv("OPS_P4_NESPRESSO_BRAND_ID", bapeToolkitBrand)
	t.Setenv("OPS_P4_NESPRESSO_SHOP_ID", "98123")
	if shop, _ := registeredPilotShop(bapeToolkitBrand, f.app); shop != "" {
		t.Fatal("foreign brand accepted")
	}
}

func TestNespressoCannotShareAapeRegistration(t *testing.T) {
	t.Setenv("OPS_P4_NESPRESSO_BRAND_ID", syntheticnespressoBrand)
	t.Setenv("OPS_P4_AAPE_BRAND_ID", syntheticnespressoBrand)
	t.Setenv("OPS_P4_NESPRESSO_SHOP_ID", "98123")
	if shop, tool := nespressoRegisteredShop(syntheticnespressoBrand); shop != "" || tool != "" {
		t.Fatal("conflicting registrations must not enable a collector")
	}
}
