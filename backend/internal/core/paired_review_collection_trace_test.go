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
	row := reviewCollectionRow(t, a, "11111111111111111111111111111111", "trace-task", "user")
	scope := workspaceScope{service: a.Config.SharedWorkload.ServiceID, module: "P4", app: "p4-paired-review", brand: "11111111111111111111111111111111"}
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

func TestOwnerReviewCollectionTraceOnlyAdminDetailAndExactOnlineLinks(t *testing.T) {
	a, scope, row, eid := reviewTraceFixture(t)
	reviewTraceAssert(t, pairedReviewCollectionTrace(a.DB, scope, row), "operation_receipts", "NOT_CONNECTED", 0, false)
	for n, state := range []string{receiptPending, receiptUnknown, receiptNotApplied} {
		reviewTraceReceipt(t, a, row.EmployeeID, eid, "execution.display-name.update", state, n+1)
	}
	reviewTraceReceipt(t, a, "admin", eid, "execution.display-name.update", receiptPending, 10)
	reviewTraceReceipt(t, a, row.EmployeeID, "another-execution", "execution.display-name.update", receiptPending, 11)
	first := reviewTraceAudit(t, a, scope, row.TaskID, eid, row.EmployeeID, "ops-core", 1)
	second := reviewTraceAudit(t, a, scope, row.TaskID, eid, row.EmployeeID, "ops-p4-review", 2)
	reviewTraceAudit(t, a, scope, row.TaskID, eid, "admin", "ops-core", 3)
	other := scope
	other.brand = "22222222222222222222222222222222"
	reviewTraceAudit(t, a, other, row.TaskID, eid, row.EmployeeID, "ops-core", 4)
	trace := pairedReviewCollectionTrace(a.DB, scope, row)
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
	mgRequest(t, a, "GET", reviewCollectionPath(true, "22222222222222222222222222222222", row.TaskID), "admin", "", nil, 404)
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

func TestOwnerReviewCollectionTraceCommittedReferencesAndTaskFiles(t *testing.T) {
	a, scope, row, eid := reviewTraceFixture(t)
	receipt := reviewTraceReceipt(t, a, row.EmployeeID, eid, "execution.display-name.update", receiptCommitted, 1)
	rev := int64(2)
	refType, resultID := "execution-display-name", eid
	patch := map[string]any{"result_type": refType, "result_id": resultID, "result_employee_id": row.EmployeeID, "result_brand_id": scope.brand, "result_module_id": scope.module, "result_application_id": scope.app, "result_revision": rev}
	if err := a.DB.Model(&receipt).Updates(patch).Error; err != nil {
		t.Fatal(err)
	}
	reviewTraceAssert(t, pairedReviewCollectionTrace(a.DB, scope, row), "operation_receipts", "AVAILABLE", 1, false)
	if err := a.DB.Model(&receipt).Update("result_brand_id", "22222222222222222222222222222222").Error; err != nil {
		t.Fatal(err)
	}
	reviewTraceAssert(t, pairedReviewCollectionTrace(a.DB, scope, row), "operation_receipts", "UNAVAILABLE", 0, false)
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
	reviewTraceAssert(t, pairedReviewCollectionTrace(a.DB, scope, row), "operation_receipts", "AVAILABLE", 2, false)
	if err := a.DB.Model(&file).Update("created_by", "admin").Error; err != nil {
		t.Fatal(err)
	}
	reviewTraceAssert(t, pairedReviewCollectionTrace(a.DB, scope, row), "operation_receipts", "AVAILABLE", 1, false)
}

func TestOwnerReviewCollectionTraceReadsRealProtectedNameWriteWithoutReceiptBody(t *testing.T) {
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
	trace := pairedReviewCollectionTrace(a.DB, scope, row)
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

func TestOwnerReviewCollectionTraceNotificationAndReplayScopeIntegrity(t *testing.T) {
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
	reviewTraceAssert(t, pairedReviewCollectionTrace(a.DB, scope, row), "operation_receipts", "AVAILABLE", 1, false)
	if err := a.DB.Model(&notification).Update("employee_id", "admin").Error; err != nil {
		t.Fatal(err)
	}
	reviewTraceAssert(t, pairedReviewCollectionTrace(a.DB, scope, row), "operation_receipts", "UNAVAILABLE", 0, false)
	if err := a.DB.Model(&OperationReplayKey{}).Where("operation_id_hash = ?", receipt.OperationIDHash).Update("scope_hash", textHash("another-scope")).Error; err != nil {
		t.Fatal(err)
	}
	reviewTraceAssert(t, pairedReviewCollectionTrace(a.DB, scope, row), "operation_receipts", "NOT_CONNECTED", 0, false)
}

func TestOwnerReviewCollectionTraceArchiveAndMalformedSourcesStayHonest(t *testing.T) {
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
			reviewTraceAssert(t, pairedReviewCollectionTrace(a.DB, scope, row), kind, state, 0, false)
		})
	}
}

