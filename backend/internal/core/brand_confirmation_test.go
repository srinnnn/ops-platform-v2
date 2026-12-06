package core

import (
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
)

func TestBrandConfirmationRequiresExplicitAdminReapproval(t *testing.T) {
	a := testApp(t)
	bid := mgSeed(t, a)
	if err := a.DB.Model(&BrandMembership{}).Where("employee_id = ? AND brand_id = ?", "user", bid).Update("confirmed", false).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := mgBrandAccess(a.DB, Principal{Kind: "employee", Subject: "user", EmployeeID: "user"}, bid); err == nil {
		t.Fatal("legacy brand membership accepted")
	}
	m, err := managementBrandMember(a.DB, Employee{ID: "user", Status: "ACTIVE"}, Brand{ID: bid, Status: "ACTIVE", Epoch: 1})
	if err != nil || m.Effective {
		t.Fatalf("legacy member presented as effective: %+v %v", m, err)
	}
	path := "/employees/user/brands/" + bid
	body := map[string]any{"active": true, "expected_revision": 1, "expected_brand_epoch": 1, "reason": "explicit approval"}
	first := mgRequest(t, a, "PUT", path, "admin", "confirm-brand", body, 200)
	second := mgRequest(t, a, "PUT", path, "admin", "confirm-brand", body, 200)
	if first["revision"] != second["revision"] || first["confirmed"] != true {
		t.Fatalf("confirmation replay changed: %v %v", first, second)
	}
	if _, err := mgBrandAccess(a.DB, Principal{Kind: "employee", Subject: "user", EmployeeID: "user"}, bid); err != nil {
		t.Fatal(err)
	}
}
func TestBrandConfirmationUpgradeFrom0016PreservesHistory(t *testing.T) {
	a := testApp(t)
	bid := mgSeed(t, a)
	if err := a.DB.Where("version = ?", brandConfirmationSchemaVersion).Delete(&SchemaMigration{}).Error; err != nil {
		t.Fatal(err)
	}
	if err := a.DB.Migrator().DropColumn(&ModuleMembership{}, "Confirmed"); err != nil {
		t.Fatal(err)
	}
	if err := a.DB.Migrator().DropColumn(&BrandMembership{}, "Confirmed"); err != nil {
		t.Fatal(err)
	}
	if err := checkHASchema(a.DB); err == nil {
		t.Fatal("HA accepted missing confirmation migration")
	}
	if err := Migrate(a.DB); err != nil {
		t.Fatal(err)
	}
	var member BrandMembership
	if err := a.DB.First(&member, "employee_id = ? AND brand_id = ?", "user", bid).Error; err != nil {
		t.Fatal(err)
	}
	if member.Confirmed || !member.Active || member.Revision != 1 {
		t.Fatalf("historical membership changed: %+v", member)
	}
	var row SchemaMigration
	if err := a.DB.First(&row, "version = ?", grantValiditySchemaVersion).Error; err != nil {
		t.Fatal("0016 lost", err)
	}
	if err := checkHASchema(a.DB); err != nil {
		t.Fatal(err)
	}
	if err := Migrate(a.DB); err != nil {
		t.Fatal(err)
	}
}

func TestBrandConfirmationDoesNotReactivateLegacyModule(t *testing.T) {
	a := testApp(t)
	bid := mgSeed(t, a)
	mgAllow(t, a, bid, 1, nil, []string{"view"})
	if err := a.DB.Model(&BrandMembership{}).Where("employee_id = ? AND brand_id = ?", "user", bid).Update("confirmed", false).Error; err != nil {
		t.Fatal(err)
	}
	if err := a.DB.Model(&ModuleMembership{}).Where("employee_id = ? AND brand_id = ?", "user", bid).Update("confirmed", false).Error; err != nil {
		t.Fatal(err)
	}
	brandPath := "/employees/user/brands/" + bid
	mgRequest(t, a, "PUT", brandPath, "admin", "confirm-brand-only", map[string]any{"active": true, "expected_revision": 1, "expected_brand_epoch": 1, "reason": "approve brand"}, 200)
	if mgPermissions(t, a, bid)["view"] {
		t.Fatal("brand confirmation reactivated historical module")
	}
	mgRequest(t, a, "PUT", brandPath+"/modules/P1", "admin", "confirm-module", map[string]any{"active": true, "expected_revision": 1, "expected_brand_epoch": 1, "reason": "approve module"}, 200)
	if !mgPermissions(t, a, bid)["view"] {
		t.Fatal("explicitly confirmed module grant did not work")
	}
}

