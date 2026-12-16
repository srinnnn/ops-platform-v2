package core

import (
	"bytes"
	"context"
	"encoding/json"
	"image"
	"image/jpeg"
	"image/png"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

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
	if err := MigrateAntaImages(seed.DB, newID()); err == nil {
		t.Fatal("unregistered brand accepted")
	}
	for i := 0; i < 2; i++ {
		if err := MigrateAntaImages(seed.DB, brand); err != nil {
			t.Fatal(err)
		}
	}
	a, err := NewApp(cfg, seed.DB, &MemoryVault{}, nil)
	if err != nil {
		t.Fatal(err)
	}
	clock := time.Date(2026, 1, 2, 12, 0, 0, 0, time.UTC)
	start := clock
	a.antaImages.clock = func() time.Time { return clock }
	otherCfg := cfg
	otherCfg.AntaImageBrandID = second
	if _, err := NewApp(otherCfg, seed.DB, &MemoryVault{}, nil); err == nil {
		t.Fatal("different registered brand enabled")
	}
	if err := MigrateAntaImages(seed.DB, second); err == nil {
		t.Fatal("existing purpose reassigned")
	}
	// Simulate the existing employee's only grant being for another brand.
	if err := seed.DB.Create(&Employee{ID: "peer", Name: "Synthetic peer", Status: "ACTIVE", Revision: 1}).Error; err != nil {
		t.Fatal(err)
	}
	csrf := newID()
	login := func(employee string) string {
		token := newID()
		if err := a.DB.Create(&LoginSession{EmployeeID: employee, SessionHash: textHash(token), CSRFHash: textHash(csrf), Active: true, ExpiresAt: now().Add(time.Hour)}).Error; err != nil {
			t.Fatal(err)
		}
		return token
	}
	first, admin := login("user"), login("admin")
	var picture, jpg bytes.Buffer
	if err := png.Encode(&picture, image.NewRGBA(image.Rect(0, 0, 3, 3))); err != nil {
		t.Fatal(err)
	}
	if err := jpeg.Encode(&jpg, image.NewRGBA(image.Rect(0, 0, 3, 3)), nil); err != nil {
		t.Fatal(err)
	}
	id := newID()
	req := func(app *App, method, suffix, actor, name string, data []byte, writeProof bool) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, antaImageRoute+id+suffix, bytes.NewReader(data))
		if actor != "" {
			r.AddCookie(&http.Cookie{Name: sessionCookie, Value: actor})
		}
		if writeProof {
			r.AddCookie(&http.Cookie{Name: csrfCookie, Value: csrf})
			r.Header.Set("X-CSRF-Token", csrf)
			r.Header.Set("Origin", cfg.PublicOrigin)
		}
		if name != "" {
			r.Header.Set("X-Image-Name", url.PathEscape(name))
		}
		w := httptest.NewRecorder()
		app.ServeHTTP(w, r)
		return w
	}
	expect := func(w *httptest.ResponseRecorder, status int) {
		t.Helper()
		if w.Code != status {
			t.Fatalf("HTTP %d wanted %d, response %s", w.Code, status, w.Body.String())
		}
	}
	expect(req(a, "PUT", "", "", "test.png", picture.Bytes(), true), 401)
	expect(req(a, "PUT", "", first, "test.png", picture.Bytes(), false), 403)
	expect(req(a, "PUT", "", first, "../test.png", picture.Bytes(), true), 422)
	expect(req(a, "PUT", "", first, "test.jpg", picture.Bytes(), true), 415)
	expect(req(a, "PUT", "?brand_id="+second, first, "test.png", picture.Bytes(), true), 404)
	for _, suffix := range []string{"", "/modules/P2"} {
		mgWrite(t, seed, "PUT", "/employees/peer/brands/"+second+suffix, map[string]any{"active": true, "expected_revision": 0, "expected_brand_epoch": 1, "reason": "fixture"}, 200)
	}
	mgWrite(t, seed, "POST", "/employees/peer/grants", map[string]any{"brand_id": second, "module_id": "P2", "application_id": antaImageApp, "actions": actions, "expected_revision": 1, "reason": "fixture"}, 201)
	peer := login("peer")
	expect(req(a, "PUT", "", peer, "test.png", picture.Bytes(), true), 404)
	name := "合成示例.png"
	expect(req(a, "PUT", "", first, name, picture.Bytes(), true), 201)
	expect(req(a, "PUT", "", first, name, picture.Bytes(), true), 200)
	// Exercise the real private route filter over verified TLS, including an employee
	// created through the usual login table and the unchanged Core cookie/CSRF contract.
	func() {
		server := httptest.NewTLSServer(a.registerBAPEShops(http.DefaultClient, "https://fixture.invalid"))
		defer server.Close()
		imagePath := antaImageRoute + id
		call := func(method, suffix, token string, body []byte, proof bool, want int) []byte {
			t.Helper()
			rq, err := http.NewRequest(method, server.URL+suffix, bytes.NewReader(body))
			if err != nil {
				t.Fatal(err)
			}
			if token != "" {
				rq.AddCookie(&http.Cookie{Name: sessionCookie, Value: token})
			}
			if proof {
				rq.Header.Set("X-Image-Name", url.PathEscape(name))
				rq.AddCookie(&http.Cookie{Name: csrfCookie, Value: csrf})
				rq.Header.Set("X-CSRF-Token", csrf)
				rq.Header.Set("Origin", cfg.PublicOrigin)
			}
			response, err := server.Client().Do(rq)
			if err != nil {
				t.Fatal(err)
			}
			defer response.Body.Close()
			data, err := io.ReadAll(response.Body)
			if err != nil || response.StatusCode != want {
				t.Fatalf("private %s %s got %d want %d: %s, %v", method, suffix, response.StatusCode, want, data, err)
			}
			return data
		}
		call("PUT", imagePath, first, picture.Bytes(), false, 403)
		call("PUT", imagePath, first, picture.Bytes(), true, 200)
		tag := call("GET", imagePath, first, nil, false, 200)
		var label map[string]any
		if json.Unmarshal(tag, &label) != nil || label["image_id"] != id || label["image_name"] != name {
			t.Fatal("incorrect private metadata")
		}
		if !bytes.Equal(call("GET", imagePath+"/content", first, nil, false, 200), picture.Bytes()) {
			t.Fatal("incorrect private bytes")
		}
		call("GET", imagePath+"/content", admin, nil, false, 404)
		call("GET", imagePath+"/content", "", nil, false, 401)
		call("GET", "/api/core/v1/me/permissions?module_id=P2&application_id=p2-dam&brand_id="+brand, first, nil, false, 200)
		call("GET", "/api/core/v1/me/permissions?module_id=P2&application_id=p2-dam&brand_id="+second, first, nil, false, 403)
		call("GET", "/api/core/v1/audit-events", admin, nil, false, 404)
	}()
	expect(req(a, "PUT", "", first, "other.png", picture.Bytes(), true), 409)
	expect(req(a, "PUT", "", first, "test.jpg", jpg.Bytes(), true), 409)
	expect(req(a, "GET", "/content", admin, "", nil, false), 404)
	expect(req(a, "GET", "/content", peer, "", nil, false), 404)
	expect(req(a, "GET", "/content", first, "", nil, false), 200)
	// Independent employees can reuse the same submission ID without sharing bytes.
	expect(req(a, "PUT", "", admin, "other.jpg", jpg.Bytes(), true), 201)
	checkSaved := func(imageID string, expected ...string) {
		t.Helper()
		var events []AuditEvent
		if err := a.DB.Where("action = ?", "p2.workbench.image.save").Find(&events).Error; err != nil {
			t.Fatal(err)
		}
		actors := map[string]int{}
		for _, event := range events {
			if event.Details["resource_id"] == imageID {
				if event.BrandID != brand || event.ApplicationID != antaImageApp || event.Category != "MANAGEMENT" || event.Status != "success" || len(event.Details) != 1 {
					t.Fatal("unexpected image audit scope")
				}
				actors[event.ActorID]++
			}
		}
		if len(actors) != len(expected) {
			t.Fatal(actors)
		}
		for _, actor := range expected {
			if actors[actor] != 1 {
				t.Fatal(actors)
			}
		}
	}
	checkSaved(id, "user", "admin")
	checkManagementUsage(t, seed, "user", brand, antaImageApp, "P2", "p2.workbench.image.save", "success", 1)
	clock = start.Add(48*time.Hour - time.Microsecond)
	firstID, laterID := id, newID()
	id = laterID
	expect(req(a, "PUT", "", admin, "different.jpg", jpg.Bytes(), true), 201)
	id = firstID
	read := req(a, "GET", "/content", first, "", nil, false)
	expect(read, 200)
	if !bytes.Equal(read.Body.Bytes(), picture.Bytes()) || read.Header().Get("Content-Type") != "image/png" {
		t.Fatal("incorrect image")
	}
	clock = start.Add(48 * time.Hour)
	expect(req(a, "GET", "/content", first, "", nil, false), 410)
	expect(req(a, "PUT", "", first, name, picture.Bytes(), true), 410)
	meta := req(a, "GET", "", first, "", nil, false)
	expect(meta, 200)
	var label map[string]any
	if json.Unmarshal(meta.Body.Bytes(), &label) != nil || len(label) != 2 || label["image_id"] != id || label["image_name"] != name {
		t.Fatal("expired label", label)
	}
	directory := filepath.Join(cfg.SharedNASRoot, antaImageDirectory)
	entries, err := os.ReadDir(directory)
	if err != nil || len(entries) != 3 {
		t.Fatal("disk before cleanup", err, len(entries))
	}
	historical := filepath.Join(cfg.SharedNASRoot, newID())
	if err := os.WriteFile(historical, jpg.Bytes(), 0600); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		if err := a.MaintainAntaImages(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	entries, err = os.ReadDir(directory)
	if err != nil || len(entries) != 1 {
		t.Fatal("disk after cleanup", err, len(entries))
	}
	if raw, err := os.ReadFile(historical); err != nil || !bytes.Equal(raw, jpg.Bytes()) {
		t.Fatal("historical data changed")
	}
	var rows []antaImage
	if err := a.DB.Find(&rows).Error; err != nil {
		t.Fatal(err)
	}
	expired := 0
	for _, row := range rows {
		if row.ExpiresAt == nil {
			expired++
			if row.SHA256 != nil {
				t.Fatal("content metadata retained")
			}
		}
	}
	if expired != 2 {
		t.Fatal("unexpected expired image count", expired)
	}
	id = laterID
	expect(req(a, "GET", "/content", admin, "", nil, false), 200)
	id = firstID
	clock = start.Add(49 * time.Hour)
	expect(req(a, "GET", "/content", first, "", nil, false), 410)
	expect(req(a, "PUT", "", first, name, picture.Bytes(), true), 410)
	// An interrupted write after reservation must retain its ID and original expiry.
	id = newID()
	sum := textHash(string(picture.Bytes()))
	originalExpiry := clock.Add(time.Hour)
	row := antaImage{Key: antaImageKey(brand, "user", id), Name: name, SHA256: &sum, ExpiresAt: &originalExpiry}
	if err := a.DB.Create(&row).Error; err != nil {
		t.Fatal(err)
	}
	part := filepath.Join(directory, row.Key+".part")
	if err := os.WriteFile(part, []byte("incomplete synthetic"), 0600); err != nil {
		t.Fatal(err)
	}
	expect(req(a, "GET", "/content", first, "", nil, false), 409)
	checkSaved(id)
	if a.DB.Dialector.Name() == "sqlite" {
		if err := a.DB.Exec("CREATE TRIGGER reject_image_audit BEFORE INSERT ON audit_events BEGIN SELECT RAISE(ABORT, 'fixture'); END").Error; err != nil {
			t.Fatal(err)
		}
		failed := req(a, "PUT", "", first, name, picture.Bytes(), true)
		expect(failed, 503)
		if !bytes.Contains(failed.Body.Bytes(), []byte(`"outcome":"UNKNOWN"`)) {
			t.Fatal("persisted bytes must not be reported as not applied")
		}
		checkSaved(id)
		if err := a.DB.Exec("DROP TRIGGER reject_image_audit").Error; err != nil {
			t.Fatal(err)
		}
	}
	// SQLite serializes database access; the requests still race across both
	// transaction boundaries. PostgreSQL additionally exercises row locking.
	concurrentSave := func(wantCreated int) {
		t.Helper()
		var group sync.WaitGroup
		codes := make(chan int, 6)
		start := make(chan struct{})
		for i := 0; i < cap(codes); i++ {
			group.Add(1)
			go func() {
				defer group.Done()
				<-start
				codes <- req(a, "PUT", "", first, name, picture.Bytes(), true).Code
			}()
		}
		close(start)
		group.Wait()
		close(codes)
		created := 0
		for code := range codes {
			if code == 201 {
				created++
			} else if code != 200 {
				t.Fatal("concurrent replay", code)
			}
		}
		if created != wantCreated {
			t.Fatal("incorrect creations", created)
		}
		checkSaved(id, "user")
		read := req(a, "GET", "/content", first, "", nil, false)
		expect(read, 200)
		if !bytes.Equal(read.Body.Bytes(), picture.Bytes()) {
			t.Fatal("concurrent save changed bytes")
		}
	}
	concurrentSave(0)
	if _, err := os.Stat(part); !os.IsNotExist(err) {
		t.Fatal("unfinished data retained")
	}
	id = newID()
	concurrentSave(1)
	if err := seed.DB.Model(&LoginSession{}).Where("session_hash = ?", textHash(first)).Update("revoked", true).Error; err != nil {
		t.Fatal(err)
	}
	expect(req(a, "GET", "", first, "", nil, false), 401)
	disabledCfg := cfg
	disabledCfg.AntaImageBrandID = ""
	disabled, err := NewApp(disabledCfg, seed.DB, &MemoryVault{}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if !disabled.HasAntaImageMaintenance() {
		t.Fatal("disabling access stopped existing expiry")
	}
	expect(req(disabled, "GET", "", admin, "", nil, false), 404)
	disabled.antaImages.clock = func() time.Time { return clock.Add(72 * time.Hour) }
	if err := disabled.MaintainAntaImages(context.Background()); err != nil {
		t.Fatal(err)
	}
	entries, err = os.ReadDir(directory)
	if err != nil || len(entries) != 0 {
		t.Fatal("leftover bytes", err, len(entries))
	}
	if err := checkHASchema(a.DB); err != nil {
		t.Fatal("legacy schema compatibility", err)
	}
	if err := Migrate(a.DB); err != nil {
		t.Fatal("general migration after image installation", err)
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
