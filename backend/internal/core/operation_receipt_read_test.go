package core

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"gorm.io/gorm"
)

func receiptReadTestApp(t *testing.T) *App {
	t.Helper()
	app := testApp(t)
	app.Mux = http.NewServeMux()
	app.registerOperationReceiptReads()
	return app
}

func receiptReadRequest(app *App, identity, method, path, body string) *httptest.ResponseRecorder {
	request := httptest.NewRequest(method, path, strings.NewReader(body))
	request.Header.Set("X-Synthetic-Identity", identity)
	recorder := httptest.NewRecorder()
	app.ServeHTTP(recorder, request)
	return recorder
}

func receiptTestDecode[T any](t *testing.T, response *httptest.ResponseRecorder, status int) T {
	t.Helper()
	var body T
	if response.Code != status {
		t.Fatalf("status %d, expected %d: %s", response.Code, status, response.Body)
	}
	if err := json.Unmarshal(response.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	return body
}

func receiptReadSeed(t *testing.T, app *App, number int, owner, state string, at time.Time) OperationReceipt {
	t.Helper()
	id := fmt.Sprintf("550e8400-e29b-41d4-a716-%012x", number)
	return OperationReceipt{
		OperationID: id, OperationIDHash: digest([]string{"ops-core:receipt:operation-id:v1", id}),
		EmployeeID: owner, OperationType: "brand.create", State: state, Generation: int64(number),
		AcknowledgementState: receiptUnacknowledged, CreatedAt: at, UpdatedAt: at,
	}
}

func receiptReadInsert(t *testing.T, db *gorm.DB, rows ...any) {
	t.Helper()
	for _, row := range rows {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
}

func receiptSeedCommittedBrand(t *testing.T, app *App, status string) OperationReceipt {
	t.Helper()
	brand := Brand{ID: "synthetic-brand", Name: "Synthetic", Status: status, Epoch: 2, Revision: 5}
	receiptReadInsert(t, app.DB, &brand)
	row := receiptReadSeed(t, app, 1, "admin", receiptCommitted, now())
	resultType := "brand"
	row.ResultType, row.ResultID, row.ResultBrandID, row.ResultRevision = &resultType, &brand.ID, &brand.ID, &brand.Revision
	err := coreTransaction(app.DB, func(tx *gorm.DB) error {
		var actor Employee
		if err := tx.First(&actor, "id = ?", row.EmployeeID).Error; err != nil {
			return err
		}
		return captureOperationReadback(tx, &row, actor)
	})
	if err != nil {
		t.Fatal(err)
	}
	receiptReadInsert(t, app.DB, &row, &OperationEmployeeGate{EmployeeID: row.EmployeeID, OperationIDHash: &row.OperationIDHash, Generation: row.Generation})
	return row
}

func TestOperationReceiptReadOwnerAndReadOnlyKeyset(t *testing.T) {
	app := receiptReadTestApp(t)
	at := now()
	pending := receiptReadSeed(t, app, 1, "admin", receiptPending, at)
	unknown := receiptReadSeed(t, app, 2, "admin", receiptUnknown, at)
	oldUnconfirmed := receiptReadSeed(t, app, 3, "admin", receiptNotApplied, at.Add(-100*24*time.Hour))
	otherEmployee := receiptReadSeed(t, app, 4, "user", receiptPending, at)
	recent := receiptReadSeed(t, app, 5, "admin", receiptNotApplied, at)
	recent.AcknowledgementState = receiptAcknowledged
	recent.AcknowledgedAt = &at
	receiptReadInsert(t, app.DB, &pending, &unknown, &oldUnconfirmed, &otherEmployee, &recent)
	first := receiptTestDecode[operationReceiptPage](t, receiptReadRequest(app, "admin", "GET", "/api/core/v1/operations?limit=1", ""), 200)
	if len(first.Items) != 1 || first.Items[0].OperationID != unknown.OperationID || first.NextCursor == nil {
		t.Fatalf("first page %+v", first)
	}
	next := "/api/core/v1/operations?limit=1&cursor=" + url.QueryEscape(*first.NextCursor)
	for i := 0; i < 2; i++ {
		page := receiptTestDecode[operationReceiptPage](t, receiptReadRequest(app, "admin", "GET", next, ""), 200)
		if len(page.Items) != 1 || page.Items[0].OperationID != pending.OperationID {
			t.Fatalf("unstable read-only cursor %+v", page)
		}
	}
	for _, mismatch := range []struct{ identity, path string }{
		{"user", next},
		{"admin", next + "&view=recent"},
		{"admin", next + "X"},
	} {
		receiptTestDecode[map[string]any](t, receiptReadRequest(app, mismatch.identity, "GET", mismatch.path, ""), 422)
	}
	full := receiptTestDecode[operationReceiptPage](t, receiptReadRequest(app, "admin", "GET", "/api/core/v1/operations", ""), 200)
	if len(full.Items) != 3 || full.Items[2].OperationID != oldUnconfirmed.OperationID {
		t.Fatalf("default page omitted old unconfirmed result: %+v", full)
	}
	history := receiptTestDecode[operationReceiptPage](t, receiptReadRequest(app, "admin", "GET", "/api/core/v1/operations?view=recent", ""), 200)
	if len(history.Items) != 1 || history.Items[0].OperationID != recent.OperationID {
		t.Fatalf("recent page %+v", history)
	}
	receiptTestDecode[map[string]any](t, receiptReadRequest(app, "user", "GET", "/api/core/v1/operations/"+unknown.OperationID, ""), 404)
	var count int64
	if err := app.DB.Model(&CursorConsumption{}).Count(&count).Error; err != nil || count != 0 {
		t.Fatalf("GET wrote cursor consumption: count=%d err=%v", count, err)
	}
}

func TestOperationReceiptAcknowledgementReplayAndGate(t *testing.T) {
	app := receiptReadTestApp(t)
	row := receiptSeedCommittedBrand(t, app, "ACTIVE")
	path := "/api/core/v1/operations/" + row.OperationID
	detail := receiptTestDecode[operationReceiptView](t, receiptReadRequest(app, "admin", "GET", path, ""), 200)
	if detail.ResultRef == nil || receiptValue(detail.AvailableAcknowledgementMode) != receiptObjectVerified {
		t.Fatalf("readback missing %+v", detail)
	}
	ack := path + "/acknowledgement"
	for _, body := range []string{
		`{"mode":"OUTCOME_ACKNOWLEDGED"}`,
		`{"mode":"OBJECT_VERIFIED","mode":"OBJECT_VERIFIED"}`,
		`{"mode":"OBJECT_VERIFIED","employee_id":"user"}`,
	} {
		response := receiptReadRequest(app, "admin", "PUT", ack, body)
		if response.Code != 409 && response.Code != 422 {
			t.Fatalf("unexpected invalid ack status %d: %s", response.Code, response.Body)
		}
	}
	receiptTestDecode[map[string]any](t, receiptReadRequest(app, "user", "PUT", ack, `{"mode":"OBJECT_VERIFIED"}`), 404)
	first := receiptTestDecode[operationReceiptView](t, receiptReadRequest(app, "admin", "PUT", ack, `{"mode":"OBJECT_VERIFIED"}`), 200)
	if first.AcknowledgedAt == nil || first.State != receiptCommitted || first.AcknowledgementState != receiptAcknowledged {
		t.Fatalf("first ack %+v", first)
	}
	again := receiptTestDecode[operationReceiptView](t, receiptReadRequest(app, "admin", "PUT", ack, `{"mode":"OBJECT_VERIFIED"}`), 200)
	if again.AcknowledgedAt == nil || !again.AcknowledgedAt.Equal(*first.AcknowledgedAt) {
		t.Fatal("repeat did not return original acknowledgement timestamp")
	}
	receiptTestDecode[map[string]any](t, receiptReadRequest(app, "admin", "PUT", ack, `{"mode":"OUTCOME_ACKNOWLEDGED"}`), 409)
	var gate OperationEmployeeGate
	if err := app.DB.First(&gate, "employee_id = ?", "admin").Error; err != nil || gate.OperationIDHash != nil {
		t.Fatalf("gate not released: %+v %v", gate, err)
	}
}

func TestOperationReceiptOutcomeDistinguishesRevocationFromObjectFailure(t *testing.T) {
	for _, scenario := range []struct {
		name   string
		mutate string
		mode   string
		status int
	}{
		{"revoke-admin", "", receiptOutcomeAcknowledged, 200},
		{"missing-object", "DELETE FROM brands WHERE id = 'synthetic-brand'", "", 409},
		{"inactive-brand", "UPDATE brands SET status = 'INACTIVE' WHERE id = 'synthetic-brand'", "", 409},
		{"revision-below-commit", "UPDATE brands SET revision = 4 WHERE id = 'synthetic-brand'", "", 409},
		{"dependency-failed", "DROP TABLE brands", "", 503},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			app := receiptReadTestApp(t)
			row := receiptSeedCommittedBrand(t, app, "ACTIVE")
			if err := app.DB.Model(&Employee{}).Where("id = ?", "admin").Update("superadmin", false).Error; err != nil {
				t.Fatal(err)
			}
			if scenario.mutate != "" {
				if err := app.DB.Exec(scenario.mutate).Error; err != nil {
					t.Fatal(err)
				}
			}
			path := "/api/core/v1/operations/" + row.OperationID
			if scenario.status != 503 {
				detail := receiptTestDecode[operationReceiptView](t, receiptReadRequest(app, "admin", "GET", path, ""), 200)
				if detail.ResultRef != nil || receiptValue(detail.AvailableAcknowledgementMode) != scenario.mode {
					t.Fatalf("unexpected or unsafe projection %+v", detail)
				}
			}
			receiptTestDecode[map[string]any](t, receiptReadRequest(app, "admin", "PUT", path+"/acknowledgement", `{"mode":"OUTCOME_ACKNOWLEDGED"}`), scenario.status)
			var gate OperationEmployeeGate
			if err := app.DB.First(&gate, "employee_id = ?", "admin").Error; err != nil {
				t.Fatal(err)
			}
			if (gate.OperationIDHash == nil) != (scenario.status == 200) {
				t.Fatal("wrong gate release decision")
			}
		})
	}
}

