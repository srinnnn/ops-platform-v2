package core

import (
	"context"
	"errors"
	"math"
	"strconv"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

const (
	receiptPending        = "PENDING"
	receiptUnknown        = "UNKNOWN"
	receiptCommitted      = "COMMITTED"
	receiptNotApplied     = "NOT_APPLIED"
	receiptUnacknowledged = "UNACKNOWLEDGED"
	receiptAcknowledged   = "ACKNOWLEDGED"

	receiptLease = 2 * time.Minute
)

func lockOperationGate(tx *gorm.DB, employeeID string) (OperationEmployeeGate, error) {
	var gate OperationEmployeeGate
	// SQLite has no row locks. Obtain its writer lock before reading state.
	if tx.Dialector.Name() == "sqlite" {
		if err := tx.Exec("UPDATE operation_employee_gates SET generation = generation WHERE employee_id = ?", employeeID).Error; err != nil {
			return gate, err
		}
	}
	err := lock(tx).First(&gate, "employee_id = ?", employeeID).Error
	return gate, err
}

func lockOperationReceipt(tx *gorm.DB, hash string) (OperationReceipt, error) {
	var row OperationReceipt
	err := lock(tx).First(&row, "operation_id_hash = ?", hash).Error
	return row, err
}

func reserveOperationGate(tx *gorm.DB, employeeID string) (OperationEmployeeGate, error) {
	if err := tx.Clauses(clause.OnConflict{DoNothing: true}).Create(&OperationEmployeeGate{EmployeeID: employeeID}).Error; err != nil {
		return OperationEmployeeGate{}, err
	}
	return lockOperationGate(tx, employeeID)
}

func gateOwnsReceipt(gate OperationEmployeeGate, row OperationReceipt) bool {
	return gate.OperationIDHash != nil && *gate.OperationIDHash == row.OperationIDHash &&
		gate.EmployeeID == row.EmployeeID && gate.Generation == row.Generation
}

// The protected database operation always locks the gate for its full
// business transaction. Acquiring that same lock proves the old transaction
// has ended. Rechecking the committed receipt distinguishes a real rollback
// from a lost commit response. File effects have a separate proof boundary.
func resolveExpiredOperation(tx *gorm.DB, gate OperationEmployeeGate, row OperationReceipt) (bool, error) {
	if !gateOwnsReceipt(gate, row) || gate.LeaseExpiresAt == nil ||
		gate.LeaseExpiresAt.After(now()) || (row.State != receiptPending && row.State != receiptUnknown) {
		return false, nil
	}
	if row.OperationType == "file.upload" {
		return false, nil
	}
	return true, markOperationNotApplied(tx, gate, row, nil)
}

// markOperationUnknown fences the old writer while retaining this operation's
// gate. The new generation is reserved for reconciliation, never execution.
func markOperationUnknown(tx *gorm.DB, gate OperationEmployeeGate, row OperationReceipt) error {
	if !gateOwnsReceipt(gate, row) || row.State != receiptPending || gate.Generation == math.MaxInt64 {
		return fail("DEPENDENCY_UNAVAILABLE", 503)
	}
	fencedAt := now()
	next := gate.Generation + 1
	if err := tx.Model(&row).Updates(map[string]any{
		"state": receiptUnknown, "generation": next, "updated_at": fencedAt,
	}).Error; err != nil {
		return err
	}
	return tx.Model(&gate).Updates(map[string]any{
		"generation": next, "lease_expires_at": fencedAt,
	}).Error
}

func (a *App) recordOperationUnknown(ctx context.Context, reserved OperationReceipt) {
	if reserved.OperationIDHash == "" {
		return
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	err := coreTransaction(a.DB.WithContext(ctx), func(tx *gorm.DB) error {
		gate, err := lockOperationGate(tx, reserved.EmployeeID)
		if err != nil {
			return err
		}
		actual, err := lockOperationReceipt(tx, reserved.OperationIDHash)
		if err != nil {
			return err
		}
		// The authoritative transaction may already have committed. A lost
		// acknowledgement cannot downgrade its terminal receipt.
		if !gateOwnsReceipt(gate, actual) || actual.Generation != reserved.Generation || actual.State != receiptPending {
			return nil
		}
		return markOperationUnknown(tx, gate, actual)
	})
	if err != nil {
		a.reportMaintenanceFailure(MaintenanceFailure{Operation: "receipt.unknown", Failures: 1, Cause: err})
	}
}

func isUnknownOperationError(err error) bool {
	var api *APIError
	return errors.As(err, &api) && api.Outcome == receiptUnknown
}

func markOperationNotApplied(tx *gorm.DB, gate OperationEmployeeGate, row OperationReceipt, code *string) error {
	if !gateOwnsReceipt(gate, row) || (row.State != receiptPending && row.State != receiptUnknown) || gate.Generation == math.MaxInt64 {
		return fail("DEPENDENCY_UNAVAILABLE", 503)
	}
	if err := tx.Model(&row).Updates(map[string]any{
		"state": receiptNotApplied, "error_code": code, "updated_at": now(),
	}).Error; err != nil {
		return err
	}
	return tx.Model(&gate).Updates(map[string]any{
		"operation_id_hash": nil, "lease_expires_at": nil, "generation": gate.Generation + 1,
	}).Error
}

func (a *App) recordOperationRollback(ctx context.Context, row OperationReceipt, cause error) error {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	err := coreTransaction(a.DB.WithContext(ctx), func(tx *gorm.DB) error {
		gate, err := lockOperationGate(tx, row.EmployeeID)
		if err != nil {
			return err
		}
		actual, err := lockOperationReceipt(tx, row.OperationIDHash)
		if err != nil {
			return err
		}
		if actual.State == receiptNotApplied {
			return nil
		}
		if !gateOwnsReceipt(gate, actual) || actual.Generation != row.Generation || actual.State != receiptPending {
			return unknown("DEPENDENCY_UNAVAILABLE")
		}
		code := "DEPENDENCY_UNAVAILABLE"
		var api *APIError
		if errors.As(cause, &api) {
			code = api.Code
		}
		return markOperationNotApplied(tx, gate, actual, &code)
	})
	if err != nil {
		a.reportMaintenanceFailure(MaintenanceFailure{Operation: "receipt.rollback", Failures: 1, Cause: err})
	}
	return err
}

// ReconcileOperationReceipts resolves only operations whose old writer can
// be fenced and whose effects can be proved by the same database transaction.
func (a *App) ReconcileOperationReceipts(ctx context.Context) error {
	db := a.DB.WithContext(ctx)
	var gates []OperationEmployeeGate
	if err := db.Where("lease_expires_at <= ? AND operation_id_hash IS NOT NULL", now()).
		Order("lease_expires_at, employee_id").Limit(100).Find(&gates).Error; err != nil {
		return err
	}
	var joined error
	for _, candidate := range gates {
		err := coreTransaction(db, func(tx *gorm.DB) error {
			gate, err := lockOperationGate(tx, candidate.EmployeeID)
			if err != nil || gate.OperationIDHash == nil {
				return err
			}
			row, err := lockOperationReceipt(tx, *gate.OperationIDHash)
			if err != nil {
				return err
			}
			if row.OperationType == "file.upload" {
				return a.reconcileExpiredUploadReceipt(tx, gate, row)
			}
			_, err = resolveExpiredOperation(tx, gate, row)
			return err
		})
		joined = errors.Join(joined, err)
	}
	return joined
}

type receiptPreflightKey struct{}
type receiptExecutionKey struct{}

var errReceiptPreflightComplete = errors.New("operation receipt preflight complete")

type receiptPreflight struct {
	scope string
}

type receiptExecution struct {
	scope   string
	keyHash string
	owner   string
	called  bool
}

func (execution *receiptExecution) runIdempotent(tx *gorm.DB, p Principal, key, scope string, payload any, op func() (any, error)) (any, error) {
	if execution.called || execution.scope != scope || digest([]any{p.Kind, p.Subject, scope, key}) != execution.keyHash {
		return nil, fail("DEPENDENCY_UNAVAILABLE", 503)
	}
	execution.called = true
	result, err := op()
	if err != nil {
		return nil, err
	}
	return finishIdempotent(tx, execution.keyHash, execution.owner, digest(payload), result)
}

func legacyOperationKey(p Principal, key, scope string) string {
	return digest([]any{p.Kind, p.Subject, scope, key})
}

// Epoch is monotone on every brand in the fixed legacy application and Core
// has no brand deletion. Include lower epochs and all brands because the old
// digest omitted brand ID. If history cannot be covered in budget, fail closed.
func rejectLegacyOperation(tx *gorm.DB, p Principal, key, scope, targetEmployeeID string) error {
	if targetEmployeeID == "" {
		return rejectLegacyOperationHashes(tx, []string{legacyOperationKey(p, key, scope)})
	}
	var maxEpoch int64
	if err := tx.Model(&Brand{}).Select("COALESCE(MAX(epoch), 0)").Scan(&maxEpoch).Error; err != nil {
		return err
	}
	if maxEpoch < 1 || maxEpoch > 10000 || p.Subject != p.EmployeeID {
		return fail("DEPENDENCY_UNAVAILABLE", 503)
	}
	hashes := make([]string, 0, 128)
	for epoch := int64(0); epoch <= maxEpoch; epoch++ {
		hashes = append(hashes, legacyOperationKey(p, key, "grants:"+targetEmployeeID+":"+strconv.FormatInt(epoch, 10)))
		if len(hashes) == cap(hashes) || epoch == maxEpoch {
			if err := rejectLegacyOperationHashes(tx, hashes); err != nil {
				return err
			}
			hashes = hashes[:0]
		}
	}
	return nil
}

func rejectLegacyOperationHashes(tx *gorm.DB, hashes []string) error {
	var row IdempotencyRecord
	err := tx.Select("key_hash").Where("key_hash IN ?", hashes).Take(&row).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil
	}
	if err != nil {
		return err
	}
	return fail("IDEMPOTENCY_CONFLICT", 409)
}
