package core

import (
	"testing"

	"gorm.io/gorm"
)

func brandLegacySchema(t *testing.T) *gorm.DB {
	t.Helper()
	a := testApp(t)
	db := a.DB
	dropOperationReceiptSchema(t, db)
	if err := db.Where("version IN ?", []string{brandSchemaVersion, fileUploadSchemaVersion, bootstrapSchemaVersion}).Delete(&SchemaMigration{}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Migrator().DropTable(&BootstrapGate{}, &BrandSearchClaim{}, &FileUploadIntent{}); err != nil {
		t.Fatal(err)
	}
	for _, column := range brandMasterColumns {
		if err := db.Migrator().DropColumn(&Brand{}, column); err != nil {
			t.Fatal(err)
		}
	}
	return db
}

func TestBrandMigrationLegacyUpgradePreservesIdentityAndPermissions(t *testing.T) {
	db := brandLegacySchema(t)
	if err := db.Exec("INSERT INTO brands (id, name, status, epoch, revision) VALUES (?, ?, ?, ?, ?)", "legacy-brand", "Legacy Synthetic", "INACTIVE", 7, 19).Error; err != nil {
		t.Fatal(err)
	}
	membership := BrandMembership{EmployeeID: "user", BrandID: "legacy-brand", Epoch: 6, Active: true, Revision: 8}
	if err := db.Create(&membership).Error; err != nil {
		t.Fatal(err)
	}
	if err := Migrate(db); err != nil {
		t.Fatal(err)
	}
	var b Brand
	if err := db.First(&b, "id = ?", "legacy-brand").Error; err != nil {
		t.Fatal(err)
	}
	if b.ID != "legacy-brand" || b.Name != "Legacy Synthetic" || b.Status != "INACTIVE" || b.Epoch != 7 || b.Revision != 19 || b.VerificationStatus != "PENDING" || b.OfficialName != nil || len(b.Aliases) != 0 {
		t.Fatalf("legacy data changed: %#v", b)
	}
	var actual BrandMembership
	if err := db.First(&actual, "employee_id = ? AND brand_id = ?", "user", b.ID).Error; err != nil || actual != membership {
		t.Fatal("membership changed", err, actual)
	}
	var claim BrandSearchClaim
	if err := db.First(&claim, "key_hash = ?", digest(brandKey(b.Name))).Error; err != nil || claim.Owner != b.ID {
		t.Fatal("name reservation missing", err)
	}
	var count int64
	if err := db.Model(&Brand{}).Count(&count).Error; err != nil || count != 1 {
		t.Fatal("candidates imported", err, count)
	}
	if err := Migrate(db); err != nil {
		t.Fatal("known no-op", err)
	}
}

func TestBrandMigrationConflictAndInvalidPreflightWithoutDDL(t *testing.T) {
	for _, names := range [][]string{{"Same Synthetic", " same   SYNTHETIC "}, {" "}} {
		t.Run(names[0], func(t *testing.T) {
			db := brandLegacySchema(t)
			for i, name := range names {
				if err := db.Exec("INSERT INTO brands (id, name, status, epoch, revision) VALUES (?, ?, ?, ?, ?)", []string{"legacy-one", "legacy-two"}[i], name, "ACTIVE", 1, 1).Error; err != nil {
					t.Fatal(err)
				}
			}
			if err := Migrate(db); err == nil {
				t.Fatal("invalid legacy data accepted")
			}
			if db.Migrator().HasTable(&BrandSearchClaim{}) {
				t.Fatal("claims DDL before preflight")
			}
			for _, column := range brandMasterColumns {
				if db.Migrator().HasColumn(&Brand{}, column) {
					t.Fatal("column DDL before preflight", column)
				}
			}
			var n int64
			db.Model(&SchemaMigration{}).Where("version = ?", brandSchemaVersion).Count(&n)
			if n != 0 {
				t.Fatal("failed upgrade recorded")
			}
		})
	}
}

func TestBrandMigrationPartialAndIncompleteRefused(t *testing.T) {
	t.Run("partial", func(t *testing.T) {
		db := brandLegacySchema(t)
		if err := db.Migrator().AddColumn(&Brand{}, "OfficialName"); err != nil {
			t.Fatal(err)
		}
		if err := Migrate(db); err == nil {
			t.Fatal("partial DDL auto repaired")
		}
	})
	t.Run("incomplete-current", func(t *testing.T) {
		a := testApp(t)
		if err := a.DB.Migrator().DropColumn(&Brand{}, "OfficialName"); err != nil {
			t.Fatal(err)
		}
		if err := Migrate(a.DB); err == nil {
			t.Fatal("current incomplete schema accepted")
		}
	})
	t.Run("missing-index", func(t *testing.T) {
		a := testApp(t)
		if err := a.DB.Migrator().DropIndex(&BrandSearchClaim{}, "idx_brand_search_claims_owner"); err != nil {
			t.Fatal(err)
		}
		if err := Migrate(a.DB); err == nil {
			t.Fatal("current incomplete index accepted")
		}
	})
}
