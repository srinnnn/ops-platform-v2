package core

import (
	"errors"
	"slices"
	"time"

	"gorm.io/gorm"
)

type OperationEmployeeGate struct {
	EmployeeID      string     `gorm:"primaryKey;not null;size:128"`
	OperationIDHash *string    `gorm:"size:64"`
	Generation      int64      `gorm:"not null;default:0"`
	LeaseExpiresAt  *time.Time `gorm:"index:ix_operation_gate_lease"`
}

type OperationReceipt struct {
	OperationIDHash     string  `gorm:"primaryKey;not null;size:64"`
	OperationID         string  `gorm:"size:36;not null;index:ix_receipt_owner_time,priority:3"`
	EmployeeID          string  `gorm:"size:128;not null;index:ix_receipt_owner_time,priority:1"`
	OperationType       string  `gorm:"size:64;not null"`
	State               string  `gorm:"size:16;not null"`
	Generation          int64   `gorm:"not null"`
	ResultEmployeeID    *string `gorm:"size:128"`
	ResultType          *string `gorm:"size:64"`
	ResultID            *string `gorm:"size:128"`
	ResultBrandID       *string `gorm:"size:128"`
	ResultModuleID      *string `gorm:"size:128"`
	ResultApplicationID *string `gorm:"size:128"`
	ResultRevision      *int64
	// Readback evidence will contain only server-derived authorization facts.
	ReadbackEvidence      *string    `gorm:"type:text"`
	ErrorCode             *string    `gorm:"size:64"`
	UploadStorageKey      *string    `gorm:"size:32;uniqueIndex:ux_receipt_upload"`
	AcknowledgementState  string     `gorm:"size:16;not null"`
	AcknowledgementMode   *string    `gorm:"size:24"`
	AcknowledgementReason *string    `gorm:"size:64"`
	AcknowledgedBy        *string    `gorm:"size:128"`
	AcknowledgedAt        *time.Time `gorm:"index:ix_receipt_acknowledged"`
	CreatedAt             time.Time  `gorm:"not null;index:ix_receipt_owner_time,priority:2"`
	UpdatedAt             time.Time  `gorm:"not null"`
}

// OperationReplayKey survives removal of both the online receipt and archive.
type OperationReplayKey struct {
	OperationIDHash    string `gorm:"primaryKey;not null;size:64"`
	IdempotencyKeyHash string `gorm:"size:64;not null;uniqueIndex:ux_receipt_idempotency"`
	BrandEpoch         *int64
	DigestVersion      int     `gorm:"not null"`
	RequestHash        *string `gorm:"size:64"`
	EmployeeID         string  `gorm:"size:128;not null"`
	OperationType      string  `gorm:"size:64;not null"`
	LegacyScopeHash    *string `gorm:"size:64"`
	ScopeHash          string  `gorm:"size:64;not null"`
}

type OperationReceiptArchive struct {
	OperationIDHash     string    `gorm:"primaryKey;not null;size:64"`
	EmployeeID          string    `gorm:"size:128;not null"`
	OperationType       string    `gorm:"size:64;not null"`
	State               string    `gorm:"size:16;not null"`
	AcknowledgementMode string    `gorm:"size:24;not null"`
	AcknowledgedBy      string    `gorm:"size:128;not null"`
	AcknowledgedAt      time.Time `gorm:"not null;index:ix_archive_acknowledged"`
	CreatedAt           time.Time `gorm:"not null"`
	ArchivedAt          time.Time `gorm:"not null"`
}

func operationReceiptModels() []any {
	return []any{&OperationEmployeeGate{}, &OperationReceipt{}, &OperationReplayKey{}, &OperationReceiptArchive{}}
}

func migrateOperationReceipts(db *gorm.DB) error {
	return db.Transaction(func(tx *gorm.DB) error {
		for _, model := range operationReceiptModels() {
			if err := tx.Migrator().CreateTable(model); err != nil {
				return err
			}
		}
		if err := validateOperationReceiptSchema(tx); err != nil {
			return err
		}
		return tx.Create(&SchemaMigration{Version: receiptSchemaVersion, AppliedAt: now()}).Error
	})
}

