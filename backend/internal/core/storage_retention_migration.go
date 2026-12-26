package core

import (
	"errors"
	"slices"
	"time"

	"gorm.io/gorm"
)

const storageRetentionSchema = "0028_storage_retention"

var errRetentionPartial = errors.New("MIGRATION_PARTIAL_REQUIRES_REVIEW")

type WorkspaceRetentionRecord struct {
	TaskKey        string    `gorm:"primaryKey;size:64;not null"`
	ModuleID       string    `gorm:"size:8;not null"`
	ApplicationID  string    `gorm:"size:128;not null"`
	BrandID        string    `gorm:"size:128;not null"`
	TaskID         string    `gorm:"size:128;not null"`
	EmployeeID     string    `gorm:"size:128;not null"`
	LifecycleState string    `gorm:"size:24;not null;index:ix_workspace_retention_scan,priority:1"`
	RetentionState string    `gorm:"size:24;not null;index:ix_workspace_retention_scan,priority:2"`
	CreatedAt      time.Time `gorm:"not null"`
	UpdatedAt      time.Time `gorm:"not null;index:ix_workspace_retention_scan,priority:3"`
	CommittedAt    *time.Time
	TerminalAt     *time.Time
	DetailPrunedAt *time.Time
	DraftTTLDays   int `gorm:"not null"`
	DetailTTLDays  int `gorm:"not null"`
}

type FileRetentionRecord struct {
	FileID         string `gorm:"primaryKey;size:128;not null"`
	StorageKey     string `gorm:"size:128;not null;index:ix_file_retention_storage_key"`
	BrandID        string `gorm:"size:128;not null"`
	ModuleID       string `gorm:"size:8;not null"`
	ApplicationID  string `gorm:"size:128;not null"`
	TaskID         string `gorm:"size:128;not null"`
	RetentionState string `gorm:"size:24;not null;index:ix_file_retention_state"`
	PurgedAt       *time.Time
	PurgeReason    string `gorm:"size:32;not null"`
	OriginalSize   int64  `gorm:"not null"`
	OriginalSHA256 string `gorm:"size:64;not null"`
}

func hasRetentionTables(db *gorm.DB) bool {
	return db.Migrator().HasTable(&WorkspaceRetentionRecord{}) || db.Migrator().HasTable(&FileRetentionRecord{})
}

// The ledger entry is published last. Never treat a failed lookup as a legacy database.
func retentionInstalled(db *gorm.DB) (bool, error) {
	var count int64
	err := db.Model(&SchemaMigration{}).Where("version = ?", storageRetentionSchema).Count(&count).Error
	return count == 1, err
}

func StorageRetentionInstalled(db *gorm.DB) (bool, error) {
	return retentionInstalled(db)
}

func validateStorageRetentionSchema(db *gorm.DB) error {
	if ok, err := taskWorkspaceEnrollment(db); err != nil || !ok {
		return errRetentionPartial
	}
	for _, model := range []any{&WorkspaceRetentionRecord{}, &FileRetentionRecord{}} {
		stmt := &gorm.Statement{DB: db}
		if err := stmt.Parse(model); err != nil {
			return err
		}
		cols, err := db.Migrator().ColumnTypes(model)
		if err != nil || len(cols) != len(stmt.Schema.DBNames) {
			return errRetentionPartial
		}
		for _, col := range cols {
			field := stmt.Schema.FieldsByDBName[col.Name()]
			if field == nil {
				return errRetentionPartial
			}
			if pk, known := col.PrimaryKey(); known && pk != field.PrimaryKey {
				return errRetentionPartial
			}
			if nullable, known := col.Nullable(); known && nullable == field.NotNull {
				return errRetentionPartial
			}
		}
		indexes, err := db.Migrator().GetIndexes(model)
		if err != nil {
			return err
		}
		for _, expected := range stmt.Schema.ParseIndexes() {
			found := false
			for _, idx := range indexes {
				if idx.Name() != expected.Name || len(idx.Columns()) != len(expected.Fields) {
					continue
				}
				if unique, known := idx.Unique(); known && unique {
					return errRetentionPartial
				}
				for i, field := range expected.Fields {
					// PostgreSQL's catalog projection can return compound fields out of order.
					if idx.Columns()[i] != field.DBName && (db.Dialector.Name() != "postgres" || !slices.Contains(idx.Columns(), field.DBName)) {
						return errRetentionPartial
					}
				}
				found = true
			}
			if !found {
				return errRetentionPartial
			}
		}
	}
	return nil
}

func MigrateStorageRetention(db *gorm.DB) error {
	_, err := MigrateStorageRetentionWithStatus(db)
	return err
}

func MigrateStorageRetentionWithStatus(db *gorm.DB) (applied bool, err error) {
	err = withMigrationLock(db, func(conn *gorm.DB) error {
		if err := checkHASchema(conn); err != nil {
			return err
		}
		return conn.Transaction(func(tx *gorm.DB) error {
			if installed, err := retentionInstalled(tx); err != nil || installed {
				return err
			}
			if ok, err := taskWorkspaceEnrollment(tx); err != nil || !ok {
				return errors.New("TASK_WORKSPACE_MIGRATION_REQUIRED")
			}
			target := tx
			if tx.Dialector.Name() == "mysql" {
				target = tx.Set("gorm:table_options", "ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin").Session(&gorm.Session{})
			}
			if err := target.Migrator().CreateTable(&WorkspaceRetentionRecord{}, &FileRetentionRecord{}); err != nil {
				return err
			}
			if err := validateStorageRetentionSchema(tx); err != nil {
				return err
			}
			if err := tx.Create(&SchemaMigration{Version: storageRetentionSchema, AppliedAt: now()}).Error; err != nil {
				return err
			}
			applied = true
			return nil
		})
	})
	return applied && err == nil, err
}
