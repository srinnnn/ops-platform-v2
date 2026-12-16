package core

import (
	"errors"
	"testing"

	"gorm.io/gorm"
)

func warehouseSeed(t *testing.T) (*App, string, *SyntheticWarehouse) {
	t.Helper()
	a, bid := armSeed(t)
	adapter := NewSyntheticWarehouse()
	a.Warehouse = adapter
	mgWrite(t, a, "POST", "/warehouse/datasets", map[string]any{"dataset_id": "daily", "schema_version": "1", "brand_field": "brand", "fields": map[string]FieldSpec{"brand": {Type: "string"}, "amount": {Type: "decimal", Nullable: true}}}, 200)
	return a, bid, adapter
}
func warehouseBody(adapter *SyntheticWarehouse, bid string) map[string]any {
	sha := adapter.RegisterData("data", bid, "daily", "task", []map[string]any{{"brand": bid, "amount": "12.30"}, {"brand": bid, "amount": nil}})
	return map[string]any{"brand_id": bid, "module_id": "P1", "application_id": "daily", "dataset_id": "daily", "schema_version": "1", "batch_id": "batch", "task_id": "task", "validated_data_ref": "data", "sha256": sha}
}
func warehouseQueryBody(bid string) map[string]any {
	return map[string]any{"brand_id": bid, "module_id": "P1", "application_id": "daily", "dataset_id": "daily", "schema_version": "1", "filters": []any{}, "cursor": nil, "limit": 100}
}
func TestWarehousePermissionChangesKeepDatasetAndEmployee(t *testing.T) {
	a, _, _ := warehouseSeed(t)
	for _, allowed := range []bool{true, false} {
		mgWrite(t, a, "POST", "/warehouse/datasets/daily/grants", map[string]any{
			"employee_id": "user", "can_read": allowed, "can_write": allowed,
		}, 200)
	}
	checkManagementUsage(t, a, "admin", "", "", "", "warehouse.dataset.grant", "success", 2)
	events := mrItems(t, mgRequest(t, a, "GET", "/audit-events?actor_id=admin", "admin", "", nil, 200))
	changes := 0
	for _, event := range events {
		if event["action"] != "warehouse.dataset.grant" {
			continue
		}
		details := event["details"].(map[string]any)
		if details["dataset_id"] != "daily" || details["employee_id"] != "user" {
			t.Fatal(event)
		}
		changes++
	}
	if changes != 2 {
		t.Fatal(changes)
	}
}

func TestWarehouseDecimalNullAndDedup(t *testing.T) {
	a, bid, adapter := warehouseSeed(t)
	body := warehouseBody(adapter, bid)
	one := mgRequest(t, a, "POST", "/warehouse/write-requests", "admin", "write", body, 202)
	two := mgRequest(t, a, "POST", "/warehouse/write-requests", "admin", "another-key", body, 202)
	if one["operation_id"] != two["operation_id"] || one["state"] != "COMMITTED" {
		t.Fatal("batch dedup failed")
	}
	result := mgWrite(t, a, "POST", "/warehouse/queries", warehouseQueryBody(bid), 200)
	rows := result["rows"].([]any)
	if len(rows) != 2 || rows[0].(map[string]any)["amount"] != "12.30" || rows[1].(map[string]any)["amount"] != nil {
		t.Fatal("precision/null changed")
	}
	if len(adapter.writes) != 1 {
		t.Fatal("external write repeated")
	}
}
func TestWarehouseUnknownReadbackWithoutReplay(t *testing.T) {
	a, bid, adapter := warehouseSeed(t)
	adapter.TimeoutAfterCommit = true
	body := warehouseBody(adapter, bid)
	one := mgRequest(t, a, "POST", "/warehouse/write-requests", "admin", "write", body, 202)
	if one["state"] != "UNKNOWN" {
		t.Fatal("unknown not retained")
	}
	result := mgRequest(t, a, "GET", "/warehouse/write-requests/"+one["operation_id"].(string)+"?brand_id="+bid, "admin", "", nil, 200)
	if result["state"] != "COMMITTED" || len(adapter.writes) != 1 {
		t.Fatal("readback failed or rewrote")
	}
	// Admission, uncertain completion and verified readback describe the same write.
	var events []AuditEvent
	if err := a.DB.Where("brand_id = ? AND application_id = ? AND action LIKE ?", bid, "daily", "warehouse.write.%").Find(&events).Error; err != nil {
		t.Fatal(err)
	}
	want := map[string]string{"warehouse.write.accepted": "success", "warehouse.write.result": "partial", "warehouse.write.readback": "success"}
	for _, event := range events {
		if event.Category != "MANAGEMENT" || event.Details["operation_id"] != one["operation_id"] || event.Status != want[event.Action] {
			t.Fatal(event.Action, event.Status)
		}
		if event.Action == "warehouse.write.result" && event.Details["state"] != "UNKNOWN" {
			t.Fatal("uncertainty lost")
		}
		checkManagementUsage(t, a, "admin", bid, "daily", "P1", event.Action, event.Status, 1)
		delete(want, event.Action)
	}
	if len(want) != 0 {
		t.Fatal(want)
	}
}

