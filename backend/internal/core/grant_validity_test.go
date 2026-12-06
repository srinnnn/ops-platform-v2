package core

import (
	"encoding/json"
	"testing"
	"time"
)

func TestGrantValidityIntervalsAndUnknownHistorical(t *testing.T) {
	a := testApp(t)
	bid := mgSeed(t, a)
	old := Grant{ID: "legacy-grant", EmployeeID: "user", BrandID: bid, ModuleID: "P1", ApplicationID: "daily", Epoch: 1, Status: "ACTIVE", Actions: []string{"view"}, Revision: 1}
	if err := a.DB.Create(&old).Error; err != nil {
		t.Fatal(err)
	}
	if mgPermissions(t, a, bid)["view"] {
		t.Fatal("unknown legacy grant was activated")
	}
	path := "/employees/user/grants"
	base := map[string]any{"brand_id": bid, "module_id": "P1", "application_id": "daily", "role_id": nil, "actions": []string{"view"}, "expires_at": nil, "expected_revision": 1, "reason": "fixture"}
	mgRequest(t, a, "POST", path, "admin", "missing-start", base, 422)
	future := now().Add(time.Hour).UTC()
	base["starts_at"] = future
	made := mgRequest(t, a, "POST", path, "admin", "future-start", base, 201)
	if mgPermissions(t, a, bid)["view"] {
		t.Fatal("future grant became effective early")
	}
	past := now().Add(-time.Hour).UTC()
	id := made["grant_id"].(string)
	if err := a.DB.Model(&Grant{}).Where("id = ?", id).Update("starts_at", past).Error; err != nil {
		t.Fatal(err)
	}
	if !mgPermissions(t, a, bid)["view"] {
		t.Fatal("effective grant was rejected")
	}
	if err := a.DB.Model(&Grant{}).Where("id = ?", id).Update("expires_at", past).Error; err != nil {
		t.Fatal(err)
	}
	if mgPermissions(t, a, bid)["view"] {
		t.Fatal("expired grant remained effective")
	}
}

func TestGrantValidityPreservesLegacyIdempotentReplay(t *testing.T) {
	a := testApp(t)
	bid := mgSeed(t, a)
	const key = "legacy-grant-key"
	old := mgGrant{Brand: bid, Module: "P1", Application: "daily", Actions: []string{"view"}, Expected: 1, Reason: "legacy"}
	scope := "grants:user:1"
	actor := Principal{Subject: "admin", Kind: "employee", EmployeeID: "admin"}
	response := `{"grant_id":"legacy-existing"}`
	record := IdempotencyRecord{KeyHash: digest([]any{actor.Kind, actor.Subject, scope, key}), RequestHash: digest(old), Response: response, Owner: "legacy-owner", CreatedAt: now()}
	if err := a.DB.Create(&record).Error; err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(old)
	if err != nil {
		t.Fatal(err)
	}
	var body map[string]any
	if err = json.Unmarshal(raw, &body); err != nil {
		t.Fatal(err)
	}
	got := mgRequest(t, a, "POST", "/employees/user/grants", "admin", key, body, 201)
	if got["grant_id"] != "legacy-existing" {
		t.Fatalf("old replay changed: %v", got)
	}
	mgRequest(t, a, "POST", "/employees/user/grants", "admin", "different-key", body, 422)
}

func TestGrantValidityMigrationPreservesUnapprovedGrant(t *testing.T) {
	a := testApp(t)
	if err := a.DB.Create(&Grant{ID: "legacy", Status: "ACTIVE"}).Error; err != nil {
		t.Fatal(err)
	}
	if err := a.DB.Where("version = ?", grantValiditySchemaVersion).Delete(&SchemaMigration{}).Error; err != nil {
		t.Fatal(err)
	}
	if err := a.DB.Migrator().DropColumn(&Grant{}, "StartsAt"); err != nil {
		t.Fatal(err)
	}
	if err := checkHASchema(a.DB); err == nil {
		t.Fatal("HA accepted missing migration")
	}
	if err := Migrate(a.DB); err != nil {
		t.Fatal(err)
	}
	if err := checkHASchema(a.DB); err != nil {
		t.Fatal(err)
	}
	var g Grant
	if err := a.DB.First(&g, "id = ?", "legacy").Error; err != nil {
		t.Fatal(err)
	}
	if g.StartsAt != nil || g.Status != "ACTIVE" {
		t.Fatalf("migration altered historical decision: %+v", g)
	}
	if err := Migrate(a.DB); err != nil {
		t.Fatal(err)
	}
}