func TestOperationReceiptOldNotAppliedAcknowledgementKeepsNewGate(t *testing.T) {
	app := receiptReadTestApp(t)
	row := receiptReadSeed(t, app, 1, "admin", receiptNotApplied, now())
	later := receiptReadSeed(t, app, 2, "admin", receiptPending, now())
	receiptReadInsert(t, app.DB, &row, &later, &OperationEmployeeGate{EmployeeID: "admin", OperationIDHash: &later.OperationIDHash, Generation: later.Generation})
	path := "/api/core/v1/operations/"
	receiptTestDecode[map[string]any](t, receiptReadRequest(app, "admin", "PUT", path+later.OperationID+"/acknowledgement", `{"mode":"OUTCOME_ACKNOWLEDGED"}`), 409)
	result := receiptTestDecode[operationReceiptView](t, receiptReadRequest(app, "admin", "PUT", path+row.OperationID+"/acknowledgement", `{"mode":"OUTCOME_ACKNOWLEDGED"}`), 200)
	if receiptValue(result.AcknowledgementReason) != "NOT_APPLIED_CONFIRMED" {
		t.Fatalf("ack reason %+v", result)
	}
	var gate OperationEmployeeGate
	if err := app.DB.First(&gate, "employee_id = ?", "admin").Error; err != nil || receiptValue(gate.OperationIDHash) != later.OperationIDHash {
		t.Fatalf("old acknowledgement changed later gate %+v %v", gate, err)
	}
}