type readbackBeforeFinalization struct {
	*SyntheticWarehouse
	confirm func(string)
}

func (a *readbackBeforeFinalization) Write(id, dataset, brand, batch string, rows []map[string]any) error {
	if err := a.SyntheticWarehouse.Write(id, dataset, brand, batch, rows); err != nil {
		return err
	}
	a.confirm(id)
	return errors.New("synthetic warehouse write reply lost")
}

func TestWarehouseFinalizerPreservesConfirmedReadback(t *testing.T) {
	app, brand, adapter := warehouseSeed(t)
	checkWarehouseFinalizerPreservesConfirmedReadback(t, app, app, "admin", brand, warehouseBody(adapter, brand), adapter)
}

func checkWarehouseFinalizerPreservesConfirmedReadback(t *testing.T, writer, reader *App, actor, brand string, body map[string]any, adapter *SyntheticWarehouse) {
	t.Helper()
	writeAdapter, readAdapter := writer.Warehouse, reader.Warehouse
	defer func() { writer.Warehouse, reader.Warehouse = writeAdapter, readAdapter }()
	var confirmedID, confirmedRef string
	readback := &readbackBeforeFinalization{SyntheticWarehouse: adapter, confirm: func(id string) {
		confirmed := mgRequest(t, reader, "GET", "/warehouse/write-requests/"+id+"?brand_id="+brand, actor, "", nil, 200)
		confirmedID = id
		confirmedRef, _ = confirmed["readback_ref"].(string)
		if confirmed["state"] != "COMMITTED" || confirmedRef == "" {
			t.Fatalf("readback did not confirm the write: %v", confirmed)
		}
	}}
	writer.Warehouse, reader.Warehouse = readback, readback
	response := mgRequest(t, writer, "POST", "/warehouse/write-requests", actor, "finalizer-race", body, 202)
	if response["operation_id"] != confirmedID || response["state"] != "COMMITTED" || response["readback_ref"] != confirmedRef || response["error_code"] != nil {
		t.Fatalf("finalizer returned a different outcome from the confirmed readback: %v", response)
	}
	repeated := mgRequest(t, reader, "GET", "/warehouse/write-requests/"+confirmedID+"?brand_id="+brand, actor, "", nil, 200)
	if repeated["state"] != "COMMITTED" || repeated["readback_ref"] != confirmedRef || repeated["error_code"] != nil {
		t.Fatalf("persisted outcome changed after the finalizer: %v", repeated)
	}
	var count int64
	if err := reader.DB.Model(&AuditEvent{}).Where("brand_id = ? AND action IN ?", brand, []string{"warehouse.write.readback", "warehouse.write.result"}).Count(&count).Error; err != nil || count != 1 {
		t.Fatalf("expected exactly one outcome audit, got %d: %v", count, err)
	}
	if len(adapter.writes) != 1 {
		t.Fatalf("expected one adapter write, got %d", len(adapter.writes))
	}
}

func TestWarehouseStaleConfirmationPreservesFirstReference(t *testing.T) {
	app, brand, _ := warehouseSeed(t)
	original := WarehouseOperation{ID: newID(), BrandID: brand, DatasetID: "daily", BatchID: "stale-confirmation", State: "ACCEPTED"}
	if err := app.DB.Create(&original).Error; err != nil {
		t.Fatal(err)
	}
	first, stale := original, original
	if err := coreTransaction(app.DB, func(tx *gorm.DB) error {
		changed, err := persistWarehouseOutcome(tx, &first, "COMMITTED", "first-reference", "")
		if err == nil && !changed {
			t.Fatal("first confirmation did not commit")
		}
		return err
	}); err != nil {
		t.Fatal(err)
	}
	if err := coreTransaction(app.DB, func(tx *gorm.DB) error {
		changed, err := persistWarehouseOutcome(tx, &stale, "COMMITTED", "stale-reference", "")
		if err == nil && (changed || stale.State != "COMMITTED" || stale.ReadbackRef != "first-reference") {
			t.Fatalf("stale confirmation replaced the winning outcome: %v %+v", changed, stale)
		}
		return err
	}); err != nil {
		t.Fatal(err)
	}
}