func validateOperationReceiptSchema(db *gorm.DB) error {
	for _, model := range operationReceiptModels() {
		statement := &gorm.Statement{DB: db}
		if err := statement.Parse(model); err != nil {
			return err
		}
		if !db.Migrator().HasTable(model) {
			return errors.New("SCHEMA_INCOMPLETE")
		}
		var primary []string
		columns, err := db.Migrator().ColumnTypes(model)
		if err != nil {
			return err
		}
		found := make(map[string]gorm.ColumnType, len(columns))
		for _, column := range columns {
			found[column.Name()] = column
			if isPrimary, known := column.PrimaryKey(); known && isPrimary {
				primary = append(primary, column.Name())
			}
		}
		if db.Dialector.Name() == "sqlite" {
			primary = nil
			if err := db.Raw("SELECT name FROM pragma_table_info(?) WHERE pk > 0", statement.Schema.Table).Scan(&primary).Error; err != nil {
				return err
			}
		}
		if !slices.Equal(primary, statement.Schema.PrimaryFieldDBNames) {
			return errors.New("SCHEMA_INCOMPLETE")
		}
		for _, field := range statement.Schema.Fields {
			column, exists := found[field.DBName]
			if !exists {
				return errors.New("SCHEMA_INCOMPLETE")
			}
			nullable, known := column.Nullable()
			if field.NotNull && known && nullable {
				return errors.New("SCHEMA_INCOMPLETE")
			}
		}
	}
	if err := validateFullColumnUniqueKey(db, "operation_receipts", "ux_receipt_upload", "upload_storage_key"); err != nil {
		return err
	}
	return validateFullColumnUniqueKey(db, "operation_replay_keys", "ux_receipt_idempotency", "idempotency_key_hash")
}

// Verify a full-column unique key. Partial and prefix indexes cannot enforce
// permanent replay protection across every row.
func validateFullColumnUniqueKey(db *gorm.DB, table, index, column string) error {
	var query string
	switch db.Dialector.Name() {
	case "sqlite":
		query = `SELECT count(*) FROM pragma_index_list(?) AS idx
WHERE idx.name = ? AND idx."unique" = 1 AND idx.partial = 0
  AND (SELECT count(*) FROM pragma_index_info(idx.name)) = 1
  AND EXISTS (SELECT 1 FROM pragma_index_info(idx.name) WHERE name = ?)`
	case "mysql":
		query = `SELECT count(*) FROM (
SELECT index_name FROM information_schema.statistics
WHERE table_schema = DATABASE() AND table_name = ? AND index_name = ?
GROUP BY index_name
HAVING COUNT(*) = 1 AND SUM(non_unique = 0 AND sub_part IS NULL AND column_name = ?) = 1
) AS candidate`
	case "postgres":
		query = `SELECT count(*) FROM pg_index idx
JOIN pg_class relation ON relation.oid = idx.indrelid
JOIN pg_namespace schema_ns ON schema_ns.oid = relation.relnamespace
JOIN pg_class index_relation ON index_relation.oid = idx.indexrelid
JOIN pg_attribute column_def ON column_def.attrelid = relation.oid AND column_def.attnum = idx.indkey[0]
WHERE schema_ns.nspname = current_schema() AND relation.relname = ? AND index_relation.relname = ?
  AND column_def.attname = ? AND idx.indisunique AND idx.indisvalid AND idx.indisready
  AND idx.indpred IS NULL AND idx.indexprs IS NULL AND idx.indnkeyatts = 1`
	default:
		return errors.New("UNSUPPORTED_DATABASE_DRIVER")
	}
	var count int
	if err := db.Raw(query, table, index, column).Scan(&count).Error; err != nil {
		return err
	}
	if count != 1 {
		return errors.New("SCHEMA_INCOMPLETE")
	}
	return nil
}
