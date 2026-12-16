package core

import (
	"encoding/json"
	"fmt"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func reviewTraceFixture(t *testing.T) (*App, workspaceScope, serviceTaskWorkspace, string) {
	t.Helper()
	a := reviewCollectionFixture(t)
	row := reviewCollectionRow(t, a, anfToolkitBrand, "trace-task", "user")
	scope := workspaceScope{service: a.Config.SharedWorkload.ServiceID, module: "P4", app: anfHcoToolkitApp, brand: anfToolkitBrand}
	eid := "trace-execution"
	ex := Execution{ID: eid, EmployeeID: row.EmployeeID, BrandID: scope.brand, Kind: "EMPLOYEE_AGENT", SourceApplication: "ops-p4-review", Envelope: map[string]any{"application_id": scope.app, "task_id": row.TaskID}, CreatedAt: now()}
	if err := a.DB.Create(&ex).Error; err != nil {
		t.Fatal(err)
	}
	if err := a.DB.Model(&serviceTaskBinding{}).Where("id = ?", bindingID(scope.service, row.TaskID)).Update("execution_id", eid).Error; err != nil {
		t.Fatal(err)
	}
	return a, scope, row, eid
}

func reviewTraceReceipt(t *testing.T, a *App, employee, eid, kind, state string, n int) OperationReceipt {
	t.Helper()
	id := fmt.Sprintf("00000000-0000-4000-8000-%012d", n)
	route := receiptRoute{}
	for _, candidate := range receiptRoutes {
		if candidate.operationType == kind {
			route = candidate
			break
		}
	}
	legacy := textHash(route.scope + ":" + eid)
	receipt := OperationReceipt{OperationID: id, OperationIDHash: receiptOperationHash(id), EmployeeID: employee, OperationType: kind, State: state, Generation: 1, AcknowledgementState: receiptUnacknowledged, CreatedAt: now().Add(time.Duration(n) * time.Second), UpdatedAt: now()}
	replay := OperationReplayKey{OperationIDHash: receipt.OperationIDHash, IdempotencyKeyHash: textHash(id), EmployeeID: employee, OperationType: kind, LegacyScopeHash: &legacy, ScopeHash: textHash(string(appendReceiptJCS(nil, []string{eid}))), DigestVersion: 1}
	for _, record := range []any{&receipt, &replay} {
		if err := a.DB.Create(record).Error; err != nil {
			t.Fatal(err)
		}
	}
	return receipt
}

func reviewTraceAudit(t *testing.T, a *App, scope workspaceScope, task, eid, actor, source string, n int) AuditEvent {
	t.Helper()
	details := map[string]any{"execution_id": eid, "task_id": task, "token": "private-do-not-return"}
	event := AuditEvent{ID: fmt.Sprintf("audit-%03d", n), EventID: "same-original-id", Source: source, ActorID: actor, BrandID: scope.brand, ApplicationID: scope.app, Action: "automation.execution.event", Status: "success", Details: details, ContentHash: digest(details), OccurredAt: now().Add(time.Duration(n) * time.Second), ReceivedAt: now()}
	// The source/event unique index remains real; only two explicitly different
	// sources may share the original EventID in the dedicated test below.
	if n > 2 {
		event.EventID = fmt.Sprintf("original-%03d", n)
	}
	if err := a.DB.Create(&event).Error; err != nil {
		t.Fatal(err)
	}
	return event
}

func reviewTraceAssert(t *testing.T, trace map[string]any, kind, state string, count int, truncated bool) []map[string]any {
	t.Helper()
	if trace["coverage"] != "CONFIRMED_ONLINE_LINKS_ONLY" {
		t.Fatal(trace)
	}
	part := trace[kind].(map[string]any)
	items := part["items"].([]map[string]any)
	if part["source_state"] != state || len(items) != count || part["truncated"] != truncated {
		t.Fatal(part)
	}
	return items
}

func TestAFReviewCollectionTraceOnlyAdminDetailAndExactOnlineLinks(t *testing.T) {
	a, scope, row, eid := reviewTraceFixture(t)
	reviewTraceAssert(t, afReviewCollectionTrace(a.DB, scope, row), "operation_receipts", "NOT_CONNECTED", 0, false)
	for n, state := range []string{receiptPending, receiptUnknown, receiptNotApplied} {
		reviewTraceReceipt(t, a, row.EmployeeID, eid, "execution.display-name.update", state, n+1)
	}
	reviewTraceReceipt(t, a, "admin", eid, "execution.display-name.update", receiptPending, 10)
	reviewTraceReceipt(t, a, row.EmployeeID, "another-execution", "execution.display-name.update", receiptPending, 11)
	first := reviewTraceAudit(t, a, scope, row.TaskID, eid, row.EmployeeID, "ops-core", 1)
	second := reviewTraceAudit(t, a, scope, row.TaskID, eid, row.EmployeeID, "ops-p4-review", 2)
	reviewTraceAudit(t, a, scope, row.TaskID, eid, "admin", "ops-core", 3)
	other := scope
	other.brand = hcoToolkitBrand
	reviewTraceAudit(t, a, other, row.TaskID, eid, row.EmployeeID, "ops-core", 4)
	trace := afReviewCollectionTrace(a.DB, scope, row)
	reviewTraceAssert(t, trace, "operation_receipts", "AVAILABLE", 3, false)
	items := reviewTraceAssert(t, trace, "audit_events", "AVAILABLE", 2, false)
	if items[0]["event_id"] != second.ID || items[1]["event_id"] != first.ID {
		t.Fatal("globally unique original primary keys required", items)
	}
	encoded, _ := json.Marshal(trace)
	for _, private := range []string{"private-do-not-return", "details", "employee_id", "result_id", "same-original-id", "token"} {
		if strings.Contains(string(encoded), private) {
			t.Fatal("private audit or receipt data escaped", string(encoded))
		}
	}
	path := reviewCollectionPath(true, scope.brand, row.TaskID)
	mgRequest(t, a, "GET", path, "user", "", nil, 403)
	mgRequest(t, a, "GET", reviewCollectionPath(true, hcoToolkitBrand, row.TaskID), "admin", "", nil, 404)
	admin := mgRequest(t, a, "GET", path, "admin", "", nil, 200)
	if admin["trace"] == nil || admin["employee_name"] != "合成员工" {
		t.Fatal(admin)
	}
	me := mgRequest(t, a, "GET", reviewCollectionPath(false, scope.brand, row.TaskID), "user", "", nil, 200)
	if me["trace"] != nil || me["employee_name"] != nil {
		t.Fatal("employee projection was expanded", me)
	}
	listed := mrItems(t, mgRequest(t, a, "GET", reviewCollectionPath(true, scope.brand, ""), "admin", "", nil, 200))
	if len(listed) != 1 || listed[0]["trace"] != nil || listed[0]["employee_name"] != nil {
		t.Fatal("list must not query or expose detail trace", listed)
	}
}

func TestAFReviewCollectionTraceCommittedReferencesAndTaskFiles(t *testing.T) {
	a, scope, row, eid := reviewTraceFixture(t)
	receipt := reviewTraceReceipt(t, a, row.EmployeeID, eid, "execution.display-name.update", receiptCommitted, 1)
	rev := int64(2)
	refType, resultID := "execution-display-name", eid
	patch := map[string]any{"result_type": refType, "result_id": resultID, "result_employee_id": row.EmployeeID, "result_brand_id": scope.brand, "result_module_id": scope.module, "result_application_id": scope.app, "result_revision": rev}
	if err := a.DB.Model(&receipt).Updates(patch).Error; err != nil {
		t.Fatal(err)
	}
	reviewTraceAssert(t, afReviewCollectionTrace(a.DB, scope, row), "operation_receipts", "AVAILABLE", 1, false)
	if err := a.DB.Model(&receipt).Update("result_brand_id", hcoToolkitBrand).Error; err != nil {
		t.Fatal(err)
	}
	reviewTraceAssert(t, afReviewCollectionTrace(a.DB, scope, row), "operation_receipts", "UNAVAILABLE", 0, false)
	if err := a.DB.Model(&receipt).Update("result_brand_id", scope.brand).Error; err != nil {
		t.Fatal(err)
	}
	file := FileRecord{ID: "trace-original", BrandID: scope.brand, ModuleID: scope.module, ApplicationID: scope.app, TaskID: row.TaskID, CreatedBy: row.EmployeeID, StorageKey: "never-return-key", OriginalName: "private.xlsx", Version: 1, CreatedAt: now()}
	if err := a.DB.Create(&file).Error; err != nil {
		t.Fatal(err)
	}
	fileReceipt := reviewTraceReceipt(t, a, row.EmployeeID, "", "file.upload", receiptCommitted, 2)
	if err := a.DB.Model(&fileReceipt).Updates(map[string]any{"result_type": "file", "result_id": file.ID, "result_brand_id": scope.brand, "result_module_id": scope.module, "result_application_id": scope.app, "result_revision": 1}).Error; err != nil {
		t.Fatal(err)
	}
	reviewTraceAssert(t, afReviewCollectionTrace(a.DB, scope, row), "operation_receipts", "AVAILABLE", 2, false)
	if err := a.DB.Model(&file).Update("created_by", "admin").Error; err != nil {
		t.Fatal(err)
	}
	reviewTraceAssert(t, afReviewCollectionTrace(a.DB, scope, row), "operation_receipts", "AVAILABLE", 1, false)
}

func TestAFReviewCollectionTraceReadsRealProtectedNameWriteWithoutReceiptBody(t *testing.T) {
	a, scope, row, eid := reviewTraceFixture(t)
	if err := MigrateExecutionDisplayNames(a.DB); err != nil {
		t.Fatal(err)
	}
	if err := a.DB.Model(&Grant{}).Where("employee_id = ? AND brand_id = ?", row.EmployeeID, scope.brand).Update("actions", `["view","execute"]`).Error; err != nil {
		t.Fatal(err)
	}
	a.Config.OperationReceipts = true
	a.registerOperationReceiptReads()
	path := "/api/core/v1/me/executions/" + eid + "/display-name"
	requireReceiptHTTP(t, receiptHTTP(a, "PUT", path, "user", testReceiptID, testReceiptKey, `{"display_name":"合成复查任务"}`), 200, "合成复查任务")
	trace := afReviewCollectionTrace(a.DB, scope, row)
	items := reviewTraceAssert(t, trace, "operation_receipts", "AVAILABLE", 1, false)
	if items[0]["operation_id"] != testReceiptID || items[0]["state"] != receiptCommitted || items[0]["acknowledgement_state"] != receiptUnacknowledged {
		t.Fatal(items)
	}
	// This projection does not grant another employee's full receipt reader.
	requireReceiptHTTP(t, receiptHTTP(a, "GET", "/api/core/v1/operations/"+testReceiptID, "admin", "", "", ""), 404, "RESOURCE_NOT_FOUND")
	if raw := string(mustJSON(trace)); strings.Contains(raw, "合成复查任务") || strings.Contains(raw, "result_ref") || strings.Contains(raw, "readback") {
		t.Fatal("metadata projection expanded into receipt body", raw)
	}
}

func TestAFReviewCollectionTraceNotificationAndReplayScopeIntegrity(t *testing.T) {
	a, scope, row, eid := reviewTraceFixture(t)
	if err := MigrateTaskNotifications(a.DB); err != nil {
		t.Fatal(err)
	}
	notification := TaskNotification{ID: "trace-notification", ExecutionID: eid, EmployeeID: row.EmployeeID, Revision: 1, Status: "PENDING", UpdatedAt: now()}
	if err := a.DB.Create(&notification).Error; err != nil {
		t.Fatal(err)
	}
	receipt := reviewTraceReceipt(t, a, row.EmployeeID, eid, "task-notification.create", receiptCommitted, 1)
	if err := a.DB.Model(&receipt).Updates(map[string]any{"result_type": "task-notification", "result_id": notification.ID, "result_employee_id": row.EmployeeID, "result_brand_id": scope.brand, "result_module_id": scope.module, "result_application_id": scope.app, "result_revision": 1}).Error; err != nil {
		t.Fatal(err)
	}
	reviewTraceAssert(t, afReviewCollectionTrace(a.DB, scope, row), "operation_receipts", "AVAILABLE", 1, false)
	if err := a.DB.Model(&notification).Update("employee_id", "admin").Error; err != nil {
		t.Fatal(err)
	}
	reviewTraceAssert(t, afReviewCollectionTrace(a.DB, scope, row), "operation_receipts", "UNAVAILABLE", 0, false)
	if err := a.DB.Model(&OperationReplayKey{}).Where("operation_id_hash = ?", receipt.OperationIDHash).Update("scope_hash", textHash("another-scope")).Error; err != nil {
		t.Fatal(err)
	}
	reviewTraceAssert(t, afReviewCollectionTrace(a.DB, scope, row), "operation_receipts", "NOT_CONNECTED", 0, false)
}

func TestAFReviewCollectionTraceArchiveAndMalformedSourcesStayHonest(t *testing.T) {
	for _, damage := range []string{"archive-only", "bad-operation-id", "bad-state", "bad-ack", "bad-audit-status", "conflicting-task", "malformed-audit-json", "missing-receipt-table"} {
		t.Run(damage, func(t *testing.T) {
			a, scope, row, eid := reviewTraceFixture(t)
			receipt := reviewTraceReceipt(t, a, row.EmployeeID, eid, "execution.display-name.update", receiptPending, 1)
			event := reviewTraceAudit(t, a, scope, row.TaskID, eid, row.EmployeeID, "ops-core", 1)
			kind, state := "operation_receipts", "UNAVAILABLE"
			var err error
			switch damage {
			case "archive-only":
				err = a.DB.Delete(&receipt).Error
				if err == nil {
					err = a.DB.Create(&OperationReceiptArchive{OperationIDHash: receipt.OperationIDHash, EmployeeID: row.EmployeeID, OperationType: receipt.OperationType, State: receiptNotApplied, CreatedAt: now(), AcknowledgedAt: now(), ArchivedAt: now()}).Error
				}
				state = "NOT_CONNECTED"
			case "bad-operation-id":
				err = a.DB.Model(&receipt).Update("operation_id", "private-not-an-operation-id").Error
			case "bad-state":
				err = a.DB.Model(&receipt).Update("state", "secret-state").Error
			case "bad-ack":
				err = a.DB.Model(&receipt).Update("acknowledgement_state", "secret-ack").Error
			case "bad-audit-status":
				kind = "audit_events"
				err = a.DB.Model(&event).Update("status", "private-status").Error
			case "conflicting-task":
				kind = "audit_events"
				err = a.DB.Model(&event).Update("details", `{"execution_id":"trace-execution","task_id":"another-task"}`).Error
			case "malformed-audit-json":
				kind = "audit_events"
				err = a.DB.Model(&event).Update("details", `{broken`).Error
			case "missing-receipt-table":
				err = a.DB.Migrator().DropTable(&OperationReceipt{})
			}
			if err != nil {
				t.Fatal(err)
			}
			reviewTraceAssert(t, afReviewCollectionTrace(a.DB, scope, row), kind, state, 0, false)
		})
	}
}

func TestAFReviewCollectionTraceBoundedStableAndPersistent(t *testing.T) {
	a, scope, row, eid := reviewTraceFixture(t)
	for n := 3; n <= 24; n++ {
		reviewTraceReceipt(t, a, row.EmployeeID, eid, "execution.display-name.update", receiptPending, n)
		reviewTraceAudit(t, a, scope, row.TaskID, eid, row.EmployeeID, "ops-core", n)
	}
	before := afReviewCollectionTrace(a.DB, scope, row)
	receipts := reviewTraceAssert(t, before, "operation_receipts", "AVAILABLE", 20, true)
	audits := reviewTraceAssert(t, before, "audit_events", "AVAILABLE", 20, true)
	if receipts[0]["operation_id"] != "00000000-0000-4000-8000-000000000024" || audits[0]["event_id"] != "audit-024" {
		t.Fatal(before)
	}
	path := filepath.Join(t.TempDir(), "trace.sqlite")
	if err := a.DB.Exec("VACUUM INTO ?", path).Error; err != nil {
		t.Fatal(err)
	}
	config := a.Config
	config.DatabaseDSN = path
	config.SharedWorkload = nil // Open only a fresh DB pool, not fixture service config.
	second, err := OpenDB(config, &MemoryVault{})
	if err != nil {
		t.Fatal(err)
	}
	pool, _ := second.DB()
	defer pool.Close()
	if got := afReviewCollectionTrace(second, scope, row); string(mustJSON(got)) != string(mustJSON(before)) {
		t.Fatal("fresh DB connection changed persisted trace", got)
	}
	if err := second.Model(&serviceTaskBinding{}).Where("id = ?", bindingID(scope.service, row.TaskID)).Update("employee_id", "admin").Error; err != nil {
		t.Fatal(err)
	}
	reviewTraceAssert(t, afReviewCollectionTrace(second, scope, row), "operation_receipts", "UNAVAILABLE", 0, false)
}

func TestAFReviewCollectionTraceAuditScopeAndEmployeeName(t *testing.T) {
	a, scope, row, eid := reviewTraceFixture(t)
	event := reviewTraceAudit(t, a, scope, row.TaskID, eid, row.EmployeeID, "ops-core", 1)
	// Existing automation writers omit application_id; the trusted execution
	// still proves it. A nonempty conflicting application must never qualify.
	if err := a.DB.Model(&event).Update("application_id", "").Error; err != nil {
		t.Fatal(err)
	}
	reviewTraceAssert(t, afReviewCollectionTrace(a.DB, scope, row), "audit_events", "AVAILABLE", 1, false)
	if err := a.DB.Model(&event).Update("application_id", "another-app").Error; err != nil {
		t.Fatal(err)
	}
	reviewTraceAssert(t, afReviewCollectionTrace(a.DB, scope, row), "audit_events", "NOT_CONNECTED", 0, false)
	if err := a.DB.Model(&event).Updates(map[string]any{"application_id": scope.app, "source": "another-service"}).Error; err != nil {
		t.Fatal(err)
	}
	reviewTraceAssert(t, afReviewCollectionTrace(a.DB, scope, row), "audit_events", "NOT_CONNECTED", 0, false)
	for _, name := range []string{"", "含\n控制字符", strings.Repeat("长", 201)} {
		if err := a.DB.Model(&Employee{}).Where("id = ?", row.EmployeeID).Update("name", name).Error; err != nil {
			t.Fatal(err)
		}
		if got, err := reviewCollectionEmployeeName(a.DB, row.EmployeeID); err != nil || got != "" {
			t.Fatal("invalid name must be absent", got, err)
		}
	}
	if got, err := reviewCollectionEmployeeName(a.DB, "missing-employee"); err != nil || got != "" {
		t.Fatal("missing name must not be invented", got, err)
	}
}

func TestAFReviewCollectionTraceFileAuditUsesCurrentWriter(t *testing.T) {
	for _, mismatch := range []string{"none", "task", "owner", "brand", "module", "application", "unrelated-file", "audit-application"} {
		t.Run(mismatch, func(t *testing.T) {
			a, scope, row, _ := reviewTraceFixture(t)
			file := FileRecord{ID: "trace-upload-file", BrandID: scope.brand, ModuleID: scope.module, ApplicationID: scope.app, TaskID: row.TaskID, CreatedBy: row.EmployeeID, StorageKey: "private-storage-key", OriginalName: "private.xlsx", Version: 1, CreatedAt: now()}
			switch mismatch {
			case "task":
				file.TaskID = "other-task"
			case "owner":
				file.CreatedBy = "admin"
			case "brand":
				file.BrandID = hcoToolkitBrand
			case "module":
				file.ModuleID = "P1"
			case "application":
				file.ApplicationID = "other-application"
			}
			if err := a.DB.Create(&file).Error; err != nil {
				t.Fatal(err)
			}
			fileID, appID := file.ID, scope.app
			if mismatch == "unrelated-file" {
				fileID = "nonexistent-file"
			}
			if mismatch == "audit-application" {
				appID = "other-application"
			}
			// Match file_upload.go's actual writer: it does not record task_id or
			// execution_id. The FileRecord is the required authoritative link.
			if err := audit(a.DB, Principal{Kind: "employee", EmployeeID: row.EmployeeID}, "file.upload", scope.brand, appID, "success", map[string]any{"file_id": fileID, "sha256": strings.Repeat("a", 64)}); err != nil {
				t.Fatal(err)
			}
			trace := afReviewCollectionTrace(a.DB, scope, row)
			if mismatch == "none" {
				reviewTraceAssert(t, trace, "audit_events", "AVAILABLE", 1, false)
			} else {
				reviewTraceAssert(t, trace, "audit_events", "NOT_CONNECTED", 0, false)
			}
			for _, forbidden := range []string{"sha256", "private-storage-key", "private.xlsx"} {
				if strings.Contains(string(mustJSON(trace)), forbidden) {
					t.Fatal("file audit exposed private fields", trace)
				}
			}
		})
	}
}

func TestAFReviewCollectionTraceCompletedWriterShapes(t *testing.T) {
	for _, mismatch := range []string{"none", "owner", "brand", "application", "execution", "task"} {
		t.Run(mismatch, func(t *testing.T) {
			a, scope, row, eid := reviewTraceFixture(t)
			actor, brand, app, task, execution := row.EmployeeID, scope.brand, scope.app, row.TaskID, eid
			switch mismatch {
			case "owner":
				actor = "admin"
			case "brand":
				brand = hcoToolkitBrand
			case "application":
				app = "other-application"
			case "execution":
				execution = "other-execution"
			case "task":
				task = "other-task"
			}
			// Exact existing review_closures.go register/release writer shapes.
			for action, details := range map[string]map[string]any{
				"automation.review_closure.register": {"task_id": task, "execution_id": execution, "proof_sha256": "private-proof-sha"},
				"automation.review_closure.release":  {"execution_id": execution, "result_id": "private-result-id", "proof_sha256": "private-proof-sha"},
			} {
				if err := audit(a.DB, Principal{Kind: "service", EmployeeID: actor, SourceApplication: "ops-p4-review"}, action, brand, app, "success", details); err != nil {
					t.Fatal(err)
				}
			}
			trace := afReviewCollectionTrace(a.DB, scope, row)
			switch mismatch {
			case "none":
				reviewTraceAssert(t, trace, "audit_events", "AVAILABLE", 2, false)
			case "owner", "brand", "application":
				reviewTraceAssert(t, trace, "audit_events", "NOT_CONNECTED", 0, false)
			default:
				// A conflicting secondary linkage is damaged, not a valid empty
				// result; the exact-eid release remains scoped to this task.
				reviewTraceAssert(t, trace, "audit_events", "UNAVAILABLE", 0, false)
			}
			if raw := string(mustJSON(trace)); strings.Contains(raw, "proof_sha") || strings.Contains(raw, "private-result") {
				t.Fatal("closure proof escaped", raw)
			}
		})
	}
}

func TestAFReviewCollectionTraceDownloadUsesExactFileScope(t *testing.T) {
	for _, writer := range []string{"ordinary", "service"} {
		for _, mismatch := range []string{"none", "task", "owner", "brand", "module", "application", "unrelated-file"} {
			t.Run(writer+"/"+mismatch, func(t *testing.T) {
				a, scope, row, _ := reviewTraceFixture(t)
				file := FileRecord{ID: "download-file", TaskID: row.TaskID, CreatedBy: row.EmployeeID, BrandID: scope.brand, ModuleID: scope.module, ApplicationID: scope.app, OriginalName: "private-original.xlsx", StorageKey: "private-storage-key", Version: 1, CreatedAt: now()}
				switch mismatch {
				case "task":
					file.TaskID = "other-task"
				case "owner":
					file.CreatedBy = "admin"
				case "brand":
					file.BrandID = hcoToolkitBrand
				case "module":
					file.ModuleID = "P1"
				case "application":
					file.ApplicationID = "other-app"
				}
				if err := a.DB.Create(&file).Error; err != nil {
					t.Fatal(err)
				}
				fileID := file.ID
				if mismatch == "unrelated-file" {
					fileID = "another-file"
				}
				// files.go ordinary GET and service task-file GET use these
				// existing minimal shapes. Neither is a new audit producer.
				details := map[string]any{"file_id": fileID}
				principal := Principal{Kind: "employee", EmployeeID: row.EmployeeID}
				if writer == "service" {
					details["file_role"], details["service_id"], details["task_id"] = "original", "private-service-id", row.TaskID
					principal.Kind, principal.SourceApplication = "service", "ops-p4-review"
				}
				if err := audit(a.DB, principal, "file.download", scope.brand, scope.app, "success", details); err != nil {
					t.Fatal(err)
				}
				trace := afReviewCollectionTrace(a.DB, scope, row)
				if mismatch == "none" {
					reviewTraceAssert(t, trace, "audit_events", "AVAILABLE", 1, false)
				} else if writer == "service" {
					// An explicit task match with an invalid file relationship is
					// unavailable; it must not bypass the post-query file check.
					reviewTraceAssert(t, trace, "audit_events", "UNAVAILABLE", 0, false)
				} else {
					reviewTraceAssert(t, trace, "audit_events", "NOT_CONNECTED", 0, false)
				}
				for _, forbidden := range []string{"private-service-id", "private-storage-key", "private-original.xlsx", "file_role"} {
					if strings.Contains(string(mustJSON(trace)), forbidden) {
						t.Fatal("download details escaped", trace)
					}
				}
			})
		}
	}
}

func TestAFReviewCollectionTraceAssignmentAttribution(t *testing.T) {
	for _, bad := range []string{"", "missing-task", "missing-execution", "module", "employee", "category", "source", "application", "execution", "task", "unbound"} {
		t.Run("scope-"+bad, func(t *testing.T) {
			a, scope, row, eid := reviewTraceFixture(t)
			g := reviewSessionGrant{EmployeeID: row.EmployeeID, BrandID: scope.brand, ApplicationID: scope.app, TaskID: row.TaskID, ExecutionID: eid}
			p := Principal{Kind: "employee", EmployeeID: g.EmployeeID}
			for _, action := range []string{"automation.review_start.approve", "automation.review_start.poll", "automation.review_session.approve", "automation.review_session.redeem"} {
				if err := auditReviewGrant(a.DB, p, action, g); err != nil {
					t.Fatal(err)
				}
			}
			var ex Execution
			if err := a.DB.Take(&ex, "id = ?", eid).Error; err != nil {
				t.Fatal(err)
			}
			if err := auditExecution(a.DB, p, "automation.execution.claim", ex, "success", nil); err != nil {
				t.Fatal(err)
			}
			var event AuditEvent
			if err := a.DB.Take(&event, "action = ?", "automation.execution.claim").Error; err != nil {
				t.Fatal(err)
			}
			switch bad {
			case "":
				items := reviewTraceAssert(t, afReviewCollectionTrace(a.DB, scope, row), "audit_events", "AVAILABLE", 5, false)
				for _, item := range items {
					if len(item) != 4 || item["task_id"] != nil || item["employee_id"] != nil {
						t.Fatal("trace exposed internal fields")
					}
				}
				return
			case "missing-task":
				delete(event.Details, "task_id")
			case "missing-execution":
				delete(event.Details, "execution_id")
			case "module":
				event.Details["module_id"] = "P1"
			case "employee":
				event.Details["employee_id"] = "admin"
			case "category":
				event.Category = "BUSINESS"
			case "source":
				event.Source = "ops-p4-review"
			case "application":
				event.ApplicationID = ""
			case "execution":
				event.Details["execution_id"] = "other"
			case "task":
				event.Details["task_id"] = "other"
			case "unbound":
				if err := a.DB.Model(&serviceTaskBinding{}).Where("execution_id = ?", eid).Update("execution_id", "").Error; err != nil {
					t.Fatal(err)
				}
			}
			event.ContentHash = digest(event.Details)
			if err := a.DB.Save(&event).Error; err != nil {
				t.Fatal(err)
			}
			reviewTraceAssert(t, afReviewCollectionTrace(a.DB, scope, row), "audit_events", "UNAVAILABLE", 0, false)
		})
	}
}

func TestAFReviewCollectionTraceSystemEvents(t *testing.T) {
	for _, state := range []string{"DISPATCHED", "BLOCKED"} {
		t.Run(state, func(t *testing.T) {
			a, scope, row, eid := reviewTraceFixture(t)
			var ex Execution
			if err := a.DB.Take(&ex, "id = ?", eid).Error; err != nil {
				t.Fatal(err)
			}
			plan := reviewSchedule{ID: "trace-plan", EmployeeID: row.EmployeeID, BrandID: scope.brand, ApplicationID: scope.app, TaskID: row.TaskID, ExecutionID: eid, Status: state, DueAt: now()}
			if err := a.DB.Create(&plan).Error; err != nil {
				t.Fatal(err)
			}
			p := Principal{Kind: "system", Subject: "ops-core"}
			if err := auditScheduleChange(a.DB, p, plan, ex, "blocked"); err != nil {
				t.Fatal(err)
			}
			if err := auditExecution(a.DB, p, "automation.expiry", ex, "partial", nil); err != nil {
				t.Fatal(err)
			}
			// Unrelated events cannot push the valid receipts off the first page.
			for i := 0; i < reviewTraceLimit+1; i++ {
				other := ex
				other.EmployeeID = "other"
				if err := auditExecution(a.DB, p, "automation.expiry", other, "partial", nil); err != nil {
					t.Fatal(err)
				}
			}
			for _, fields := range []map[string]any{{"execution_id": eid}, {"execution_id": eid, "task_id": "other", "module_id": "P4", "employee_id": row.EmployeeID}, {"execution_id": "other", "task_id": row.TaskID, "module_id": "P4", "employee_id": row.EmployeeID}} {
				if err := audit(a.DB, p, "automation.expiry", scope.brand, scope.app, "partial", fields); err != nil {
					t.Fatal(err)
				}
			}
			items := reviewTraceAssert(t, afReviewCollectionTrace(a.DB, scope, row), "audit_events", "AVAILABLE", 2, false)
			for _, item := range items {
				if len(item) != 4 {
					t.Fatal("private system fields exposed")
				}
			}
			if err := a.DB.Model(&plan).Update("employee_id", "other").Error; err != nil {
				t.Fatal(err)
			}
			reviewTraceAssert(t, afReviewCollectionTrace(a.DB, scope, row), "audit_events", "UNAVAILABLE", 0, false)
		})
	}
}

func TestAFReviewCollectionTraceRecovery(t *testing.T) {
	for _, variant := range []string{"FAILED", "CANCELLED", "actor", "system-actor", "category", "kind", "proof", "revision", "state", "closure", "reason", "task", "execution", "source", "owner", "invalid-hash"} {
		t.Run(variant, func(t *testing.T) {
			a, scope, row, eid := reviewTraceFixture(t)
			proof := strings.Repeat("a", 64)
			p := Principal{Kind: "employee", EmployeeID: "admin"}
			changes := map[string]any{"state": "FAILED", "closure_state": "RECEIVED", "error_code": "REVIEW_INCOMPLETE", "recovery_ref": proof, "revision": 7}
			fields := map[string]any{"execution_id": eid, "proof_sha256": proof, "revision": 7, "suppressed": 1}
			want, n := "UNAVAILABLE", 0
			switch variant {
			case "FAILED", "CANCELLED":
				changes["state"] = variant
				want, n = "AVAILABLE", 1
			case "actor":
				p.EmployeeID = ""
			case "system-actor":
				p.EmployeeID = "ops-core"
			case "kind":
				changes["kind"] = "SERVER_WORKER"
			case "category":
				want = "NOT_CONNECTED"
			case "proof":
				fields["proof_sha256"] = strings.Repeat("b", 64)
			case "invalid-hash":
				fields["proof_sha256"] = "bad"
				changes["recovery_ref"] = "bad"
			case "revision":
				fields["revision"] = 6
			case "state":
				changes["state"] = "RUNNING"
			case "closure":
				changes["closure_state"] = "REVIEW_REQUIRED"
			case "reason":
				changes["error_code"] = "OTHER"
			case "task":
				fields["task_id"] = "other"
			case "owner":
				fields["employee_id"] = "other"
			case "execution":
				fields["execution_id"] = "other"
				want = "NOT_CONNECTED"
			case "source":
				p.SourceApplication = "ops-p4-review"
				want = "NOT_CONNECTED"
			}
			if err := a.DB.Model(&Execution{}).Where("id = ?", eid).Updates(changes).Error; err != nil {
				t.Fatal(err)
			}
			category := "MANAGEMENT"
			if variant == "category" {
				category = "BUSINESS"
			}
			if err := writeAudit(a.DB, category, p, "automation.review_recovery.release", scope.brand, scope.app, "success", fields); err != nil {
				t.Fatal(err)
			}
			items := reviewTraceAssert(t, afReviewCollectionTrace(a.DB, scope, row), "audit_events", want, n, false)
			if n == 1 && (len(items[0]) != 4 || items[0]["action"] != "automation.review_recovery.release" || strings.Contains(string(mustJSON(items)), proof) || strings.Contains(string(mustJSON(items)), "admin")) {
				t.Fatal("unexpected recovery projection")
			}
		})
	}
}

func TestAFReviewCollectionTraceRecoveryAfterDemotion(t *testing.T) {
	a, scope, row, eid := reviewTraceFixture(t)
	proof := strings.Repeat("c", 64)
	actor := Principal{Kind: "employee", EmployeeID: row.EmployeeID}
	path := reviewCollectionPath(true, scope.brand, row.TaskID)
	mrUpdate(t, a, &Employee{}, "id = ?", actor.EmployeeID, map[string]any{"superadmin": true})
	if err := requireAdmin(a.DB, actor); err != nil {
		t.Fatal(err)
	}
	mrUpdate(t, a, &Execution{}, "id = ?", eid, map[string]any{"state": "CANCELLED", "closure_state": "RECEIVED", "error_code": "REVIEW_INCOMPLETE", "recovery_ref": proof, "revision": 9})
	if err := audit(a.DB, actor, "automation.review_recovery.release", scope.brand, scope.app, "success", map[string]any{"execution_id": eid, "proof_sha256": proof, "revision": 9, "suppressed": 0}); err != nil {
		t.Fatal(err)
	}
	reviewTraceAudit(t, a, scope, row.TaskID, eid, actor.EmployeeID, "ops-core", 1)
	read := func() string {
		t.Helper()
		result := mgRequest(t, a, "GET", path, "admin", "", nil, 200)
		events := result["trace"].(map[string]any)["audit_events"].(map[string]any)
		if events["source_state"] != "AVAILABLE" || len(events["items"].([]any)) != 2 {
			t.Fatal(events)
		}
		return string(mustJSON(events))
	}
	before := read()
	mrUpdate(t, a, &Employee{}, "id = ?", actor.EmployeeID, map[string]any{"superadmin": false})
	if requireAdmin(a.DB, actor) == nil {
		t.Fatal("revoked administrator still authorized")
	}
	mgRequest(t, a, "GET", path, actor.EmployeeID, "", nil, 403)
	if read() != before {
		t.Fatal("actor demotion changed the historical audit trace")
	}
}
