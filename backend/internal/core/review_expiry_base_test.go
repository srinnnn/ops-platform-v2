//go:build baseplatform

package core

import (
	"context"
	"testing"
	"time"
)

func TestDispatchExpiredLeaseKeepsOwnership(t *testing.T) {
	for _, tc := range []struct {
		name, brand                 string
		live, changedFence, foreign bool
	}{
		{"expired", "11111111111111111111111111111111", false, false, false},
		{"expired PARTNER", "22222222222222222222222222222222", false, false, false},
		{"renewed", "11111111111111111111111111111111", true, false, false},
		{"different fence", "11111111111111111111111111111111", false, true, false},
		{"unrelated application", "11111111111111111111111111111111", false, false, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newReleasedReviewFixture(t, tc.brand)
			db := f.a.DB
			id := f.queue(t, "expiredlease")
			var ex Execution
			if err := db.Take(&ex, "id = ?", id).Error; err != nil {
				t.Fatal(err)
			}
			res := Resource{ID: newID(), EmployeeID: ex.EmployeeID, Kind: "EMPLOYEE_AGENT", State: "BUSY", Generation: 1, Revision: 1}
			if err := db.Create(&res).Error; err != nil {
				t.Fatal(err)
			}
			until := now().Add(-time.Minute)
			if tc.live {
				until = now().Add(time.Minute)
			}
			ex.LeaseID, ex.ResourceID, ex.State, ex.Fence, ex.LeaseExpiresAt = newID(), res.ID, "RUNNING", 4, &until
			if tc.foreign {
				ex.Envelope["application_id"] = "other"
			}
			if err := db.Save(&ex).Error; err != nil {
				t.Fatal(err)
			}
			account := AccountLock{AccountRef: ex.AccountRef, ExecutionID: id, Fence: ex.Fence}
			if tc.changedFence {
				account.Fence++
			}
			if err := db.Create(&account).Error; err != nil {
				t.Fatal(err)
			}
			for range 2 {
				if err := f.a.ReconcileReviewLeases(context.Background()); err != nil {
					t.Fatal(err)
				}
			}
			var after Execution
			var resource Resource
			var held AccountLock
			if db.Take(&after, "id = ?", id).Error != nil || db.Take(&resource, "id = ?", res.ID).Error != nil || db.Take(&held, "account_ref = ?", account.AccountRef).Error != nil {
				t.Fatal("missing state")
			}
			if held != account || after.ClosureState != "" || after.ResultRef != "" {
				t.Fatal("expiry must preserve ownership and evidence")
			}
			var n int64
			if err := db.Model(&AuditEvent{}).Where("action = ?", "automation.expiry").Count(&n).Error; err != nil {
				t.Fatal(err)
			}
			if tc.live || tc.changedFence || tc.foreign {
				if after.State != "RUNNING" || resource.State != "BUSY" || n != 0 {
					t.Fatal("unexpected transition", after.State, resource.State, n)
				}
			} else if after.State != "OUTCOME_UNKNOWN" || resource.State != "QUARANTINED" || n != 1 || after.Revision != ex.Revision+1 {
				t.Fatal(after.State, resource.State, n, after.Revision)
			}
		})
	}
}