func TestOperationReceiptFileOutcomeChecksFullCurrentEntitlement(t *testing.T) {
	app := receiptReadTestApp(t)
	brand := Brand{ID: "synthetic-file-brand", Name: "Synthetic", Status: "ACTIVE", Epoch: 3, Revision: 1}
	application := Application{ID: "synthetic-file-app", ModuleID: "P2", Active: true, Actions: []string{"file.metadata.read"}}
	role := Role{ID: "synthetic-file-role", Permissions: []Permission{{ModuleID: application.ModuleID, ApplicationID: application.ID, Action: "file.metadata.read"}}}
	direct := Grant{StartsAt: syntheticGrantStart(), ID: "a-direct", EmployeeID: "user", BrandID: brand.ID, Epoch: brand.Epoch, ModuleID: application.ModuleID, ApplicationID: application.ID, Status: "ACTIVE", Actions: []string{"file.metadata.read"}}
	alternative := Grant{StartsAt: syntheticGrantStart(), ID: "b-alternative", EmployeeID: "user", BrandID: brand.ID, Epoch: brand.Epoch, ModuleID: application.ModuleID, ApplicationID: application.ID, Status: "ACTIVE", RoleID: &role.ID}
	file := FileRecord{ID: "synthetic-file", BrandID: brand.ID, ModuleID: application.ModuleID, ApplicationID: application.ID, Version: 2, StorageKey: "synthetic-file-key", LineageID: "synthetic-file-lineage"}
	receiptReadInsert(t, app.DB, &brand, &application, &role, &direct, &alternative, &file,
		&BrandApplication{BrandID: brand.ID, ApplicationID: application.ID, Active: true},
		&BrandMembership{Confirmed: true, EmployeeID: "user", BrandID: brand.ID, Active: true, Epoch: brand.Epoch},
		&ModuleMembership{Confirmed: true, EmployeeID: "user", BrandID: brand.ID, ModuleID: application.ModuleID, Active: true, Epoch: brand.Epoch})
	row := receiptReadSeed(t, app, 8, "user", receiptCommitted, now())
	row.OperationType = "file.upload"
	resultType := "file"
	row.ResultType, row.ResultID, row.ResultRevision = &resultType, &file.ID, &file.Version
	row.ResultBrandID, row.ResultModuleID, row.ResultApplicationID = &file.BrandID, &file.ModuleID, &file.ApplicationID
	actor := Employee{ID: "user", Status: "ACTIVE", Revision: 1}
	if err := coreTransaction(app.DB, func(tx *gorm.DB) error {
		return captureOperationReadback(tx, &row, actor)
	}); err != nil {
		t.Fatal(err)
	}
	receiptReadInsert(t, app.DB, &row, &OperationEmployeeGate{EmployeeID: row.EmployeeID, OperationIDHash: &row.OperationIDHash, Generation: row.Generation})
	path := "/api/core/v1/operations/" + row.OperationID
	if err := app.DB.Model(&direct).Update("status", "REVOKED").Error; err != nil {
		t.Fatal(err)
	}
	visible := receiptTestDecode[operationReceiptView](t, receiptReadRequest(app, "user", "GET", path, ""), 200)
	if visible.ResultRef == nil || visible.ResultRef.Version == nil || *visible.ResultRef.Version != file.Version ||
		receiptValue(visible.AvailableAcknowledgementMode) != receiptObjectVerified {
		t.Fatalf("alternative role grant lost: %+v", visible)
	}
	receiptTestDecode[map[string]any](t, receiptReadRequest(app, "user", "PUT", path+"/acknowledgement", `{"mode":"OUTCOME_ACKNOWLEDGED"}`), 409)
	// Legacy unknown and future grants cannot disclose the historical file outcome.
	if err := app.DB.Model(&alternative).Update("starts_at", nil).Error; err != nil {
		t.Fatal(err)
	}
	hiddenLegacy := receiptTestDecode[operationReceiptView](t, receiptReadRequest(app, "user", "GET", path, ""), 200)
	if hiddenLegacy.ResultRef != nil {
		t.Fatal("unknown historical grant disclosed file reference")
	}
	if err := app.DB.Model(&alternative).Update("starts_at", now().Add(time.Hour)).Error; err != nil {
		t.Fatal(err)
	}
	hiddenFuture := receiptTestDecode[operationReceiptView](t, receiptReadRequest(app, "user", "GET", path, ""), 200)
	if hiddenFuture.ResultRef != nil {
		t.Fatal("future grant disclosed file reference")
	}
	if err := app.DB.Model(&alternative).Update("starts_at", syntheticGrantStart()).Error; err != nil {
		t.Fatal(err)
	}
	if err := app.DB.Model(&ModuleMembership{}).Where("employee_id = ? AND brand_id = ? AND module_id = ?", "user", brand.ID, application.ModuleID).Update("active", false).Error; err != nil {
		t.Fatal(err)
	}
	hidden := receiptTestDecode[operationReceiptView](t, receiptReadRequest(app, "user", "GET", path, ""), 200)
	if hidden.ResultRef != nil || receiptValue(hidden.AvailableAcknowledgementMode) != receiptOutcomeAcknowledged {
		t.Fatalf("removed employee entitlement exposed file details: %+v", hidden)
	}
	if err := app.DB.Model(&BrandApplication{}).Where("brand_id = ? AND application_id = ?", brand.ID, application.ID).Update("active", false).Error; err != nil {
		t.Fatal(err)
	}
	receiptTestDecode[map[string]any](t, receiptReadRequest(app, "user", "PUT", path+"/acknowledgement", `{"mode":"OUTCOME_ACKNOWLEDGED"}`), 409)
	if err := app.DB.Model(&BrandApplication{}).Where("brand_id = ? AND application_id = ?", brand.ID, application.ID).Update("active", true).Error; err != nil {
		t.Fatal(err)
	}
	confirmed := receiptTestDecode[operationReceiptView](t, receiptReadRequest(app, "user", "PUT", path+"/acknowledgement", `{"mode":"OUTCOME_ACKNOWLEDGED"}`), 200)
	if confirmed.ResultRef != nil || receiptValue(confirmed.AcknowledgementReason) != "RESOURCE_ACCESS_REVOKED" {
		t.Fatalf("invalid committed revocation outcome: %+v", confirmed)
	}
}