func TestGrantValidityLegacyOperationReceiptReplayAndRead(t *testing.T) {
	a := testApp(t)
	bid := mgSeed(t, a)
	grant := Grant{ID: "legacy-grant", EmployeeID: "user", BrandID: bid, ModuleID: "P1", ApplicationID: "daily", Epoch: 1, Status: "ACTIVE", Actions: []string{"view"}, Revision: 1}
	if err := a.DB.Create(&grant).Error; err != nil {
		t.Fatal(err)
	}
	bodyMap := map[string]any{"brand_id": bid, "module_id": "P1", "application_id": "daily", "role_id": nil, "actions": []string{"view"}, "expires_at": nil, "expected_revision": 1, "reason": "old grant"}
	b, err := json.Marshal(bodyMap)
	if err != nil {
		t.Fatal(err)
	}
	input, err := operationReceiptInput(receiptGrantRequest(string(b)), "admin")
	if err != nil {
		t.Fatal(err)
	}
	input.TargetEmployeeID = "user" // bind the actual path in the request below instead.
	req := receiptGrantRequest(string(b))
	req.SetPathValue("employee_id", "user")
	input, err = operationReceiptInput(req, "admin")
	if err != nil {
		t.Fatal(err)
	}
	input.bindBrandEpoch(1)
	revision := int64(1)
	epoch := int64(1)
	row := OperationReceipt{OperationIDHash: input.OperationIDHash, OperationID: input.OperationID, EmployeeID: "admin", OperationType: "employee.grant.create", State: receiptCommitted, Generation: 1, AcknowledgementState: receiptUnacknowledged, CreatedAt: now(), UpdatedAt: now(), ResultType: receiptString("grant"), ResultID: receiptString(grant.ID), ResultEmployeeID: receiptString("user"), ResultBrandID: receiptString(bid), ResultModuleID: receiptString("P1"), ResultApplicationID: receiptString("daily"), ResultRevision: &revision}
	replay := OperationReplayKey{OperationIDHash: input.OperationIDHash, EmployeeID: "admin", OperationType: input.OperationType, IdempotencyKeyHash: input.IdempotencyKeyHash, ScopeHash: input.ScopeHash, DigestVersion: 1, RequestHash: &input.RequestHash, BrandEpoch: &epoch}
	if err := a.DB.Create(&row).Error; err != nil {
		t.Fatal(err)
	}
	if err := a.DB.Create(&replay).Error; err != nil {
		t.Fatal(err)
	}
	live := appWithReceipts(t, a)
	r := receiptHTTP(live, "POST", "/api/core/v1/employees/user/grants", "admin", receiptTestOperation, receiptTestKey, string(b))
	requireReceiptHTTP(t, r, 200, "COMMITTED")
	r = receiptHTTP(live, "GET", "/api/core/v1/operations/"+input.OperationID, "admin", "", "", "")
	requireReceiptHTTP(t, r, 200, "COMMITTED")
}

func TestGrantValidityProtectedWriteReplayAndConflict(t *testing.T) {
	a := testApp(t)
	bid := mgSeed(t, a)
	live := appWithReceipts(t, a)
	payload := map[string]any{"brand_id": bid, "module_id": "P1", "application_id": "daily", "role_id": nil, "actions": []string{"view"}, "starts_at": syntheticGrantStart(), "expires_at": nil, "expected_revision": 1, "reason": "approved"}
	raw, err := json.Marshal(payload)
	if err != nil {
		t.Fatal(err)
	}
	path := "/api/core/v1/employees/user/grants"
	requireReceiptHTTP(t, receiptHTTP(live, "POST", path, "admin", receiptTestOperation, receiptTestKey, string(raw)), 201, "grant_id")
	requireReceiptHTTP(t, receiptHTTP(live, "POST", path, "admin", receiptTestOperation, receiptTestKey, string(raw)), 200, "COMMITTED")
	payload["starts_at"] = now().Add(time.Hour)
	changed, err := json.Marshal(payload)
	if err != nil {
		t.Fatal(err)
	}
	requireReceiptHTTP(t, receiptHTTP(live, "POST", path, "admin", receiptTestOperation, receiptTestKey, string(changed)), 409, "OPERATION_ID_CONFLICT")
	var n int64
	if err := a.DB.Model(&Grant{}).Count(&n).Error; err != nil || n != 1 {
		t.Fatalf("replay changed grant count %d: %v", n, err)
	}
}

func TestGrantValidityMigrationRejectsPartialDDL(t *testing.T) {
	a := testApp(t)
	if err := a.DB.Where("version = ?", grantValiditySchemaVersion).Delete(&SchemaMigration{}).Error; err != nil {
		t.Fatal(err)
	}
	if err := Migrate(a.DB); err == nil || err.Error() != "GRANT_VALIDITY_PARTIAL_REQUIRES_REVIEW" {
		t.Fatalf("unexpected migration result: %v", err)
	}
}
