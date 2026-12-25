package core

import (
	"errors"

	"gorm.io/gorm"
)

func checkLegacyRecovery(tx *gorm.DB) (string, error) {
	tables, err := tx.Migrator().GetTables()
	if err != nil {
		return "REVIEW_RECOVERY_CHECK_FAILED", err
	}
	if err := checkCoreTables(tx, tables); err != nil {
		return "REVIEW_COMPATIBLE_IMAGE_REQUIRED", errors.New("REVIEW_COMPATIBLE_IMAGE_REQUIRED")
	}
	var protected bool
	if err := tx.Raw("SELECT EXISTS (SELECT 1 FROM file_records WHERE lineage_id LIKE ?)", "%-private-%").Scan(&protected).Error; err != nil {
		return "REVIEW_RECOVERY_CHECK_FAILED", err
	}
	if protected {
		return "REVIEW_COMPATIBLE_IMAGE_REQUIRED", errors.New("REVIEW_COMPATIBLE_IMAGE_REQUIRED")
	}
	return "", nil
}
