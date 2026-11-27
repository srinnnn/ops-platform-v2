package core

import (
	"errors"
	"strings"
	"testing"

	"gorm.io/gorm"
)

func dropOperationReceiptSchema(t *testing.T, db *gorm.DB) {
	t.Helper()
	dropAuditDashboardSchema(t, db)
	if err := db.Migrator().DropTable(&UACDomainAccount{}); err != nil {
		t.Fatal(err)
	}
	if err := db.Migrator().DropTable(operationReceiptModels()...); err != nil {
		t.Fatal(err)
	}
	if err := db.Delete(&SchemaMigration{}, "version IN ?", []string{receiptSchemaVersion, uacDomainAccountSchemaVersion}).Error; err != nil {
		t.Fatal(err)
	}
}

func TestOperationReceiptMigrationUpgradesV5AndPreservesReplay(t *testing.T) {
	db := testApp(t).DB
	dropOperationReceiptSchema(t, db)
	legacy := IdempotencyRecord{KeyHash: strings.Repeat("a", 64), RequestHash: strings.Repeat("b", 64), Owner: "synthetic-owner", Response: "{}"}
	if err := db.Create(&legacy).Error; err != nil {
		t.Fatal(err)
	}
	if err := checkHASchema(db); err == nil {
		t.Fatal("HA accepted 0005 before the explicit migration")
	}
	for run := 1; run <= 2; run++ {
		if err := Migrate(db); err != nil {
			t.Fatalf("migration %d: %v", run, err)
		}
	}
	if err := checkHASchema(db); err != nil {
		t.Fatal(err)
	}
	var preserved IdempotencyRecord
	if err := db.First(&preserved, "key_hash = ?", legacy.KeyHash).Error; err != nil {
		t.Fatal(err)
	}
	if preserved.KeyHash != legacy.KeyHash || preserved.RequestHash != legacy.RequestHash ||
		preserved.Owner != legacy.Owner || preserved.Response != legacy.Response || !preserved.CreatedAt.Equal(legacy.CreatedAt) {
		t.Fatal("legacy replay evidence changed")
	}
}

func TestOperationReceiptMigrationEnforcesPersistentUniqueKeys(t *testing.T) {
	db := testApp(t).DB
	insert := func(model any) {
		t.Helper()
		if err := db.Create(model).Error; err != nil {
			t.Fatal(err)
		}
	}
	rejectDuplicate := func(model any) {
		t.Helper()
		if err := db.Create(model).Error; !errors.Is(err, gorm.ErrDuplicatedKey) {
			t.Fatalf("expected database duplicate for %T, got %v", model, err)
		}
	}

	employee := "synthetic-employee"
	insert(&OperationEmployeeGate{EmployeeID: employee, Generation: 1})
	rejectDuplicate(&OperationEmployeeGate{EmployeeID: employee, Generation: 2})

	operationHash := strings.Repeat("a", 64)
	idempotencyHash := strings.Repeat("b", 64)
	otherHash := strings.Repeat("c", 64)
	storageKey := strings.Repeat("d", 32)
	insert(&OperationReceipt{OperationIDHash: operationHash, EmployeeID: employee, UploadStorageKey: &storageKey})
	rejectDuplicate(&OperationReceipt{OperationIDHash: otherHash, EmployeeID: employee, UploadStorageKey: &storageKey})
	insert(&OperationReceipt{OperationIDHash: otherHash, EmployeeID: employee})
	insert(&OperationReceipt{OperationIDHash: strings.Repeat("e", 64), EmployeeID: employee})

	insert(&OperationReplayKey{OperationIDHash: operationHash, IdempotencyKeyHash: idempotencyHash, EmployeeID: employee})
	if err := db.Delete(&OperationReceipt{}, "operation_id_hash = ?", operationHash).Error; err != nil {
		t.Fatal(err)
	}
	rejectDuplicate(&OperationReplayKey{OperationIDHash: operationHash, IdempotencyKeyHash: otherHash, EmployeeID: employee})
	rejectDuplicate(&OperationReplayKey{OperationIDHash: otherHash, IdempotencyKeyHash: idempotencyHash, EmployeeID: employee})
}

func TestOperationReceiptMigrationRejectsPartialOrDamagedSchema(t *testing.T) {
	t.Run("partial tables without ledger", func(t *testing.T) {
		db := testApp(t).DB
		dropOperationReceiptSchema(t, db)
		if err := db.Migrator().CreateTable(&OperationEmployeeGate{}); err != nil {
			t.Fatal(err)
		}
		if err := Migrate(db); err == nil || err.Error() != "MIGRATION_PARTIAL_REQUIRES_REVIEW" {
			t.Fatalf("migration accepted partial schema: %v", err)
		}
		if db.Migrator().HasTable(&OperationReplayKey{}) {
			t.Fatal("migration attempted to repair partial schema")
		}
	})
	for name, damage := range map[string][]string{
		"missing archive":      {"DROP TABLE operation_receipt_archives"},
		"nonunique replay key": {"DROP INDEX ux_receipt_idempotency", "CREATE INDEX ux_receipt_idempotency ON operation_replay_keys(idempotency_key_hash)"},
		"partial replay key":   {"DROP INDEX ux_receipt_idempotency", "CREATE UNIQUE INDEX ux_receipt_idempotency ON operation_replay_keys(idempotency_key_hash) WHERE request_hash IS NOT NULL"},
	} {
		t.Run(name, func(t *testing.T) {
			db := testApp(t).DB
			for _, query := range damage {
				if err := db.Exec(query).Error; err != nil {
					t.Fatal(err)
				}
			}
			for _, validate := range []func(*gorm.DB) error{Migrate, checkHASchema} {
				if err := validate(db); err == nil || err.Error() != "SCHEMA_INCOMPLETE" {
					t.Fatalf("accepted damaged schema: %v", err)
				}
			}
		})
	}
}

func TestOperationReceiptMigrationRollsBackOnLedgerFailure(t *testing.T) {
	db := testApp(t).DB
	dropOperationReceiptSchema(t, db)
	if err := db.Exec(`CREATE TRIGGER deny_receipt_migration BEFORE INSERT ON schema_migrations
WHEN NEW.version = '0006_operation_receipts' BEGIN SELECT RAISE(ABORT, 'synthetic ledger failure'); END`).Error; err != nil {
		t.Fatal(err)
	}
	if err := Migrate(db); err == nil || !strings.Contains(err.Error(), "synthetic ledger failure") {
		t.Fatalf("expected injected ledger failure, got %v", err)
	}
	for _, model := range operationReceiptModels() {
		if db.Migrator().HasTable(model) {
			t.Fatalf("SQLite left unrecorded DDL for %T", model)
		}
	}
	if err := db.Exec("DROP TRIGGER deny_receipt_migration").Error; err != nil {
		t.Fatal(err)
	}
	if err := Migrate(db); err != nil {
		t.Fatalf("explicit retry after verified rollback: %v", err)
	}
}
