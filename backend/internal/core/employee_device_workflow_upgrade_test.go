package core

import (
	"net/http"
	"testing"
	"time"
)

// Protect the actual integration boundary: an already bound foundation device
// must survive the independent P4 template migration without acquiring review
// execution privileges. The existing fixture can also use its owned local PG.
func TestEmployeeDeviceWorkflowPresetUpgradeRetainsConnectionAndHistory(t *testing.T) {
	f := employeeDeviceFixture(t)
	proof := portableTestProof(t)
	approval := f.approve(t, proof)
	identity := f.redeem(t, "", proof)
	db := f.app.DB
	if err := MigrateWorkflowTemplates(db); err != nil {
		t.Fatal(err)
	}
	legacy := workflowTemplate{ID: "foundation-upgrade-template", Owner: "user", BrandID: "historical-brand", ModuleID: "P4", ApplicationID: "historical-app", Name: "保留的历史模板", Visibility: "personal", Revision: 3, CreatedAt: now()}
	if err := db.Create(&legacy).Error; err != nil {
		t.Fatal(err)
	}
	var bindingBefore employeeDeviceBinding
	var resourceBefore Resource
	var ledgerBefore []SchemaMigration
	var templateBefore workflowTemplate
	for _, err := range []error{
		db.Take(&bindingBefore, "id = ?", approval["binding_id"]).Error,
		db.Take(&resourceBefore, "id = ?", identity["resource_id"]).Error,
		db.Order("version").Find(&ledgerBefore).Error,
		db.Select(workflowTemplateColumns).Take(&templateBefore, "id = ?", legacy.ID).Error,
	} {
		if err != nil {
			t.Fatal(err)
		}
	}
	for i := 0; i < 2; i++ {
		if err := MigrateWorkflowTemplatePresets(db); err != nil {
			t.Fatal(err)
		}
		if err := MigrateEmployeeDeviceBindings(db); err != nil {
			t.Fatal(err)
		}
		if err := Migrate(db); err != nil {
			t.Fatal("combined ledger rejected", err)
		}
	}
	var ledgerAfter []SchemaMigration
	if err := db.Order("version").Find(&ledgerAfter).Error; err != nil {
		t.Fatal(err)
	}
	if len(ledgerAfter) != len(ledgerBefore)+1 {
		t.Fatal("unexpected migration count")
	}
	before := map[string]string{}
	for _, row := range ledgerBefore {
		before[row.Version] = digest(row)
	}
	for _, row := range ledgerAfter {
		if row.Version == workflowTemplatePresetSchema {
			continue
		}
		if before[row.Version] != digest(row) {
			t.Fatal("historical ledger changed", row.Version)
		}
	}
	var bindingAfter employeeDeviceBinding
	var resourceAfter Resource
	var templateAfter workflowTemplate
	var preset workflowTemplatePresetStorage
	for _, err := range []error{
		db.Take(&bindingAfter, "id = ?", bindingBefore.ID).Error,
		db.Take(&resourceAfter, "id = ?", resourceBefore.ID).Error,
		db.Select(workflowTemplateColumns).Take(&templateAfter, "id = ?", legacy.ID).Error,
		db.Select("id", "preset").Take(&preset, "id = ?", legacy.ID).Error,
	} {
		if err != nil {
			t.Fatal(err)
		}
	}
	if digest(bindingBefore) != digest(bindingAfter) || digest(resourceBefore) != digest(resourceAfter) || digest(templateBefore) != digest(templateAfter) || preset.Preset != nil {
		t.Fatal("upgrade changed binding, resource or historical template")
	}
	app, err := NewApp(f.config, db, f.vault, nil)
	if err != nil {
		t.Fatal("combined schema failed startup", err)
	}
	f.app = app
	if recovered := f.redeem(t, approval["binding_id"].(string), proof); digest(recovered) != digest(identity) {
		t.Fatal("upgrade replaced device identity")
	}
	token, rid := identity["device_bearer"].(string), identity["resource_id"].(string)
	deviceResponse(t, f.send(t, "GET", "/api/core/v1/automation/resources/"+rid, nil, false, token, "", ""), http.StatusOK)
	heartbeat := deviceResponse(t, f.send(t, "POST", "/api/core/v1/automation/resources/"+rid+"/heartbeats", map[string]any{
		"resource_generation": resourceBefore.Generation, "expected_revision": resourceBefore.Revision,
		"event_id": newID(), "runtime_version": "1.0.0", "observed_at": now().UTC().Format(time.RFC3339Nano),
	}, false, token, "", ""), http.StatusOK)
	if heartbeat["state"] != "READY" {
		t.Fatal("device did not remain connected")
	}
	requireReceiptHTTP(t, f.send(t, "GET", "/api/core/v1/operations/"+testReceiptID, nil, true, "", "", ""), http.StatusOK, "COMMITTED")
	requireReceiptHTTP(t, f.send(t, "PUT", "/api/core/v1/operations/"+testReceiptID+"/acknowledgement", map[string]any{"mode": "OBJECT_VERIFIED"}, true, "", "", ""), http.StatusOK, "ACKNOWLEDGED")
	if len(f.app.Config.ReleasedReviewScopes) != 0 {
		t.Fatal("migration opened a business scope")
	}
	response := f.send(t, "POST", "/api/core/v1/automation/my-review-executions", map[string]any{}, false, token, "", "")
	if response.Code < 400 {
		t.Fatal("status-only device acquired business execution")
	}
}
