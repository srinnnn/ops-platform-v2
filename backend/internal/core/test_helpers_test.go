package core

import (
	"gorm.io/gorm"
	"testing"
	"time"
)

func testApp(t *testing.T) *App {
	t.Helper()
	c := Config{Mode: "test", DatabaseDriver: "sqlite", DatabaseDSN: "file:" + newID() + "?mode=memory&cache=shared", EnableLocal: true, StorageRoot: t.TempDir(), PublicOrigin: "https://portal.example.test"}
	_ = c.Validate()
	db, e := OpenDB(c, &MemoryVault{})
	if e != nil {
		t.Fatal(e)
	}
	if e = Migrate(db); e != nil {
		t.Fatal(e)
	}
	provider := &SyntheticIdentity{Principals: map[string]Principal{"admin": {Subject: "admin", Kind: "employee", EmployeeID: "admin"}, "user": {Subject: "user", Kind: "employee", EmployeeID: "user"}}}
	if e = db.Transaction(func(tx *gorm.DB) error {
		return tx.Create(&[]Employee{{ID: "admin", Name: "合成管理员", Status: "ACTIVE", Superadmin: true, Revision: 1}, {ID: "user", Name: "合成员工", Status: "ACTIVE", Revision: 1}}).Error
	}); e != nil {
		t.Fatal(e)
	}
	a, e := NewApp(c, db, &MemoryVault{}, provider)
	if e != nil {
		t.Fatal(e)
	}
	t.Cleanup(func() { s, _ := db.DB(); _ = s.Close() })
	return a
}

func syntheticGrantStart() *time.Time { at := time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC); return &at }
