package core

import (
	"testing"
)

func TestHAMigrationUpgradeAndUnknownRefusal(t *testing.T) {
	c := Config{Mode: "test", DatabaseDriver: "sqlite", DatabaseDSN: "file:" + newID() + "?mode=memory&cache=shared"}
	db, err := OpenDB(c, &MemoryVault{})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { s, _ := db.DB(); s.Close() }()
	if err = db.AutoMigrate(append(modelList(), &SchemaMigration{})...); err != nil {
		t.Fatal(err)
	}
	if err = db.Migrator().DropColumn(&ModuleMembership{}, "Confirmed"); err != nil {
		t.Fatal(err)
	}
	if err = db.Migrator().DropColumn(&BrandMembership{}, "Confirmed"); err != nil {
		t.Fatal(err)
	}
	if err = db.Migrator().DropColumn(&Grant{}, "StartsAt"); err != nil {
		t.Fatal(err)
	}
	if err = db.Create(&SchemaMigration{Version: "0001_core_go", AppliedAt: now()}).Error; err != nil {
		t.Fatal(err)
	}
	if err = Migrate(db); err != nil {
		t.Fatal("0001 upgrade", err)
	}
	if err = Migrate(db); err != nil {
		t.Fatal("known no-op", err)
	}
	if err = db.Create(&SchemaMigration{Version: "unknown-future", AppliedAt: now()}).Error; err != nil {
		t.Fatal(err)
	}
	if err = Migrate(db); err == nil {
		t.Fatal("unknown version accepted")
	}
}
func TestHAMigrationRejectsUnknownNonemptyAndPartial(t *testing.T) {
	for _, partial := range []bool{false, true} {
		c := Config{Mode: "test", DatabaseDriver: "sqlite", DatabaseDSN: "file:" + newID() + "?mode=memory&cache=shared"}
		db, err := OpenDB(c, &MemoryVault{})
		if err != nil {
			t.Fatal(err)
		}
		if partial {
			if err = db.AutoMigrate(append(modelList(), &SchemaMigration{}, &CursorConsumption{})...); err != nil {
				t.Fatal(err)
			}
			db.Create(&SchemaMigration{Version: "0001_core_go", AppliedAt: now()})
		} else {
			db.Exec("CREATE TABLE unrelated (id TEXT)")
		}
		if err = Migrate(db); err == nil {
			t.Fatal("unknown/partial migration accepted", partial)
		}

		s, _ := db.DB()
		s.Close()
	}
}
