package core

import (
	"context"
	"errors"
	"os"
	"time"

	"gorm.io/gorm"
)

// settleUploadReceipt accepts only an already cleaned staging key. The caller
// must first use the established upload journal and FileUploadIntent recovery.
func (a *App) settleUploadReceipt(ctx context.Context, reserved OperationReceipt, stage stagedUpload) error {
	if reserved.UploadStorageKey == nil || *reserved.UploadStorageKey != stage.key || !validUploadKey(stage.key) || stage.root == nil {
		return fail("DEPENDENCY_UNAVAILABLE", 503)
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), uploadDBTimeout)
	defer cancel()
	return coreTransaction(a.DB.WithContext(ctx), func(tx *gorm.DB) error {
		gate, err := lockOperationGate(tx, reserved.EmployeeID)
		if err != nil {
			return err
		}
		row, err := lockOperationReceipt(tx, reserved.OperationIDHash)
		if err != nil {
			return err
		}
		if row.State == receiptCommitted || row.State == receiptNotApplied {
			return nil
		}
		if !gateOwnsReceipt(gate, row) || row.Generation != reserved.Generation || row.UploadStorageKey == nil || *row.UploadStorageKey != stage.key {
			return fail("DEPENDENCY_UNAVAILABLE", 503)
		}
		clean, err := uploadReceiptHasNoEffects(tx, stage)
		if err != nil {
			return err
		}
		if !clean {
			return unknown("DEPENDENCY_UNAVAILABLE")
		}
		return markOperationNotApplied(tx, gate, row, nil)
	})
}

func uploadReceiptHasNoEffects(tx *gorm.DB, stage stagedUpload) (bool, error) {
	var intent FileUploadIntent
	if err := lock(tx).First(&intent, "storage_key = ?", stage.key).Error; err == nil {
		return false, nil
	} else if !errors.Is(err, gorm.ErrRecordNotFound) {
		return false, err
	}
	var record FileRecord
	if err := tx.Select("id").First(&record, "storage_key = ?", stage.key).Error; err == nil {
		return false, fail("FILE_INTEGRITY_ERROR", 503)
	} else if !errors.Is(err, gorm.ErrRecordNotFound) {
		return false, err
	}
	for _, name := range []string{stage.directory(), stage.key} {
		_, err := stage.root.Lstat(name)
		if err == nil {
			return false, nil
		}
		if !errors.Is(err, os.ErrNotExist) {
			return false, err
		}
	}
	return true, nil
}

func (a *App) reconcileExpiredUploadReceipt(tx *gorm.DB, gate OperationEmployeeGate, row OperationReceipt) error {
	if !gateOwnsReceipt(gate, row) || gate.LeaseExpiresAt == nil || gate.LeaseExpiresAt.After(now()) ||
		(row.State != receiptPending && row.State != receiptUnknown) {
		return nil
	}
	// Commit the fence before a later sweep reads storage evidence. If that
	// proof fails or its transaction rolls back, UNKNOWN remains durable.
	if row.State == receiptPending {
		return markOperationUnknown(tx, gate, row)
	}
	if row.UploadStorageKey == nil || !validUploadKey(*row.UploadStorageKey) {
		return fail("DEPENDENCY_UNAVAILABLE", 503)
	}
	location, err := a.localStorage()
	if err != nil {
		return err
	}
	root, err := os.OpenRoot(location)
	if err != nil {
		return err
	}
	defer root.Close()
	clean, err := uploadReceiptHasNoEffects(tx, stagedUpload{root: root, key: *row.UploadStorageKey})
	if err != nil || !clean {
		return err
	}
	return markOperationNotApplied(tx, gate, row, nil)
}

// MaintainOperationReceipts runs bounded recovery and retention batches. The
// permanent replay table is never pruned by this routine.
func (a *App) MaintainOperationReceipts(ctx context.Context) error {
	return errors.Join(a.ReconcileOperationReceipts(ctx), a.archiveOperationReceipts(ctx, now()))
}

func (a *App) archiveOperationReceipts(ctx context.Context, clock time.Time) error {
	db := a.DB.WithContext(ctx)
	onlineCutoff := clock.AddDate(0, 0, -90)
	var candidates []OperationReceipt
	if err := db.Where("acknowledgement_state = ? AND state IN ? AND acknowledged_at <= ?",
		receiptAcknowledged, []string{receiptCommitted, receiptNotApplied}, onlineCutoff).
		Order("acknowledged_at, operation_id_hash").Limit(100).Find(&candidates).Error; err != nil {
		return err
	}
	var joined error
	for _, candidate := range candidates {
		err := coreTransaction(db, func(tx *gorm.DB) error {
			gate, err := lockOperationGate(tx, candidate.EmployeeID)
			if err != nil {
				return err
			}
			row, err := lockOperationReceipt(tx, candidate.OperationIDHash)
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return nil
			}
			if err != nil {
				return err
			}
			if gateOwnsReceipt(gate, row) || row.EmployeeID != candidate.EmployeeID || row.AcknowledgementState != receiptAcknowledged ||
				(row.State != receiptCommitted && row.State != receiptNotApplied) || row.AcknowledgedAt == nil ||
				row.AcknowledgedAt.After(onlineCutoff) || row.AcknowledgedBy == nil || *row.AcknowledgedBy != row.EmployeeID ||
				row.AcknowledgementMode == nil {
				return fail("DEPENDENCY_UNAVAILABLE", 503)
			}
			var replay OperationReplayKey
			if err := lock(tx).Select("operation_id_hash").First(&replay, "operation_id_hash = ?", row.OperationIDHash).Error; err != nil {
				return err
			}
			archive := OperationReceiptArchive{
				OperationIDHash: row.OperationIDHash, EmployeeID: row.EmployeeID, OperationType: row.OperationType,
				State: row.State, AcknowledgementMode: *row.AcknowledgementMode, AcknowledgedBy: *row.AcknowledgedBy,
				AcknowledgedAt: *row.AcknowledgedAt, CreatedAt: row.CreatedAt, ArchivedAt: clock,
			}
			if err := tx.Create(&archive).Error; err != nil {
				return err
			}
			return tx.Delete(&row).Error
		})
		joined = errors.Join(joined, err)
	}
	var expired []string
	cutoff := clock.AddDate(0, 0, -365)
	if err := db.Model(&OperationReceiptArchive{}).Where("acknowledged_at <= ?", cutoff).
		Order("acknowledged_at, operation_id_hash").Limit(100).Pluck("operation_id_hash", &expired).Error; err != nil {
		return errors.Join(joined, err)
	}
	if len(expired) > 0 {
		joined = errors.Join(joined, db.Where("operation_id_hash IN ? AND acknowledged_at <= ?", expired, cutoff).Delete(&OperationReceiptArchive{}).Error)
	}
	return joined
}
