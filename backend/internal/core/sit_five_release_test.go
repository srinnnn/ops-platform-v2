package core

import (
	"strings"
	"testing"
)

func TestUnknownTablesBlockUpgradeAndRecovery(t *testing.T) {
	cfg := Config{Mode: "test", DatabaseDriver: "sqlite", DatabaseDSN: "file:" + newID() + "?mode=memory&cache=shared"}
	db, err := OpenDB(cfg, &MemoryVault{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { pool, _ := db.DB(); _ = pool.Close() })
	if err := db.AutoMigrate(&SchemaMigration{}); err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&SchemaMigration{Version: "0001_core_go"}).Error; err != nil {
		t.Fatal(err)
	}
	if tables, err := db.Migrator().GetTables(); err != nil || len(tables) != 1 || checkCoreTables(db, tables) != nil {
		t.Fatal("expected only a valid migration ledger", err)
	}
	if err := db.Exec("CREATE TABLE unrelated_fixture (id int PRIMARY KEY)").Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Exec("INSERT INTO unrelated_fixture (id) VALUES (73)").Error; err != nil {
		t.Fatal(err)
	}
	if err := Migrate(db); err == nil || err.Error() != "MIGRATION_UNKNOWN_TABLE" {
		t.Fatalf("unknown schema accepted on upgrade: %v", err)
	}
	if code, err := checkLegacyRecovery(db); err == nil || code != "REVIEW_COMPATIBLE_IMAGE_REQUIRED" {
		t.Fatal("unknown schema accepted on rollback", code, err)
	}
	var ids []int
	if err := db.Table("unrelated_fixture").Pluck("id", &ids).Error; err != nil || len(ids) != 1 || ids[0] != 73 {
		t.Fatal("refused operation changed unknown data", err)
	}
}

func TestPrivateFilesBlockLegacyRecovery(t *testing.T) {
	db := testApp(t).DB
	gate := couponRecoveryGate{
		active:     HAContract{ID: "core", SourceVersion: "active"},
		compatible: HAContract{ID: "core", SourceVersion: "compatible"},
		previous:   &HAContract{ID: "core", SourceVersion: "previous"},
	}
	for _, row := range []FileRecord{
		{ID: "ordinary-file", StorageKey: "ordinary", OriginalName: "standard.json", LineageID: "ordinary", Version: 1},
		{ID: "other-prefix", StorageKey: "other", LineageID: strings.TrimSuffix(couponTaskFileLineage, "-") + "ish", Version: 1},
	} {
		if err := db.Create(&row).Error; err != nil {
			t.Fatal(err)
		}
	}
	if code, err := checkLegacyRecovery(db); err != nil || code != "" {
		t.Fatal("ordinary files prevented recovery", code, err)
	}
	if err := db.Save(&gate.active).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Transaction(gate.allow); err != nil {
		t.Fatal("active registration refused private upload", err)
	}
	file := FileRecord{ID: "private-file", StorageKey: "private", LineageID: couponTaskFileLineage + "fixture", Version: 1, TaskID: "owned-task", CreatedBy: "owner"}
	if err := db.Create(&file).Error; err != nil {
		t.Fatal(err)
	}
	if code, err := checkLegacyRecovery(db); err == nil || code != "REVIEW_COMPATIBLE_IMAGE_REQUIRED" {
		t.Fatal("unsafe recovery with private file", code, err)
	}
	var registered HAContract
	if err := db.Take(&registered, "id = ?", "core").Error; err != nil || registered != gate.active {
		t.Fatal("failed recovery changed registration", err)
	}
	for _, next := range []HAContract{gate.compatible, *gate.previous} {
		if err := db.Save(&next).Error; err != nil {
			t.Fatal(err)
		}
		if err := db.Transaction(gate.allow); err != nil {
			t.Fatal("compatible registration refused private upload", err)
		}
	}
	stale := gate.active
	stale.ConfigDigest = "different"
	if err := db.Save(&stale).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Transaction(gate.allow); err == nil || err.Error() != "REVIEW_COMPATIBLE_IMAGE_REQUIRED" {
		t.Fatal("late private upload accepted on a different registration", err)
	}
	var saved FileRecord
	if err := db.Take(&saved, "id = ?", file.ID).Error; err != nil || saved.CreatedBy != file.CreatedBy ||
		saved.TaskID != file.TaskID || saved.StorageKey != file.StorageKey || saved.LineageID != file.LineageID {
		t.Fatal("protected file changed during recovery", err)
	}
}

func TestPrivateFilesBlockLegacyRecoveryAfterDeregistration(t *testing.T) {
	db := testApp(t).DB
	file := FileRecord{ID: "prior-file", StorageKey: "prior", LineageID: "retired-private-original", Version: 1}
	if err := db.Create(&file).Error; err != nil {
		t.Fatal(err)
	}
	if code, err := checkLegacyRecovery(db); err == nil || code != "REVIEW_COMPATIBLE_IMAGE_REQUIRED" {
		t.Fatal("former private lineage bypassed recovery guard", code, err)
	}
}
