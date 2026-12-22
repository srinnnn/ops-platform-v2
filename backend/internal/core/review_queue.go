package core

import (
	"errors"

	"gorm.io/gorm"
)

// A device poll may overlap another device's poll before either worker calls
// /claims. Serialize the relevant handoffs in execution ID order, including
// other owners of the same shop. Never read another owner's credentials.
func (a *App) reviewQueue(tx *gorm.DB, p Principal, challenge, capability string) ([]reviewSessionGrant, error) {
	at := now()
	shops := tx.Model(&Execution{}).Select("account_ref").Where("employee_id = ? AND state = ? AND expires_at > ?", p.EmployeeID, "QUEUED", at)
	// Separate browser collectors have separate persisted offers. Scope the
	// locks before choosing a challenge, while preserving same-shop ordering.
	if capability != "" {
		switch capability {
		case chromeBapeScope:
			shops = shops.Where("brand_id = ?", bapeToolkitBrand)
		case chromeRitualsScope:
			shops = shops.Where("brand_id = ?", ritualsPriceAuditBrand)
		default:
			return nil, fail("PERMISSION_DENIED", 403)
		}
	}
	pending := tx.Model(&Execution{}).Select("id").Where("state = ? AND expires_at > ? AND account_ref IN (?)", "QUEUED", at, shops)
	var ids []string
	if err := lock(tx).Model(&reviewSessionGrant{}).Where("resource_id LIKE ? AND expires_at > ? AND execution_id IN (?)", reviewStartPrefix+"%", at, pending).Order("execution_id").Pluck("execution_id", &ids).Error; err != nil || len(ids) == 0 {
		return nil, err
	}

	// Only consider the grants we locked. A concurrent claim may have finished
	// while we waited, so read the execution and account state again.
	var grants []reviewSessionGrant
	q := tx.Model(&reviewSessionGrant{}).Select("p4_review_session_grants.*").
		Joins("JOIN executions e ON e.id = p4_review_session_grants.execution_id").
		Where("p4_review_session_grants.employee_id = ? AND p4_review_session_grants.resource_id LIKE ? AND p4_review_session_grants.expires_at > ? AND e.id IN (?)", p.EmployeeID, reviewStartPrefix+"%", at, ids).
		Where("e.employee_id = ? AND e.state = ?", p.EmployeeID, "QUEUED")
	// A scheduled task enters the runnable queue at its due time.
	if tx.Migrator().HasTable(&reviewSchedule{}) {
		q = q.Joins("LEFT JOIN review_schedules s ON s.execution_id = e.id AND s.status = ?", "DISPATCHED").Order("COALESCE(s.due_at, e.created_at), e.id")
	} else {
		q = q.Order("e.created_at, e.id")
	}
	if err := q.Find(&grants).Error; err != nil || len(grants) == 0 {
		return nil, err
	}

	// An unclosed assignment continues to occupy its device, even if the
	// bearer or lease expired. Only the normal closure path frees the account.
	held := tx.Model(&AccountLock{}).Select("execution_id").Where("execution_id <> ?", "")
	var active []reviewSessionGrant
	if err := tx.Where("employee_id = ? AND resource_id LIKE ? AND execution_id IN (?)", p.EmployeeID, reviewStartPrefix+"%", held).Find(&active).Error; err != nil {
		return nil, err
	}
	var resume *reviewSessionGrant
	for i, g := range append(active, grants...) {
		if capability != "" && chromeCapability(g.BrandID, g.ApplicationID) != capability {
			continue
		}
		claimed := i < len(active)
		if !claimed {
			if err := checkReviewSessionLogin(tx, g); err != nil {
				var api *APIError
				if errors.As(err, &api) && api.Status < 500 {
					continue
				}
				return nil, err
			}
		}
		if !claimed && g.CredentialHash == nil && (g.Challenge == challenge || !g.RedeemBy.After(at)) {
			continue
		}
		device, err := a.reviewStartDevice(tx, g)
		if err != nil {
			var api *APIError
			if errors.As(err, &api) && api.Status < 500 {
				continue
			}
			return nil, err
		}
		if device.ResourceID != p.ResourceID {
			continue
		}

		// Before a lease is claimed, a redeemed bearer remains usable even
		// without a recent heartbeat. Only a rotation for that same execution
		// invalidates it. Never pick a different shop while it can still claim.
		// Multiple live legacy bearers cannot be resolved by rotating one.
		if claimed || g.RedeemBy.After(at) || resume != nil {
			return nil, nil
		}
		resume = &g
	}
	if resume != nil {
		return []reviewSessionGrant{*resume}, nil
	}
	return grants, nil
}

// This is a read-only eligibility check. /claims still owns the fence and
// must recheck the account atomically before granting a lease.
func reviewQueueAccountFree(tx *gorm.DB, ex Execution) (bool, error) {
	var n int64
	if err := tx.Model(&AccountLock{}).Where("account_ref = ? AND execution_id <> ?", ex.AccountRef, "").Count(&n).Error; err != nil || n != 0 {
		return false, err
	}
	others := tx.Model(&Execution{}).Select("id").Where("account_ref = ? AND state = ? AND id <> ? AND expires_at > ?", ex.AccountRef, "QUEUED", ex.ID, now())
	live := tx.Model(&LoginSession{}).Select("session_hash").Where("active = ? AND revoked = ? AND expires_at > ?", true, false, now())
	// Do not load a competing owner's login, challenge or credential. Only
	// scheduled BAPE grants can outlive the session that approved them.
	bape := bapeScope(ex.BrandID, mapString(ex.Envelope, "application_id"))
	q := tx.Select("execution_id,employee_id,brand_id,application_id,task_id,expires_at").Where("resource_id LIKE ? AND execution_id IN (?) AND expires_at > ? AND (redeem_by > ? OR credential_hash IS NOT NULL)", reviewStartPrefix+"%", others, now(), now())
	if !bape {
		q = q.Where("login_hash IN (?)", live)
	}
	var competing []reviewSessionGrant
	if err := q.Find(&competing).Error; err != nil {
		return false, err
	}
	for _, g := range competing {
		in, err := reviewAssignment(tx, g)
		if err != nil {
			return false, err
		}
		if bape && in.ScheduledReviews && in.validChromeScope() {
			err = checkScheduledStart(tx, g, in)
			var api *APIError
			if errors.As(err, &api) && api.Status == 401 {
				continue
			}
			return false, err
		}
		if bape {
			if err := tx.Model(&reviewSessionGrant{}).Where("execution_id = ? AND employee_id = ? AND login_hash IN (?)", g.ExecutionID, g.EmployeeID, live).Count(&n).Error; err != nil {
				return false, err
			}
			if n == 0 {
				continue
			}
		}
		b, err := readAssignedDevice(tx, g, in)
		if err != nil {
			return false, err
		}
		err = checkEmployeeDeviceLogin(tx, b)
		var api *APIError
		if errors.As(err, &api) && api.Status == 401 {
			continue
		}
		return false, err
	}
	return true, nil
}
