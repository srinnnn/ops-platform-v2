package core

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"gorm.io/gorm"
)

// ReconcileClearanceLeases only handles the AF/HCO P3 execution resource.
// It preserves the account fence: expiry is not proof that Pioneer stopped.
// Run even when the P3 execution switch is turned off so an existing lease
// cannot remain RUNNING forever after an operator disables new execution.
type ClearanceLeaseFailure struct {
	ExecutionRef string
	Code         string
}

type ClearanceLeaseCursor struct {
	After string
	Upper string
}

// ReconcileClearanceLeasesPage advances past each attempted row, even if it is
// locked or malformed. Callers retain the cursor between ticks and wrap after
// an empty page; ownership is never released merely because scanning failed.
func (a *App) ReconcileClearanceLeasesPage(ctx context.Context, cursor ClearanceLeaseCursor) (ClearanceLeaseCursor, []ClearanceLeaseFailure, error) {
	if a.Config.SharedWorkload == nil || a.Config.SharedWorkload.ServiceID == "" {
		return ClearanceLeaseCursor{}, nil, nil
	}
	accounts := map[string]string{
		digest([]string{anfToolkitBrand, "ANF0S01"}): anfToolkitBrand,
		digest([]string{hcoToolkitBrand, "HCO0S01"}): hcoToolkitBrand,
	}
	states := []string{"CLAIMED", "RUNNING", "WAITING_FOR_USER", "AUTH_EXPIRED", "CANCEL_REQUESTED", "CLEANUP_PENDING", "UPLOAD_PENDING", "VALIDATING"}
	var candidates []Execution
	db := a.DB.WithContext(ctx)
	query := func() *gorm.DB {
		return db.Model(&Execution{}).
			Where("executions.account_ref IN ? AND source_application = ? AND kind = ? AND closure_state IN ? AND resource_id <> ?",
				[]string{digest([]string{anfToolkitBrand, "ANF0S01"}), digest([]string{hcoToolkitBrand, "HCO0S01"})}, "ops-p3-config", "EMPLOYEE_AGENT", []string{"", "CLEANUP_PENDING", "REVIEW_REQUIRED"}, "").
			Where("state IN ? AND (lease_expires_at IS NULL OR lease_expires_at <= ?)", states, now())
	}
	if cursor.Upper == "" {
		var last Execution
		err := query().Select("executions.id").Order("executions.id DESC").Limit(1).Find(&last).Error
		if err != nil {
			return cursor, nil, err
		}
		if last.ID == "" {
			return ClearanceLeaseCursor{}, nil, nil
		}
		cursor.Upper = last.ID
	}
	err := query().Select("executions.id, executions.resource_id").
		Where("executions.id > ? AND executions.id <= ?", cursor.After, cursor.Upper).Order("executions.id").Limit(16).Find(&candidates).Error
	if err != nil {
		return cursor, nil, err
	}
	if len(candidates) == 0 {
		return ClearanceLeaseCursor{}, nil, nil
	}
	var failures []ClearanceLeaseFailure
	for _, candidate := range candidates {
		if ctx.Err() != nil {
			return cursor, failures, ctx.Err()
		}
		candidateCtx, cancel := context.WithTimeout(ctx, time.Second)
		err := db.WithContext(candidateCtx).Transaction(func(tx *gorm.DB) error {
			var res Resource
			if err := lock(tx).Take(&res, "id = ?", candidate.ResourceID).Error; err != nil {
				return err
			}
			var ex Execution
			if err := lock(tx).Take(&ex, "id = ?", candidate.ID).Error; err != nil {
				return err
			}
			brand, ok := accounts[ex.AccountRef]
			task := mapString(ex.Envelope, "task_id")
			// An intervening renewal, completion, or reassignment is a normal race.
			if ex.ResourceID != res.ID || !contains(states, ex.State) || (ex.LeaseExpiresAt != nil && ex.LeaseExpiresAt.After(now())) ||
				!contains([]string{"", "CLEANUP_PENDING", "REVIEW_REQUIRED"}, ex.ClosureState) {
				return nil
			}
			if !ok || brand != ex.BrandID || res.Kind != "EMPLOYEE_AGENT" || res.EmployeeID != ex.EmployeeID ||
				!strings.HasPrefix(res.ID, "clearance-") || ex.SourceApplication != "ops-p3-config" || ex.Kind != "EMPLOYEE_AGENT" ||
				ex.LeaseID == "" || ex.LeaseExpiresAt == nil || ex.Fence <= 0 || !validID(task) || mapString(ex.Envelope, "application_id") != clearanceWorkspaceApplication ||
				mapString(ex.Envelope, "brand_id") != ex.BrandID || mapString(ex.Envelope, "source_application") != ex.SourceApplication ||
				mapString(ex.Envelope, "target_account_ref") != ex.AccountRef || mapString(ex.Envelope, "payload_ref") != task ||
				!contains([]string{"clearance", clearanceRollbackType}, mapString(ex.Envelope, "task_type")) {
				return errors.New("CLEARANCE_EXPIRY_SCOPE_INVALID")
			}
			ws := workspaceScope{service: a.Config.SharedWorkload.ServiceID, module: "P3", app: clearanceWorkspaceApplication, brand: brand}
			row, err := findWorkspace(tx, ws, task)
			if err != nil {
				return err
			}
			var frozen clearanceFrozenScope
			if json.Unmarshal([]byte(row.Payload), &frozen) != nil || row.TaskID != task || row.EmployeeID != ex.EmployeeID ||
				frozen.Scope == nil || frozen.EmployeeID != ex.EmployeeID || frozen.BrandID != brand ||
				digest([]string{brand, frozen.Scope.ShopID}) != ex.AccountRef ||
				res.ID != "clearance-"+digest([]string{ex.ID, frozen.Scope.ResourceID}) {
				return errors.New("CLEARANCE_EXPIRY_SCOPE_INVALID")
			}
			var account AccountLock
			if err := lock(tx).Take(&account, "account_ref = ?", ex.AccountRef).Error; err != nil {
				return err
			}
			if account.ExecutionID != ex.ID || account.Fence != ex.Fence {
				return errors.New("CLEARANCE_EXPIRY_FENCE_INVALID")
			}
			_, err = armUnknown(tx, Principal{Subject: "ops-core"}, &ex, &res, newID())
			return err
		})
		cancel()
		cursor.After = candidate.ID
		if err != nil {
			code := "CLEARANCE_EXPIRY_DEPENDENCY_FAILED"
			if err.Error() == "CLEARANCE_EXPIRY_SCOPE_INVALID" || err.Error() == "CLEARANCE_EXPIRY_FENCE_INVALID" {
				code = err.Error()
			} else if errors.Is(err, context.DeadlineExceeded) {
				code = "CLEARANCE_EXPIRY_TIMEOUT"
			}
			failures = append(failures, ClearanceLeaseFailure{ExecutionRef: textHash(candidate.ID)[:32], Code: code})
		}
	}
	return cursor, failures, nil
}
