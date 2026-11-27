package core

import (
	"errors"
	"time"

	"gorm.io/gorm"
)

const auditChronologicalIndex = "ix_audit_occurred_id"
const auditFailureIndex = "ix_audit_status_occurred_id"

func auditByteOrder(db *gorm.DB, column string) string {
	switch db.Dialector.Name() {
	case "mysql":
		// The schema check enforces the column collation used by the index.
		return column
	case "postgres":
		return column + ` COLLATE "C"`
	default:
		return column + " COLLATE BINARY"
	}
}

func auditHourExpression(db *gorm.DB) string {
	switch db.Dialector.Name() {
	case "mysql":
		return "MOD(HOUR(occurred_at) + 8, 24)"
	case "postgres":
		return "MOD(EXTRACT(HOUR FROM occurred_at AT TIME ZONE 'UTC')::int + 8, 24)"
	default:
		return "((CAST(strftime('%H', occurred_at) AS INTEGER) + 8) % 24)"
	}
}

// Call only after the snapshot's first consistent table read.
func auditSnapshotTime(db *gorm.DB) (time.Time, error) {
	var expression string
	switch db.Dialector.Name() {
	case "mysql":
		expression = "TIMESTAMPDIFF(MICROSECOND, '1970-01-01 00:00:00', UTC_TIMESTAMP(6))"
	case "postgres":
		expression = "(EXTRACT(EPOCH FROM clock_timestamp()) * 1000000)::bigint"
	case "sqlite":
		expression = "CAST(strftime('%s','now') AS INTEGER)*1000000 + CAST(substr(strftime('%f','now'),4,3) AS INTEGER)*1000"
	default:
		return time.Time{}, errors.New("UNSUPPORTED_DATABASE_DRIVER")
	}
	var micros int64
	if err := db.Raw("SELECT " + expression).Scan(&micros).Error; err != nil {
		return time.Time{}, err
	}
	return time.UnixMicro(micros).UTC(), nil
}

func validateAuditStorage(db *gorm.DB) error {
	if db.Dialector.Name() == "mysql" {
		var count int64
		if err := db.Raw(`SELECT COUNT(*) FROM information_schema.columns
   WHERE table_schema = DATABASE() AND table_name = 'audit_events'
    AND column_name IN ('id','actor_id','brand_id','application_id','source','status','category')
    AND collation_name = 'utf8mb4_bin'`).Scan(&count).Error; err != nil {
			return err
		}
		if count != 7 {
			return errors.New("AUDIT_DASHBOARD_BINARY_COLLATION_REQUIRED")
		}
		if err := db.Raw("SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'audit_events' AND engine = 'InnoDB'").Scan(&count).Error; err != nil {
			return err
		}
		if count != 1 {
			return errors.New("AUDIT_DASHBOARD_INNODB_REQUIRED")
		}
	}
	if db.Dialector.Name() == "postgres" {
		var encoding string
		if err := db.Raw("SHOW server_encoding").Scan(&encoding).Error; err != nil {
			return err
		}
		if encoding != "UTF8" {
			return errors.New("AUDIT_DASHBOARD_UTF8_REQUIRED")
		}
	}
	return nil
}

func validateAuditDashboardSchema(db *gorm.DB) error {
	if !db.Migrator().HasIndex(&AuditEvent{}, auditChronologicalIndex) ||
		!db.Migrator().HasIndex(&AuditEvent{}, auditFailureIndex) {
		return errors.New("AUDIT_DASHBOARD_INDEX_REQUIRED")
	}
	return validateAuditStorage(db)
}

func migrateAuditDashboard(db *gorm.DB) error {
	if db.Migrator().HasIndex(&AuditEvent{}, auditChronologicalIndex) ||
		db.Migrator().HasIndex(&AuditEvent{}, auditFailureIndex) {
		return errors.New("MIGRATION_PARTIAL_REQUIRES_REVIEW")
	}
	if err := validateAuditStorage(db); err != nil {
		return err
	}
	return db.Transaction(func(tx *gorm.DB) error {
		orderID := "id"
		if tx.Dialector.Name() == "postgres" {
			orderID = auditByteOrder(tx, "id")
		}
		for _, index := range []struct{ name, prefix string }{
			{auditChronologicalIndex, ""}, {auditFailureIndex, "status, "},
		} {
			if err := tx.Exec("CREATE INDEX " + index.name + " ON audit_events (" +
				index.prefix + "occurred_at DESC, " + orderID + " DESC)").Error; err != nil {
				return err
			}
		}
		if err := validateAuditDashboardSchema(tx); err != nil {
			return err
		}
		return tx.Create(&SchemaMigration{Version: CurrentSchemaVersion, AppliedAt: now()}).Error
	})
}