type inspectingWarehouse struct {
	*SyntheticWarehouse
	app   *App
	Calls int
	Crash bool
	t     *testing.T
}

func (s *inspectingWarehouse) Write(id, dataset, brand, batch string, rows []map[string]any) error {
	s.Calls++
	var record WarehouseOperation
	if s.app.DB.First(&record, "id = ?", id).Error != nil || record.State != "ACCEPTED" {
		s.t.Fatal("acceptance not durable before external write")
	}
	if s.Crash {
		return errors.New("synthetic before-write failure")
	}
	return s.SyntheticWarehouse.Write(id, dataset, brand, batch, rows)
}
func TestWarehouseAcceptanceDurableAndNoRetryAfterFailure(t *testing.T) {
	a, bid, adapter := warehouseSeed(t)
	inspection := &inspectingWarehouse{SyntheticWarehouse: adapter, app: a, t: t, Crash: true}
	a.Warehouse = inspection
	body := warehouseBody(adapter, bid)
	one := mgRequest(t, a, "POST", "/warehouse/write-requests", "admin", "write", body, 202)
	two := mgRequest(t, a, "POST", "/warehouse/write-requests", "admin", "different", body, 202)
	if inspection.Calls != 1 || one["operation_id"] != two["operation_id"] || two["state"] != "UNKNOWN" {
		t.Fatal("unknown batch replay executed")
	}
}
func TestWarehouseWrongSchemaFloatAndAbsentAdapterRejected(t *testing.T) {
	a, bid, adapter := warehouseSeed(t)
	query := warehouseQueryBody(bid)
	query["filters"] = []any{map[string]any{"field": "SQL", "operator": "eq", "value": "DROP"}}
	mgWrite(t, a, "POST", "/warehouse/queries", query, 422)
	body := warehouseBody(adapter, bid)
	sha := adapter.RegisterData("data", bid, "daily", "task", []map[string]any{{"brand": bid, "amount": 1.1}})
	body["sha256"] = sha
	mgWrite(t, a, "POST", "/warehouse/write-requests", body, 422)
	a.Warehouse = nil
	mgWrite(t, a, "POST", "/warehouse/queries", warehouseQueryBody(bid), 503)
}

