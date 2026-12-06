package core

import "testing"

func TestEmployeeTaskDetailPG(t *testing.T) {
	a, db := localOutcomePostgres(t)
	if err := db.AutoMigrate(&Brand{}, &BrandApplication{}, &BrandMembership{}, &ModuleMembership{}, &Grant{}, &Application{}, &Execution{}, &OperationReceipt{}); err != nil {
		t.Fatal(err)
	}
	receipt := receiptReadSeed(t, a, 2, "user", receiptCommitted, now())
	receiptReadInsert(t, db, &Brand{ID: "b", Name: "test", Status: "ACTIVE", Epoch: 1}, &Application{ID: "app", ModuleID: "P1", Active: true, Actions: []string{"view"}}, &BrandApplication{BrandID: "b", ApplicationID: "app", Active: true}, &BrandMembership{EmployeeID: "user", BrandID: "b", Confirmed: true, Active: true, Epoch: 1}, &ModuleMembership{EmployeeID: "user", BrandID: "b", ModuleID: "P1", Confirmed: true, Active: true, Epoch: 1}, &Grant{ID: "g", EmployeeID: "user", BrandID: "b", ModuleID: "P1", ApplicationID: "app", Status: "ACTIVE", Actions: []string{"view"}, StartsAt: syntheticGrantStart(), Epoch: 1}, &Execution{ID: "ex", EmployeeID: "user", BrandID: "b", SourceApplication: "ops-p1-data", State: "EXECUTION_COMPLETED", Envelope: map[string]any{"application_id": "app", "task_id": "task", "secret": "hidden"}, ResultRef: "private-path", ErrorCode: "private-error", CreatedAt: now(), ExpiresAt: now()}, &receipt)
	const path = "/me/platform-tasks/ex"
	read := func() map[string]any { return mgRequest(t, a, "GET", path, "user", "", nil, 200) }
	exec := func(q string, args ...any) {
		t.Helper()
		if err := db.Exec(q, args...).Error; err != nil {
			t.Fatal(err)
		}
	}
	check := func(state, source string, ref any) {
		t.Helper()
		v := read()
		if len(v) != 12 || v["business_state"] != state || v["source_state"] != source || v["evidence_ref"] != ref || v["state"] != "EXECUTION_COMPLETED" {
			t.Fatal(v)
		}
	}
	if v := read(); v["error_code"] != nil || v["receipt"] != nil {
		t.Fatal(v)
	}
	check("UNKNOWN", "NOT_CONNECTED", nil)
	mgRequest(t, a, "GET", path, "admin", "", nil, 404)
	mgRequest(t, a, "GET", path, "", "", nil, 401)
	a.Config.EmployeeTaskEvidenceView = true
	check("UNKNOWN", "UNAVAILABLE", nil)
	exec("CREATE TABLE synthetic_task_evidence(employee_id TEXT,brand_id TEXT,module_id TEXT,application_id TEXT,execution_id TEXT,task_id TEXT,business_state TEXT,evidence_ref TEXT,operation_id TEXT)")
	exec("CREATE VIEW public.ops_employee_task_evidence AS SELECT * FROM synthetic_task_evidence")
	exec("INSERT INTO synthetic_task_evidence VALUES ('admin','b','P1','app','ex','task','COMPLETED','other',NULL),('user','b','P1','app','ex','other','FAILED','other',NULL)")
	check("UNKNOWN", "NOT_CONNECTED", nil)
	exec("INSERT INTO synthetic_task_evidence VALUES ('user','b','P1','app','ex','task','FAILED','public-id',?)", receipt.OperationID)
	check("FAILED", "AVAILABLE", "public-id")
	if v := read(); v["receipt"] != nil {
		t.Fatal(v)
	}
	a.Config.OperationReceipts = true
	if r := read()["receipt"].(map[string]any); r["operation_id"] != receipt.OperationID || r["state"] != receiptCommitted || len(r) != 2 {
		t.Fatal(r)
	}
	exec("UPDATE operation_receipts SET employee_id='admin'")
	if v := read(); v["receipt"] != nil {
		t.Fatal(v)
	}
	exec("UPDATE executions SET error_code='LEASE_EXPIRED'")
	if v := read(); v["error_code"] != "LEASE_EXPIRED" {
		t.Fatal(v)
	}
	exec("UPDATE synthetic_task_evidence SET evidence_ref='private/path' WHERE employee_id='user' AND task_id='task'")
	check("UNKNOWN", "UNAVAILABLE", nil)
	exec("UPDATE synthetic_task_evidence SET evidence_ref='restored'")
	exec("INSERT INTO synthetic_task_evidence SELECT * FROM synthetic_task_evidence WHERE employee_id='user' AND task_id='task'")
	check("UNKNOWN", "UNAVAILABLE", nil)
	exec("UPDATE grants SET status='REVOKED'")
	mgRequest(t, a, "GET", path, "user", "", nil, 404)
}