func TestOwnerReviewCollectionTraceBoundedStableAndPersistent(t *testing.T) {
	a, scope, row, eid := reviewTraceFixture(t)
	for n := 3; n <= 24; n++ {
		reviewTraceReceipt(t, a, row.EmployeeID, eid, "execution.display-name.update", receiptPending, n)
		reviewTraceAudit(t, a, scope, row.TaskID, eid, row.EmployeeID, "ops-core", n)
	}
	before := pairedReviewCollectionTrace(a.DB, scope, row)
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
	if got := pairedReviewCollectionTrace(second, scope, row); string(mustJSON(got)) != string(mustJSON(before)) {
		t.Fatal("fresh DB connection changed persisted trace", got)
	}
	if err := second.Model(&serviceTaskBinding{}).Where("id = ?", bindingID(scope.service, row.TaskID)).Update("employee_id", "admin").Error; err != nil {
		t.Fatal(err)
	}
	reviewTraceAssert(t, pairedReviewCollectionTrace(second, scope, row), "operation_receipts", "UNAVAILABLE", 0, false)
}

func TestOwnerReviewCollectionTraceAuditScopeAndEmployeeName(t *testing.T) {
	a, scope, row, eid := reviewTraceFixture(t)
	event := reviewTraceAudit(t, a, scope, row.TaskID, eid, row.EmployeeID, "ops-core", 1)
	// Existing automation writers omit application_id; the trusted execution
	// still proves it. A nonempty conflicting application must never qualify.
	if err := a.DB.Model(&event).Update("application_id", "").Error; err != nil {
		t.Fatal(err)
	}
	reviewTraceAssert(t, pairedReviewCollectionTrace(a.DB, scope, row), "audit_events", "AVAILABLE", 1, false)
	if err := a.DB.Model(&event).Update("application_id", "another-app").Error; err != nil {
		t.Fatal(err)
	}
	reviewTraceAssert(t, pairedReviewCollectionTrace(a.DB, scope, row), "audit_events", "NOT_CONNECTED", 0, false)
	if err := a.DB.Model(&event).Updates(map[string]any{"application_id": scope.app, "source": "another-service"}).Error; err != nil {
		t.Fatal(err)
	}
	reviewTraceAssert(t, pairedReviewCollectionTrace(a.DB, scope, row), "audit_events", "NOT_CONNECTED", 0, false)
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

func TestOwnerReviewCollectionTraceFileAuditUsesCurrentWriter(t *testing.T) {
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
				file.BrandID = "22222222222222222222222222222222"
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
			trace := pairedReviewCollectionTrace(a.DB, scope, row)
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

func TestOwnerReviewCollectionTraceCompletedWriterShapes(t *testing.T) {
	for _, mismatch := range []string{"none", "owner", "brand", "application", "execution", "task"} {
		t.Run(mismatch, func(t *testing.T) {
			a, scope, row, eid := reviewTraceFixture(t)
			actor, brand, app, task, execution := row.EmployeeID, scope.brand, scope.app, row.TaskID, eid
			switch mismatch {
			case "owner":
				actor = "admin"
			case "brand":
				brand = "22222222222222222222222222222222"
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
			trace := pairedReviewCollectionTrace(a.DB, scope, row)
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

func TestOwnerReviewCollectionTraceDownloadUsesExactFileScope(t *testing.T) {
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
					file.BrandID = "22222222222222222222222222222222"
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
				trace := pairedReviewCollectionTrace(a.DB, scope, row)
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
