package core

import (
	"errors"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"
	"net"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"
)

func TestSyntheticPGReview(t *testing.T) {
	if os.Getenv("OPS_SYNTHETIC_PG_TEST") != "1" {
		t.Skip("explicit synthetic PostgreSQL opt-in required")
	}
	raw := os.Getenv("OPS_SYNTHETIC_PG_URL")
	u, parseErr := url.Parse(raw)
	if parseErr != nil || u == nil || (u.Scheme != "postgres" && u.Scheme != "postgresql") || u.RawQuery != "" || u.Fragment != "" || u.Opaque != "" {
		t.Fatal("invalid synthetic database URL")
	}
	ip := net.ParseIP(u.Hostname())
	if ip == nil || !ip.IsLoopback() || !strings.HasPrefix(strings.TrimPrefix(u.Path, "/"), "ops_core_test_") || strings.Contains(strings.TrimPrefix(u.Path, "/"), "/") {
		t.Fatal("refusing non-loopback or non-synthetic database")
	}
	db, err := gorm.Open(postgres.Open(raw), &gorm.Config{})
	if err != nil {
		t.Fatal("synthetic PostgreSQL connection failed")
	}
	tables, err := db.Migrator().GetTables()
	if err != nil || len(tables) != 0 {
		t.Fatal("synthetic test requires empty database")
	}
	if err = Migrate(db); err != nil {
		t.Fatalf("fresh: %v", err)
	}
	t.Log("fresh PASS")
	if err = db.Create(&Grant{ID: "synthetic-legacy", Status: "ACTIVE"}).Error; err != nil {
		t.Fatal(err)
	}
	if err = db.Where("version = ?", grantValiditySchemaVersion).Delete(&SchemaMigration{}).Error; err != nil {
		t.Fatal(err)
	}
	if err = db.Migrator().DropColumn(&Grant{}, "StartsAt"); err != nil {
		t.Fatal(err)
	}
	if err = Migrate(db); err != nil {
		t.Fatalf("upgrade: %v", err)
	}
	var g Grant
	if err = db.First(&g, "id = ?", "synthetic-legacy").Error; err != nil || g.StartsAt != nil || g.Status != "ACTIVE" {
		t.Fatalf("preservation: %#v %v", g, err)
	}
	t.Log("upgrade and preservation PASS")
	if err = Migrate(db); err != nil {
		t.Fatalf("repeat: %v", err)
	}
	t.Log("repeat PASS")
	sqlDB, _ := db.DB()
	conn, err := sqlDB.Conn(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	if _, err = conn.ExecContext(t.Context(), "SELECT pg_advisory_lock(730020)"); err != nil {
		t.Fatal(err)
	}
	err = Migrate(db)
	if err == nil || err.Error() != "MIGRATION_ALREADY_RUNNING" {
		t.Fatalf("lock: %v", err)
	}
	conn.ExecContext(t.Context(), "SELECT pg_advisory_unlock(730020)")
	t.Log("competing lock PASS")
	if err = db.Where("version = ?", grantValiditySchemaVersion).Delete(&SchemaMigration{}).Error; err != nil {
		t.Fatal(err)
	}
	if err = Migrate(db); err == nil || err.Error() != "GRANT_VALIDITY_PARTIAL_REQUIRES_REVIEW" {
		t.Fatalf("partial: %v", err)
	}
	t.Log("partial DDL rejected PASS")
}

func TestSyntheticPG0017Upgrade(t *testing.T) {
	if os.Getenv("OPS_SYNTHETIC_PG_TEST") != "1" {
		t.Skip("explicit synthetic PostgreSQL opt-in required")
	}
	raw := os.Getenv("OPS_SYNTHETIC_PG_URL")
	u, parseErr := url.Parse(raw)
	if parseErr != nil || u == nil || (u.Scheme != "postgres" && u.Scheme != "postgresql") || u.RawQuery != "" || u.Fragment != "" || u.Opaque != "" {
		t.Fatal("invalid synthetic database URL")
	}
	ip := net.ParseIP(u.Hostname())
	if ip == nil || !ip.IsLoopback() || !strings.HasPrefix(strings.TrimPrefix(u.Path, "/"), "ops_core_test_") || strings.Contains(strings.TrimPrefix(u.Path, "/"), "/") {
		t.Fatal("refusing non-loopback or non-synthetic database")
	}
	db, err := gorm.Open(postgres.Open(raw), &gorm.Config{})
	if err != nil {
		t.Fatal("synthetic PostgreSQL connection failed")
	}
	tables, err := db.Migrator().GetTables()
	if err != nil || len(tables) != 0 {
		t.Fatal("synthetic test requires empty database")
	}
	if err = Migrate(db); err != nil {
		t.Fatalf("fresh %v", err)
	}
	b := BrandMembership{EmployeeID: "fixture", BrandID: "brand", Epoch: 1, Active: true, Confirmed: true, Revision: 1}
	m := ModuleMembership{EmployeeID: "fixture", BrandID: "brand", ModuleID: "P1", Epoch: 1, Active: true, Confirmed: true, Revision: 1}
	if err = db.Create(&b).Error; err != nil {
		t.Fatal(err)
	}
	if err = db.Create(&m).Error; err != nil {
		t.Fatal(err)
	}
	downgrade := func(pre16 bool) {
		t.Helper()
		if err = db.Where("version = ?", brandConfirmationSchemaVersion).Delete(&SchemaMigration{}).Error; err != nil {
			t.Fatal(err)
		}
		if err = db.Migrator().DropColumn(&BrandMembership{}, "Confirmed"); err != nil {
			t.Fatal(err)
		}
		if err = db.Migrator().DropColumn(&ModuleMembership{}, "Confirmed"); err != nil {
			t.Fatal(err)
		}
		if pre16 {
			if err = db.Where("version = ?", grantValiditySchemaVersion).Delete(&SchemaMigration{}).Error; err != nil {
				t.Fatal(err)
			}
			if err = db.Migrator().DropColumn(&Grant{}, "StartsAt"); err != nil {
				t.Fatal(err)
			}
		}
	}
	check := func() {
		t.Helper()
		var b BrandMembership
		var m ModuleMembership
		if err = db.First(&b, "employee_id = ? AND brand_id = ?", "fixture", "brand").Error; err != nil {
			t.Fatal(err)
		}
		if err = db.First(&m, "employee_id = ? AND brand_id = ? AND module_id = ?", "fixture", "brand", "P1").Error; err != nil {
			t.Fatal(err)
		}
		if !b.Active || b.Confirmed || !m.Active || m.Confirmed || b.Revision != 1 || m.Revision != 1 {
			t.Fatalf("old memberships not preserved unconfirmed: %#v %#v", b, m)
		}
	}
	downgrade(false)
	if err = Migrate(db); err != nil {
		t.Fatalf("0016 to 0017: %v", err)
	}
	check()
	t.Log("0016 to 0017 and historical preservation PASS")
	if err = db.Model(&BrandMembership{}).Where("employee_id = ?", "fixture").Update("confirmed", true).Error; err != nil {
		t.Fatal(err)
	}
	var m1 ModuleMembership
	if err = db.First(&m1, "employee_id = ?", "fixture").Error; err != nil || m1.Confirmed {
		t.Fatal("brand confirmation changed module confirmation")
	}
	t.Log("independent confirmation PASS")
	downgrade(true)
	if err = Migrate(db); err != nil {
		t.Fatalf("pre0016 to 0017: %v", err)
	}
	check()
	t.Log("pre0016 to 0017 PASS")
	if err = Migrate(db); err != nil {
		t.Fatalf("repeat: %v", err)
	}
	check()
	t.Log("repeat PASS")
	for _, probe := range []struct{ name, change, restore string }{
		{"bad default", "ALTER TABLE module_memberships ALTER COLUMN confirmed SET DEFAULT true", "ALTER TABLE module_memberships ALTER COLUMN confirmed DROP DEFAULT"},
		{"bad type", "ALTER TABLE module_memberships ALTER COLUMN confirmed TYPE text USING confirmed::text", "ALTER TABLE module_memberships ALTER COLUMN confirmed TYPE boolean USING confirmed::boolean"},
		{"not null", "ALTER TABLE module_memberships ALTER COLUMN confirmed SET NOT NULL", "ALTER TABLE module_memberships ALTER COLUMN confirmed DROP NOT NULL"},
	} {
		if probe.name == "not null" {
			if e := db.Exec("UPDATE module_memberships SET confirmed = false WHERE confirmed IS NULL").Error; e != nil {
				t.Fatal(e)
			}
		}
		if e := db.Exec(probe.change).Error; e != nil {
			t.Fatalf("%s setup: %v", probe.name, e)
		}
		if e := Migrate(db); e == nil || e.Error() != "BRAND_CONFIRMATION_SCHEMA_INVALID" {
			t.Fatalf("%s not rejected: %v", probe.name, e)
		}
		if e := db.Exec(probe.restore).Error; e != nil {
			t.Fatalf("%s restore: %v", probe.name, e)
		}
		if e := Migrate(db); e != nil {
			t.Fatalf("%s restored schema rejected: %v", probe.name, e)
		}
		t.Log(probe.name, "rejected PASS")
	}
	t.Run("workflow template 0018", func(t *testing.T) {
		if err := MigrateWorkflowTemplates(db); err != nil {
			t.Fatal(err)
		}
		item := workflowTemplate{ID: "synthetic-template", Owner: "fixture", Visibility: "personal", BrandID: "brand", ModuleID: "P1", ApplicationID: "synthetic-app", Name: "Synthetic template", Revision: 1, CreatedAt: now()}
		if err := db.Create(&item).Error; err != nil {
			t.Fatal(err)
		}
		if err := Migrate(db); err != nil {
			t.Fatal(err)
		}
		if err := MigrateWorkflowTemplates(db); err != nil {
			t.Fatal(err)
		}
		var persisted workflowTemplate
		if err := db.Take(&persisted, "id = ?", item.ID).Error; err != nil || persisted.Name != item.Name {
			t.Fatalf("template not preserved: %#v %v", persisted, err)
		}
		if err := checkHASchema(db); err != nil {
			t.Fatal(err)
		}
	})
	t.Run("company template publication rechecks concurrent demotion", func(t *testing.T) {
		const actor = "synthetic-template-admin"
		const brand = "synthetic-template-brand"
		const application = "synthetic-template-app"
		for _, seed := range []any{
			&Employee{ID: actor, Name: "Synthetic admin", Status: "ACTIVE", Superadmin: true, Revision: 1},
			&Brand{ID: brand, Name: "Synthetic brand", Status: "ACTIVE", Epoch: 1},
			&Application{ID: application, ModuleID: "P1", Name: "Synthetic application", Active: true, Actions: []string{"view"}},
			&BrandApplication{BrandID: brand, ApplicationID: application, Active: true},
			&BrandMembership{EmployeeID: actor, BrandID: brand, Epoch: 1, Active: true, Confirmed: true},
			&ModuleMembership{EmployeeID: actor, BrandID: brand, ModuleID: "P1", Epoch: 1, Active: true, Confirmed: true},
			&Grant{ID: "synthetic-template-viewer", EmployeeID: actor, BrandID: brand, ApplicationID: application, ModuleID: "P1", Epoch: 1, Status: "ACTIVE", Actions: []string{"view"}, StartsAt: syntheticGrantStart()},
		} {
			if err := db.Create(seed).Error; err != nil {
				t.Fatal(err)
			}
		}
		demotion := db.Begin()
		defer demotion.Rollback()
		if err := demotion.Model(&Employee{}).Where("id = ?", actor).Update("superadmin", false).Error; err != nil {
			t.Fatal(err)
		}
		done := make(chan error, 1)
		go func() {
			request := httptest.NewRequest("POST", "/api/core/v1/me/workflow-templates", strings.NewReader(`{"name":"Synthetic company template","scope":"company","brand_id":"synthetic-template-brand","application_id":"synthetic-template-app"}`))
			request.Header.Set("Idempotency-Key", "synthetic-concurrent-template")
			done <- coreTransaction(db, func(tx *gorm.DB) error {
				_, err := createWorkflowTemplate(tx, request, Principal{Kind: "employee", Subject: actor, EmployeeID: actor})
				return err
			})
		}()
		deadline := time.Now().Add(3 * time.Second)
		for {
			select {
			case result := <-done:
				t.Fatalf("template write did not wait for employee demotion: %v", result)
			default:
			}
			var waiting int64
			if err := db.Raw(`SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%FOR UPDATE%' AND query LIKE '%employees%'`).Scan(&waiting).Error; err != nil {
				t.Fatal(err)
			}
			if waiting > 0 {
				break
			}
			if time.Now().After(deadline) {
				t.Fatal("template write did not acquire the employee row lock")
			}
			time.Sleep(15 * time.Millisecond)
		}
		if err := demotion.Commit().Error; err != nil {
			t.Fatal(err)
		}
		select {
		case err := <-done:
			var denied *APIError
			if !errors.As(err, &denied) || denied.Status != 403 {
				t.Fatalf("demoted employee published a company template: %v", err)
			}
		case <-time.After(3 * time.Second):
			t.Fatal("template write did not resume after demotion")
		}
	})

	if err = db.Where("version = ?", brandConfirmationSchemaVersion).Delete(&SchemaMigration{}).Error; err != nil {
		t.Fatal(err)
	}
	if err = Migrate(db); err == nil || err.Error() != "BRAND_CONFIRMATION_PARTIAL_REQUIRES_REVIEW" {
		t.Fatalf("partial: %v", err)
	}
	t.Log("partial DDL rejected PASS")
}