func TestBrandConfirmationConcurrentRevisionFence(t *testing.T) {
	a := testApp(t)
	bid := mgSeed(t, a)
	if err := a.DB.Model(&BrandMembership{}).Where("employee_id = ? AND brand_id = ?", "user", bid).Update("confirmed", false).Error; err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	codes := make(chan int, 2)
	for _, key := range []string{"concurrent-one", "concurrent-two"} {
		wg.Add(1)
		go func(key string) {
			defer wg.Done()
			req := httptest.NewRequest("PUT", "/api/core/v1/employees/user/brands/"+bid, strings.NewReader(`{"active":true,"expected_revision":1,"expected_brand_epoch":1,"reason":"approve"}`))
			req.Header.Set("X-Synthetic-Identity", "admin")
			req.Header.Set("Idempotency-Key", key)
			req.Header.Set("Content-Type", "application/json")
			w := httptest.NewRecorder()
			a.ServeHTTP(w, req)
			codes <- w.Code
		}(key)
	}
	wg.Wait()
	close(codes)
	var success int
	for code := range codes {
		if code == 200 {
			success++
		} else if code != 409 && code != 503 {
			t.Fatalf("unexpected status %d", code)
		}
	}
	var m BrandMembership
	if err := a.DB.First(&m, "employee_id = ? AND brand_id = ?", "user", bid).Error; err != nil {
		t.Fatal(err)
	}
	if success != 1 || !m.Confirmed || m.Revision != 2 {
		t.Fatalf("concurrent confirmations applied incorrectly: successes=%d member=%+v", success, m)
	}
}

func TestBrandConfirmationRejectsUnsafeColumnDefinitions(t *testing.T) {
	for _, table := range []string{"brand_memberships", "module_memberships"} {
		for _, tc := range []struct{ name, definition string }{
			{"wrong_type", "TEXT"},
			{"default_true", "NUMERIC DEFAULT 1"},
			{"not_nullable", "NUMERIC NOT NULL DEFAULT 0"},
		} {
			t.Run(table+"/"+tc.name, func(t *testing.T) {
				a := testApp(t)
				if err := a.DB.Exec("ALTER TABLE " + table + " DROP COLUMN confirmed").Error; err != nil {
					t.Fatal(err)
				}
				if err := a.DB.Exec("ALTER TABLE " + table + " ADD COLUMN confirmed " + tc.definition).Error; err != nil {
					t.Fatal(err)
				}
				if err := validateBrandConfirmationSchema(a.DB); err == nil || err.Error() != "BRAND_CONFIRMATION_SCHEMA_INVALID" {
					t.Fatalf("unsafe column accepted: %v", err)
				}
				if err := checkHASchema(a.DB); err == nil {
					t.Fatal("HA accepted unsafe column")
				}
				if err := Migrate(a.DB); err == nil {
					t.Fatal("migration accepted unsafe column")
				}
			})
		}
	}
}

func TestPostgresConfirmationMetadataContract(t *testing.T) {
	if !safeConfirmationColumn("bool", "bool", true, true, false) {
		t.Fatal("PostgreSQL bool metadata rejected")
	}
	for _, tc := range []struct {
		typ                         string
		nullable, known, hasDefault bool
	}{
		{"text", true, true, false}, {"bool", false, true, false}, {"bool", true, false, false}, {"bool", true, true, true},
	} {
		if safeConfirmationColumn("bool", tc.typ, tc.nullable, tc.known, tc.hasDefault) {
			t.Fatalf("unsafe metadata accepted: %+v", tc)
		}
	}
}
