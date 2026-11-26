package core

import (
	"errors"
	"testing"
	"time"

	"gorm.io/gorm"
)

func fileUploadV3Database(t *testing.T) *gorm.DB {
	t.Helper()
	db := testApp(t).DB
	dropOperationReceiptSchema(t, db)
	if err := db.Migrator().DropTable(&BootstrapGate{}, &FileUploadIntent{}); err != nil {
		t.Fatal(err)
	}
	if err := db.Where("version IN ?", []string{fileUploadSchemaVersion, bootstrapSchemaVersion}).Delete(&SchemaMigration{}).Error; err != nil {
		t.Fatal(err)
	}
	return db
}

func TestFileUploadMigrationUpgradesV3AndPreservesPriorData(t *testing.T) {
	db := fileUploadV3Database(t)
	legacy := FileRecord{ID: "legacy-file", BrandID: "legacy-brand", StorageKey: newID(), LineageID: newID(), Version: 1}
	if err := db.Create(&legacy).Error; err != nil {
		t.Fatal(err)
	}
	if err := checkHASchema(db); err == nil {
		t.Fatal("HA accepted a v3 ledger before explicit migration")
	}
	for i := 0; i < 2; i++ {
		if err := Migrate(db); err != nil {
			t.Fatalf("migration run %d: %v", i+1, err)
		}
	}
	if err := checkHASchema(db); err != nil {
		t.Fatal(err)
	}
	var actual FileRecord
	if err := db.First(&actual, "id = ?", legacy.ID).Error; err != nil {
		t.Fatal(err)
	}
	if !actual.CreatedAt.Equal(legacy.CreatedAt) {
		t.Fatal("legacy file creation time changed")
	}
	actual.CreatedAt, legacy.CreatedAt = time.Time{}, time.Time{}
	if actual != legacy {
		t.Fatalf("legacy file metadata changed: %#v", actual)
	}

	reserved := FileUploadIntent{Slot: 1, StorageKey: newID(), ExpiresAt: now(), Phase: "STAGING"}
	if err := db.Create(&reserved).Error; err != nil {
		t.Fatal(err)
	}
	for _, duplicate := range []FileUploadIntent{
		{Slot: reserved.Slot, StorageKey: newID(), ExpiresAt: now(), Phase: "STAGING"},
		{Slot: 2, StorageKey: reserved.StorageKey, ExpiresAt: now(), Phase: "STAGING"},
	} {
		if err := db.Create(&duplicate).Error; !errors.Is(err, gorm.ErrDuplicatedKey) {
			t.Fatalf("slot or storage-key uniqueness was not enforced: %v", err)
		}
	}
}

func TestFileUploadMigrationRejectsPartialOrDamagedSchema(t *testing.T) {
	t.Run("table without ledger", func(t *testing.T) {
		db := fileUploadV3Database(t)
		if err := db.Migrator().CreateTable(&FileUploadIntent{}); err != nil {
			t.Fatal(err)
		}
		if err := Migrate(db); err == nil || err.Error() != "MIGRATION_PARTIAL_REQUIRES_REVIEW" {
			t.Fatalf("unrecorded DDL was not refused: %v", err)
		}
	})
	t.Run("ledger without table", func(t *testing.T) {
		db := testApp(t).DB
		if err := db.Migrator().DropTable(&FileUploadIntent{}); err != nil {
			t.Fatal(err)
		}
		if err := checkHASchema(db); err == nil {
			t.Fatal("HA accepted a missing upload table")
		}
		if err := Migrate(db); err == nil {
			t.Fatal("migration silently accepted a missing upload table")
		}
	})
	t.Run("nonunique key index", func(t *testing.T) {
		db := testApp(t).DB
		const index = "idx_file_upload_intents_storage_key"
		if err := db.Migrator().DropIndex(&FileUploadIntent{}, index); err != nil {
			t.Fatal(err)
		}
		if err := db.Exec("CREATE INDEX idx_file_upload_intents_storage_key ON file_upload_intents (storage_key)").Error; err != nil {
			t.Fatal(err)
		}
		if err := Migrate(db); err == nil {
			t.Fatal("migration accepted an index that does not enforce storage-key uniqueness")
		}
	})
}