func TestOperationReceiptAcknowledgementRequiresSessionCSRF(t *testing.T) {
	app := receiptReadTestApp(t)
	row := receiptSeedCommittedBrand(t, app, "ACTIVE")
	app.Identity = &SessionIdentity{}
	const session = "synthetic-session"
	const csrf = "synthetic-csrf"
	receiptReadInsert(t, app.DB, &LoginSession{
		SessionHash: textHash(session), EmployeeID: "admin", CSRFHash: textHash(csrf), Active: true, ExpiresAt: now().Add(time.Minute),
	})
	for _, tc := range []struct {
		withCSRF bool
		status   int
	}{{false, 403}, {true, 200}} {
		request := httptest.NewRequest("PUT", "/api/core/v1/operations/"+row.OperationID+"/acknowledgement", strings.NewReader(`{"mode":"OBJECT_VERIFIED"}`))
		request.AddCookie(&http.Cookie{Name: sessionCookie, Value: session})
		if tc.withCSRF {
			request.Header.Set("Origin", app.Config.PublicOrigin)
			request.Header.Set("X-CSRF-Token", csrf)
			request.AddCookie(&http.Cookie{Name: csrfCookie, Value: csrf})
		}
		recorder := httptest.NewRecorder()
		app.ServeHTTP(recorder, request)
		receiptTestDecode[map[string]any](t, recorder, tc.status)
	}
}

