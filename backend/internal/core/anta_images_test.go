package core

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"gorm.io/gorm"
)

// Model the installed tables without providing an installation path in Core.
func seedRetiredImages(t *testing.T, db *gorm.DB, brand string) {
	t.Helper()
	if err := db.Migrator().CreateTable(&antaImageBinding{}, &antaImage{}); err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&antaImageBinding{Purpose: antaImageDirectory, BrandID: brand}).Error; err != nil {
		t.Fatal(err)
	}
}

func TestAntaImageEmployeeLifecycle(t *testing.T) {
	seed := testApp(t)
	const brand = "aaaa0000000000000000000000000001"
	const second = "bbbb0000000000000000000000000002"
	actions := []string{"view", "workbench.post"}
	mgWrite(t, seed, "POST", "/applications", map[string]any{"application_id": antaImageApp, "module_id": "P2", "name": "Synthetic images", "actions": actions}, 201)
	for _, bid := range []string{brand, second} {
		if err := seed.DB.Create(&Brand{ID: bid, Name: "Synthetic", Status: "ACTIVE", Epoch: 1, Revision: 1}).Error; err != nil {
			t.Fatal(err)
		}
		mgWrite(t, seed, "PUT", "/brands/"+bid+"/applications/"+antaImageApp, map[string]any{"module_id": "P2", "enabled": true, "expected_revision": 0, "reason": "fixture"}, 200)
	}
	for _, suffix := range []string{"", "/modules/P2"} {
		mgWrite(t, seed, "PUT", "/employees/user/brands/"+brand+suffix, map[string]any{"active": true, "expected_revision": 0, "expected_brand_epoch": 1, "reason": "fixture"}, 200)
	}
	mgWrite(t, seed, "POST", "/employees/user/grants", map[string]any{"brand_id": brand, "module_id": "P2", "application_id": antaImageApp, "actions": actions, "expected_revision": 1, "reason": "fixture"}, 201)
	cfg := seed.Config
	cfg.AntaImageBrandID = brand
	cfg.SharedNASRoot = t.TempDir()
	cfg.EnableLocal = false
	if _, err := NewApp(cfg, seed.DB, &MemoryVault{}, nil); err == nil {
		t.Fatal("unmigrated explicit binding allowed")
	}
	if seed.DB.Migrator().HasTable(&antaImage{}) || seed.DB.Migrator().HasTable(&antaImageBinding{}) {
		t.Fatal("startup installed retired tables")
	}
	seedRetiredImages(t, seed.DB, brand)
	a, err := NewApp(cfg, seed.DB, &MemoryVault{}, nil)
	if err != nil {
		t.Fatal(err)
	}
	other := cfg
	other.AntaImageBrandID = second
	if _, err := NewApp(other, seed.DB, &MemoryVault{}, nil); err == nil {
		t.Fatal("existing purpose reassigned")
	}

	token, csrf, id := newID(), newID(), newID()
	if err := a.DB.Create(&LoginSession{EmployeeID: "user", SessionHash: textHash(token), CSRFHash: textHash(csrf), Active: true, ExpiresAt: now().Add(time.Hour)}).Error; err != nil {
		t.Fatal(err)
	}
	path := "/api/core/v1/anta/workbench-images/" + id
	private := a.registerBAPEShops(http.DefaultClient, "https://fixture.invalid")
	check := func(h http.Handler, method, url string, want int) {
		t.Helper()
		r := httptest.NewRequest(method, url, nil)
		r.AddCookie(&http.Cookie{Name: sessionCookie, Value: token})
		r.AddCookie(&http.Cookie{Name: csrfCookie, Value: csrf})
		r.Header.Set("X-CSRF-Token", csrf)
		r.Header.Set("Origin", cfg.PublicOrigin)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != want {
			t.Fatalf("%s %s returned %d, want %d", method, url, w.Code, want)
		}
	}
	for _, handler := range []http.Handler{a, private} {
		check(handler, "GET", path, 404)
		check(handler, "GET", path+"/content", 404)
		want := 404
		if handler == a && basePlatformDelivery {
			want = 503
		}
		check(handler, "PUT", path, want)
	}
	for _, b := range []string{brand, second} {
		check(private, "GET", "/api/core/v1/me/permissions?module_id=P2&application_id=p2-dam&brand_id="+b, 403)
	}
	check(private, "GET", "/api/core/v1/audit-events", 404)
	var count int64
	if err := a.DB.Model(&antaImage{}).Count(&count).Error; err != nil || count != 0 {
		t.Fatal("closed route created an image", count, err)
	}
	cfg.AntaImageBrandID = ""
	disabled, err := NewApp(cfg, seed.DB, &MemoryVault{}, nil)
	if err != nil || !disabled.HasAntaImageMaintenance() {
		t.Fatal("disabling access stopped existing expiry", err)
	}
	check(disabled, "GET", path, 404)
	dir := filepath.Join(cfg.SharedNASRoot, antaImageDirectory)
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	cutoff := time.Date(2026, 1, 2, 12, 0, 0, 0, time.UTC)
	later := cutoff.Add(time.Hour)
	sum := textHash("fixture")
	expired := antaImage{Key: id + textHash("fixture-first"), Name: "first.png", SHA256: &sum, ExpiresAt: &cutoff}
	pending := antaImage{Key: newID() + textHash("fixture-second"), Name: "second.png", SHA256: &sum, ExpiresAt: &later}
	if err := a.DB.Create(&[]antaImage{expired, pending}).Error; err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{expired.Key, expired.Key + ".part", pending.Key} {
		if err := os.WriteFile(filepath.Join(dir, key), []byte("fixture"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	historical := filepath.Join(cfg.SharedNASRoot, newID())
	if err := os.WriteFile(historical, []byte("unrelated"), 0600); err != nil {
		t.Fatal(err)
	}
	sweep := func(at time.Time, remaining int) {
		t.Helper()
		disabled.antaImages.clock = func() time.Time { return at }
		if err := disabled.MaintainAntaImages(context.Background()); err != nil {
			t.Fatal(err)
		}
		entries, err := os.ReadDir(dir)
		if err != nil || len(entries) != remaining || remaining == 1 && entries[0].Name() != pending.Key {
			t.Fatal("unexpected disk contents after cleanup", entries, err)
		}
	}
	sweep(cutoff.Add(-time.Microsecond), 3)
	sweep(cutoff, 1)
	sweep(cutoff, 1)
	sweep(later, 0)
	if raw, err := os.ReadFile(historical); err != nil || string(raw) != "unrelated" {
		t.Fatal("historical data changed")
	}
	if err := checkHASchema(a.DB); err != nil {
		t.Fatal("legacy schema compatibility", err)
	}
	if err := Migrate(a.DB); err != nil {
		t.Fatal("general migration after image installation", err)
	}
	for _, original := range []antaImage{expired, pending} {
		var row antaImage
		if err := a.DB.Take(&row, "key = ?", original.Key).Error; err != nil || row.Name != original.Name || row.SHA256 != nil || row.ExpiresAt != nil {
			t.Fatal("expiry should preserve only the original ID and name", err)
		}
	}
}

func TestGeneralMigrationRejectsIncompleteAntaInstallation(t *testing.T) {
	a := testApp(t)
	if err := a.DB.Migrator().CreateTable(&antaImageBinding{}); err != nil {
		t.Fatal(err)
	}
	check := func(want string) {
		t.Helper()
		if err := Migrate(a.DB); err == nil || err.Error() != want {
			t.Fatalf("migration error = %v, want %s", err, want)
		}
	}
	check("MIGRATION_PARTIAL_REQUIRES_REVIEW")
	if err := a.DB.Migrator().CreateTable(&antaImage{}); err != nil {
		t.Fatal(err)
	}
	check("ANTA_IMAGE_SCOPE_MISSING")
	if err := a.DB.Create(&antaImageBinding{Purpose: antaImageDirectory, BrandID: newID()}).Error; err != nil {
		t.Fatal(err)
	}
	check("ANTA_IMAGE_SCOPE_UNREGISTERED")
	if err := a.DB.Migrator().DropTable(&antaImageBinding{}); err != nil {
		t.Fatal(err)
	}
	check("MIGRATION_PARTIAL_REQUIRES_REVIEW")
	if err := a.DB.Exec("CREATE TABLE unrelated_fixture (id int)").Error; err != nil {
		t.Fatal(err)
	}
	check("MIGRATION_UNKNOWN_TABLE")
}
