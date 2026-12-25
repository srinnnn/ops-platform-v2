package core

import (
	"context"
	"errors"

	"gorm.io/gorm"
)

// The general reconciliation API is administrative and spans all applications.
// On the existing review tick, reconcile only expired, still-owned employee review leases.
// Expiration is never proof of cleanup. armUnknown keeps the original account fence.
func (a *App) ReconcileReviewLeases(ctx context.Context) error {
	var accounts []string
	scopes := make(map[string]ReviewPilotScope)
	include := func(scope ReviewPilotScope, shop string) {
		if shop == "" {
			return
		}
		account := digest([]string{scope.BrandID, shop})
		accounts = append(accounts, account)
		scopes[account] = scope
	}
	for _, brand := range []string{reviewProfiles["primary"].BrandID, reviewProfiles["partner"].BrandID} {
		if a.releasedReviewScope(brand, reviewProfiles["primary"].ApplicationID) {
			include(ReviewPilotScope{BrandID: brand, ApplicationID: reviewProfiles["primary"].ApplicationID}, releasedReviewShop(brand))
		}
	}
	if shared := a.Config.SharedWorkload; shared != nil {
		for _, scope := range shared.ReviewPilots {
			if a.registeredPilotScope(scope.BrandID, scope.ApplicationID) {
				shop, _ := a.registeredPilotShop(scope.BrandID, scope.ApplicationID)
				include(scope, shop)
			}
		}
	}
	if len(accounts) == 0 {
		return nil
	}
	db := a.DB.WithContext(ctx)
	// A cancellation still requires verified stop and cleanup. Preserve its intent.
	states := []string{"CLAIMED", "RUNNING", "WAITING_FOR_USER", "AUTH_EXPIRED", "CLEANUP_PENDING", "UPLOAD_PENDING", "VALIDATING"}
	var candidates []Execution
	err := db.Model(&Execution{}).Select("executions.id, executions.resource_id").
		Joins("JOIN account_locks AS al ON al.account_ref = executions.account_ref AND al.execution_id = executions.id AND al.fence = executions.fence").
		Where("executions.account_ref IN ? AND source_application = ? AND kind = ? AND closure_state = ? AND resource_id <> ?", accounts, "ops-p4-review", "EMPLOYEE_AGENT", "", "").
		Where("state IN ? AND lease_expires_at <= ?", states, now()).
		Order("executions.id").Find(&candidates).Error
	if err != nil {
		return err
	}
	var failures []error
	for _, c := range candidates {
		if err := db.Transaction(func(tx *gorm.DB) error {
			var res Resource
			if err := lock(tx).Take(&res, "id = ?", c.ResourceID).Error; err != nil {
				return err
			}
			var ex Execution
			if err := lock(tx).Take(&ex, "id = ?", c.ID).Error; err != nil {
				return err
			}
			scope, ok := scopes[ex.AccountRef]
			if !ok || ex.ResourceID != res.ID || ex.Kind != "EMPLOYEE_AGENT" || res.Kind != ex.Kind || res.EmployeeID != ex.EmployeeID ||
				ex.SourceApplication != "ops-p4-review" || ex.ClosureState != "" || ex.LeaseID == "" || ex.LeaseExpiresAt == nil ||
				ex.LeaseExpiresAt.After(now()) || ex.Fence <= 0 || !contains(states, ex.State) ||
				scope.BrandID != ex.BrandID || scope.ApplicationID != mapString(ex.Envelope, "application_id") ||
				mapString(ex.Envelope, "brand_id") != ex.BrandID || mapString(ex.Envelope, "target_account_ref") != ex.AccountRef ||
				mapString(ex.Envelope, "source_application") != ex.SourceApplication || mapString(ex.Envelope, "task_type") != "review" || !reviewDispatchEnvelope(ex.Envelope) {
				return nil
			}
			var account AccountLock
			if err := lock(tx).Take(&account, "account_ref = ?", ex.AccountRef).Error; err != nil {
				return err
			}
			if account.ExecutionID != ex.ID || account.Fence != ex.Fence {
				return nil
			}
			_, err := armUnknown(tx, Principal{Subject: "ops-core"}, &ex, &res, newID())
			return err
		}); err != nil {
			failures = append(failures, err)
		}
	}
	return errors.Join(failures...)
}