func TestOperationReceiptSelfDemotionRetainsEmployeeReadback(t *testing.T) {
	app := appWithReceipts(t, testApp(t))
	second := appWithReceipts(t, app)
	if err := app.DB.Model(&Employee{}).Where("id = ?", "user").Update("superadmin", true).Error; err != nil {
		t.Fatal(err)
	}
	write := receiptHTTP(app, "PUT", "/api/core/v1/employees/admin/superadmin", "admin", testReceiptID, testReceiptKey,
		`{"enabled":false,"expected_revision":1,"reason":"Synthetic self demotion"}`)
	requireReceiptHTTP(t, write, 200, `"is_superadmin":false`)
	requireReceiptHTTP(t, receiptHTTP(second, "GET", "/api/core/v1/admin/brands", "admin", "", "", ""), 403, "PERMISSION_DENIED")
	self := receiptTestDecode[Employee](t, receiptReadRequest(second, "admin", "GET", "/api/core/v1/me", ""), 200)
	if self.Superadmin || self.Status != "ACTIVE" {
		t.Fatalf("invalid self-demotion result %+v", self)
	}
	own := "/api/core/v1/operations/" + testReceiptID
	receipt := receiptTestDecode[operationReceiptView](t, receiptReadRequest(second, "admin", "GET", own, ""), 200)
	if receipt.ResultRef == nil || receipt.ResultRef.ID != self.ID || receipt.ResultRef.Revision == nil ||
		*receipt.ResultRef.Revision != self.Revision || receiptValue(receipt.AvailableAcknowledgementMode) != receiptObjectVerified {
		t.Fatalf("active former admin lost /me readback: %+v", receipt)
	}
	ack := receiptTestDecode[operationReceiptView](t, receiptReadRequest(second, "admin", "PUT", own+"/acknowledgement", `{"mode":"OBJECT_VERIFIED"}`), 200)
	if ack.AcknowledgedAt == nil || receiptValue(ack.AcknowledgedBy) != self.ID {
		t.Fatalf("acknowledgement not durable %+v", ack)
	}
	synced := receiptTestDecode[operationReceiptView](t, receiptReadRequest(app, "admin", "GET", own, ""), 200)
	if synced.AcknowledgedAt == nil || !synced.AcknowledgedAt.Equal(*ack.AcknowledgedAt) {
		t.Fatalf("confirmation not visible from first app %+v", synced)
	}
}
