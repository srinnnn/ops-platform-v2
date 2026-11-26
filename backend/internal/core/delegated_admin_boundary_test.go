package core

import (
	"testing"
	"time"
)

// Regression of the existing fail-closed implementation, not implementation
// of the unapproved proposed delegated management read model.
func TestDelegatedReadCurrentBoundaryRemainsClosed(t *testing.T) {
	for _, mode := range []string{"ordinary", "write_grant", "expired_grant", "revoked_grant", "old_brand_epoch", "parent_inactive", "module_inactive", "different_module"} {
		t.Run(mode, func(t *testing.T) {
			a := testApp(t)
			bid := mgSeed(t, a)
			if mode != "ordinary" {
				grant := mgAllow(t, a, bid, 1, nil, []string{"employee.grant.manage"})
				id := grant["grant_id"].(string)
				switch mode {
				case "expired_grant":
					if err := a.DB.Model(&Grant{}).Where("id = ?", id).Update("expires_at", now().Add(-time.Second)).Error; err != nil {
						t.Fatal(err)
					}
				case "revoked_grant":
					if err := a.DB.Model(&Grant{}).Where("id = ?", id).Update("status", "REVOKED").Error; err != nil {
						t.Fatal(err)
					}
				case "old_brand_epoch":
					if err := a.DB.Model(&Brand{}).Where("id = ?", bid).Update("epoch", 2).Error; err != nil {
						t.Fatal(err)
					}
				case "parent_inactive":
					if err := a.DB.Model(&BrandMembership{}).Where("employee_id = ? AND brand_id = ?", "user", bid).Update("active", false).Error; err != nil {
						t.Fatal(err)
					}
				case "module_inactive":
					if err := a.DB.Model(&ModuleMembership{}).Where("employee_id = ? AND brand_id = ?", "user", bid).Update("active", false).Error; err != nil {
						t.Fatal(err)
					}
				case "different_module":
					if err := a.DB.Model(&Grant{}).Where("id = ?", id).Update("module_id", "P2").Error; err != nil {
						t.Fatal(err)
					}
				}
			}
			before := cvBusinessSnapshot(t, a)
			for _, path := range mrPaths(bid) {
				mgRequest(t, a, "GET", path, "user", "", nil, 403)
				mgRequest(t, a, "GET", path, "admin", "", nil, 200)
			}
			// Invalid targets outside the actor's management range do not disclose
			// whether another employee/brand exists.
			mgRequest(t, a, "GET", "/employees/unseen/brand-memberships?brand_id=unseen", "user", "", nil, 403)
			cvAssertBusinessUnchanged(t, a, before)
			if cvLedgerCount(t, a) != 0 {
				t.Fatal("refused or first-page read consumed cursor")
			}
		})
	}
}
