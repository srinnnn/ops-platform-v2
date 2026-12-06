package core

import (
	"encoding/json"
	"errors"
	"testing"
)

func TestRapidoStandardRequiresTheCommittedInputOfThisTask(t *testing.T) {
	db := testApp(t).DB
	if err := MigrateTaskBindings(db); err != nil {
		t.Fatal(err)
	}
	if err := MigrateTaskWorkspaces(db); err != nil {
		t.Fatal(err)
	}
	s := SharedTaskScope{BrandID: "rapido-test", ModuleID: "P4", ApplicationID: "rapido-test-app", TaskID: "collection-1"}
	access := serviceArchiveAccess{scope: s, principal: Principal{Kind: "service", EmployeeID: "owner", Subject: "worker"}, receiptScope: "test-receipts"}
	scope := workspaceScope{service: "worker", module: s.ModuleID, app: s.ApplicationID, brand: s.BrandID}
	const operation = "synthetic-standard"
	sum := textHash("fixture")
	file := map[string]string{"object_id": "original", "operation_id": operation, "file_id": "fixture-file", "role": "frozen_plan_source", "name": "rapido-standard.json", "sha256": sum}
	inputs := map[string]any{"state": "VERIFIED", "files": []any{file}}
	task := map[string]string{"tool": "rapido", "standard_sha256": sum}
	doc := map[string]any{"task": task, "archive": map[string]any{"inputs": inputs}}
	marshal := func(value any) string {
		data, err := json.Marshal(value)
		if err != nil {
			t.Fatal(err)
		}
		return string(data)
	}
	row := serviceTaskWorkspace{TaskKey: scope.key("task", s.TaskID), OwnerKey: "fixture", EmployeeID: "owner", Payload: workspaceJSON(marshal(doc)), Summary: "{}"}
	if err := db.Create(&row).Error; err != nil {
		t.Fatal(err)
	}
	receipt := serviceArchiveReceipt{serviceArchiveInput: serviceArchiveInput{Scope: s, Role: "original", Filename: file["name"], SHA256: sum, Size: 7}, FileID: file["file_id"]}
	key := digest([]any{access.principal.Kind, access.principal.Subject, access.receiptScope, operation})
	if err := db.Create(&IdempotencyRecord{KeyHash: key, RequestHash: digest(receipt.serviceArchiveInput), Response: marshal(receipt), Owner: newID()}).Error; err != nil {
		t.Fatal(err)
	}
	if err := authorizeRapidoStandard(db, access, operation); err != nil {
		t.Fatal(err)
	}
	denied := func(a serviceArchiveAccess, op string) {
		t.Helper()
		var failure *APIError
		if err := authorizeRapidoStandard(db, a, op); !errors.As(err, &failure) || failure.Code != "ARCHIVE_RECEIPT_NOT_FOUND" {
			t.Fatalf("unexpected rejection for %s: %v", op, err)
		}
	}
	other := access
	other.principal.EmployeeID = "another-employee"
	denied(other, operation)
	other = access
	other.scope.TaskID = "other-task"
	denied(other, operation)
	denied(access, "unknown-operation")
	for _, change := range []struct {
		field      map[string]string
		key, value string
	}{
		{task, "tool", "other"}, {task, "standard_sha256", textHash("changed")},
		{file, "file_id", "not-the-file-on-receipt"}, {file, "role", "result"},
		{file, "name", "other.json"}, {file, "sha256", textHash("changed")},
	} {
		saved := change.field[change.key]
		change.field[change.key] = change.value
		if err := db.Model(&row).Update("payload", workspaceJSON(marshal(doc))).Error; err != nil {
			t.Fatal(err)
		}
		denied(access, operation)
		change.field[change.key] = saved
	}
	inputs["state"] = "PENDING"
	if err := db.Model(&row).Update("payload", workspaceJSON(marshal(doc))).Error; err != nil {
		t.Fatal(err)
	}
	denied(access, operation)
}