func TestWarehouseDatabaseErrorClassification(t *testing.T) {
	privateFault := errors.New("synthetic-private-driver-detail")
	for _, test := range []struct {
		name, table, method, path, code string
		injected                        error
		creates                         bool
		queryIndex, status              int
	}{
		{"query schema failure", "datasets", "POST", "/warehouse/queries", "DEPENDENCY_UNAVAILABLE", privateFault, false, 1, 503},
		{"query schema missing", "datasets", "POST", "/warehouse/queries", "DATASET_SCHEMA_UNSUPPORTED", nil, false, 0, 422},
		{"grant dataset failure", "datasets", "POST", "/warehouse/datasets/daily/grants", "DEPENDENCY_UNAVAILABLE", privateFault, false, 1, 503},
		{"grant dataset missing", "datasets", "POST", "/warehouse/datasets/daily/grants", "RESOURCE_NOT_FOUND", nil, false, 0, 404},
		{"grant employee failure", "employees", "POST", "/warehouse/datasets/daily/grants", "DEPENDENCY_UNAVAILABLE", privateFault, false, 3, 503},
		{"grant employee missing", "employees", "POST", "/warehouse/datasets/daily/grants", "RESOURCE_NOT_FOUND", nil, false, 0, 404},
		{"operation readback failure", "warehouse_operations", "GET", "/warehouse/write-requests/absent", "DEPENDENCY_UNAVAILABLE", privateFault, false, 1, 503},
		{"operation readback missing", "warehouse_operations", "GET", "/warehouse/write-requests/absent", "RESOURCE_NOT_FOUND", nil, false, 0, 404},
		{"write schema failure", "datasets", "POST", "/warehouse/write-requests", "DEPENDENCY_UNAVAILABLE", privateFault, false, 1, 503},
		{"write schema missing", "datasets", "POST", "/warehouse/write-requests", "DATASET_SCHEMA_UNSUPPORTED", nil, false, 0, 422},
		{"operation insert failure", "warehouse_operations", "POST", "/warehouse/write-requests", "DEPENDENCY_UNAVAILABLE", privateFault, true, 1, 503},
		{"operation duplicate", "warehouse_operations", "POST", "/warehouse/write-requests", "IDEMPOTENCY_CONFLICT", gorm.ErrDuplicatedKey, true, 1, 409},
		{"idempotency insert failure", "idempotency_records", "POST", "/warehouse/write-requests", "DEPENDENCY_UNAVAILABLE", privateFault, true, 1, 503},
		{"idempotency duplicate", "idempotency_records", "POST", "/warehouse/write-requests", "IDEMPOTENCY_CONFLICT", gorm.ErrDuplicatedKey, true, 1, 409},
		{"dataset registration failure", "datasets", "POST", "/warehouse/datasets", "DEPENDENCY_UNAVAILABLE", privateFault, true, 1, 503},
	} {
		t.Run(test.name, func(t *testing.T) {
			app, brand, adapter := warehouseSeed(t)
			var body any
			path := test.path
			switch test.path {
			case "/warehouse/queries":
				body = warehouseQueryBody(brand)
			case "/warehouse/write-requests":
				body = warehouseBody(adapter, brand)
			case "/warehouse/datasets/daily/grants":
				body = map[string]any{"employee_id": "user", "can_read": true}
			case "/warehouse/datasets":
				body = map[string]any{"dataset_id": "other", "schema_version": "1", "brand_field": "brand", "fields": map[string]FieldSpec{"brand": {Type: "string"}}}
			}
			switch test.name {
			case "query schema missing":
				body.(map[string]any)["dataset_id"] = "absent"
			case "grant dataset missing":
				path = "/warehouse/datasets/absent/grants"
			case "grant employee missing":
				body.(map[string]any)["employee_id"] = "absent"
			case "write schema missing":
				if err := app.DB.Delete(&Dataset{}, "id = ?", "daily").Error; err != nil {
					t.Fatal(err)
				}
			}
			persistedCounts := func() [4]int64 {
				t.Helper()
				var counts [4]int64
				for i, model := range []any{&WarehouseOperation{}, &IdempotencyRecord{}, &AuditEvent{}, &DatasetGrant{}} {
					if err := app.DB.Model(model).Count(&counts[i]).Error; err != nil {
						t.Fatal(err)
					}
				}
				return counts
			}
			before := persistedCounts()
			calls := 0
			inject := func(tx *gorm.DB) {
				if tx.Statement.Table == test.table {
					calls++
					if calls == test.queryIndex {
						tx.AddError(test.injected)
					}
				}
			}
			const callback = "test:warehouse_database_failure"
			var registerErr error
			if test.creates {
				registerErr = app.DB.Callback().Create().Before("gorm:create").Register(callback, inject)
			} else if test.injected != nil {
				registerErr = app.DB.Callback().Query().Before("gorm:query").Register(callback, inject)
			}
			if registerErr != nil {
				t.Fatal(registerErr)
			}
			result := mgRequest(t, app, test.method, path, "admin", "fault", body, test.status)
			if calls != test.queryIndex {
				t.Fatalf("expected the selected DB operation to execute, got %d calls", calls)
			}
			response, ok := result["error"].(map[string]any)
			if !ok || response["code"] != test.code || response["message"] != test.code || response["outcome"] != "NOT_APPLIED" {
				t.Fatalf("unexpected error envelope: %v", result)
			}
			if len(adapter.writes) != 0 || before != persistedCounts() {
				t.Fatal("failed warehouse request persisted business state or reached the adapter write")
			}
		})
	}
}

func TestWarehouseDatasetRegistrationActualDuplicateRemainsConflict(t *testing.T) {
	app, _, _ := warehouseSeed(t)
	response := mgWrite(t, app, "POST", "/warehouse/datasets", map[string]any{
		"dataset_id": "daily", "schema_version": "1", "brand_field": "brand",
		"fields": map[string]FieldSpec{"brand": {Type: "string"}},
	}, 409)
	if response["error"].(map[string]any)["code"] != "DATASET_ALREADY_REGISTERED" {
		t.Fatalf("unexpected duplicate error: %v", response)
	}
}
