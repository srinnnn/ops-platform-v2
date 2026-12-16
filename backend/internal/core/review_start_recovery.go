package core

import (
	"slices"

	"gorm.io/gorm"
)

// A bearer is derived solely from the verifier. Never let a delayed poll
// put a superseded verifier back in service, even for a different task.
func retiredReviewKey(challenge string) string {
	return digest([]string{"core.review-start.retired.v1", challenge})
}

func checkReviewChallenge(tx *gorm.DB, challenge string) error {
	var n int64
	if err := tx.Model(&IdempotencyRecord{}).Where("key_hash = ?", retiredReviewKey(challenge)).Count(&n).Error; err != nil {
		return err
	}
	if n != 0 {
		return fail("REVIEW_SESSION_APPROVAL_CONFLICT", 409)
	}
	return nil
}

// The caller holds the grant lock, also taken by redeem and authenticated
// claims. A merchant login can keep a queued worker alive via heartbeats.
func recoverableReviewStart(tx *gorm.DB, g reviewSessionGrant) (bool, error) {
	var res Resource
	if err := lock(tx).Take(&res, "id = ?", g.ResourceID).Error; err != nil {
		return false, err
	}
	if !reviewResourceMatches(res, g) || (res.LastHeartbeat != nil && res.LastHeartbeat.After(now().Add(-reviewSessionApprovalTTL))) {
		return false, nil
	}
	var ex Execution
	if err := lock(tx).Take(&ex, "id = ?", g.ExecutionID).Error; err != nil {
		return false, err
	}
	var held int64
	if err := tx.Model(&AccountLock{}).Where("execution_id = ?", ex.ID).Count(&held).Error; err != nil {
		return false, err
	}
	return held == 0 && ex.State == "QUEUED" && ex.EmployeeID == g.EmployeeID && ex.ResourceID == "" && ex.LeaseID == "" && ex.LeaseExpiresAt == nil && ex.Fence == 0 && ex.EventRevision == 0 && ex.ExpiresAt.After(now()), nil
}

func reviewResourceMatches(r Resource, g reviewSessionGrant) bool {
	return r.Kind == "EMPLOYEE_AGENT" && r.OwnerSubject == g.EmployeeID && r.EmployeeID == g.EmployeeID && r.Generation == 1 && slices.Contains([]string{"REGISTERED", "READY", "OFFLINE"}, r.State)
}

func rotateReviewChallenge(tx *gorm.DB, g reviewSessionGrant, challenge string) error {
	if validReviewSessionProof(g.Challenge) {
		// The resource ID includes an autostart prefix and exceeds the 32-character owner column.
		// Use the execution ID shared by the original and replacement grants.
		retired := IdempotencyRecord{KeyHash: retiredReviewKey(g.Challenge), Owner: g.ExecutionID, RequestHash: digest(g.ExecutionID), Response: "true", CreatedAt: now()}
		if err := tx.Create(&retired).Error; err != nil {
			return err
		}
	}
	stamp := now()
	row := tx.Model(&reviewSessionGrant{}).Where("challenge = ? AND redeem_by <= ? AND expires_at > ?", g.Challenge, stamp, stamp).Updates(map[string]any{"challenge": challenge, "credential_hash": nil, "redeem_by": earliestReviewSessionTime(stamp.Add(reviewSessionApprovalTTL), g.ExpiresAt)})
	if row.Error != nil {
		return row.Error
	}
	if row.RowsAffected != 1 {
		return fail("REVIEW_SESSION_APPROVAL_CONFLICT", 409)
	}
	return checkReviewChallenge(tx, challenge)
}

func resumeReviewResource(tx *gorm.DB, existing, want Resource, g reviewSessionGrant) error {
	if !reviewResourceMatches(existing, g) || existing.RuntimeVersion != want.RuntimeVersion || !slices.Equal(existing.Capabilities, want.Capabilities) {
		return fail("REVIEW_SESSION_RUNTIME_CONFLICT", 409)
	}
	// A stale READY row can be swept OFFLINE between redemption and the first
	// heartbeat. Require a fresh heartbeat for either previous state.
	if existing.State != "REGISTERED" {
		existing.State = "REGISTERED"
		existing.Revision++
		return saveRevision(tx, &existing)
	}
	return nil
}
