package main

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/srinnnn/ops-core/internal/core"
	"github.com/srinnnn/ops-core/internal/logging"
	"gorm.io/gorm"
)

const forgedIntegrationID = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

func integrationApp(t *testing.T) (*core.App, *serviceLogs, logging.Config) {
	t.Helper()
	lc := commandLogConfig(t)
	l, err := logging.New(lc)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = l.Close() })
	cfg := core.Config{Mode: "test", DatabaseDriver: "sqlite", DatabaseDSN: filepath.Join(t.TempDir(), "fixture.db"), Logging: &lc}
	db, err := core.OpenDB(cfg, &core.MemoryVault{})
	if err != nil {
		t.Fatal(err)
	}
	pool, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = pool.Close() })
	if err = core.Migrate(db); err != nil {
		t.Fatal(err)
	}
	if err = db.Create(&[]core.Employee{{ID: "admin", Name: "Synthetic Admin", Status: "ACTIVE", Superadmin: true, Revision: 1}, {ID: "user", Name: "Synthetic User", Status: "ACTIVE", Revision: 1}}).Error; err != nil {
		t.Fatal(err)
	}
	identity := &core.SyntheticIdentity{Principals: map[string]core.Principal{"admin": {Kind: "employee", Subject: "admin", EmployeeID: "admin"}, "user": {Kind: "employee", Subject: "user", EmployeeID: "user"}}}
	a, err := core.NewApp(cfg, db, &core.MemoryVault{}, identity)
	if err != nil {
		t.Fatal(err)
	}
	return a, &serviceLogs{logger: l, stderr: &bytes.Buffer{}}, lc
}

func integrationCall(h http.Handler, method, path, actor, key string, body any) *httptest.ResponseRecorder {
	raw, _ := json.Marshal(body)
	r := httptest.NewRequest(method, path, bytes.NewReader(raw))
	r.Header.Set("X-Synthetic-Identity", actor)
	r.Header.Set("X-Request-ID", forgedIntegrationID)
	r.Header.Set("Idempotency-Key", key)
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w
}

func assertIntegratedID(t *testing.T, lc logging.Config, w *httptest.ResponseRecorder, status int) string {
	t.Helper()
	if w.Code != status {
		t.Fatalf("status %d want %d: %s", w.Code, status, w.Body.String())
	}
	id := w.Result().Header.Get("X-Request-ID")
	if len(id) != 32 || id == forgedIntegrationID {
		t.Fatal("missing or client-controlled ID", id)
	}
	if status >= 400 {
		var out struct {
			Error struct {
				RequestID string `json:"request_id"`
			} `json:"error"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil || out.Error.RequestID != id {
			t.Fatalf("header/envelope mismatch: %s %v", w.Body.String(), err)
		}
	}
	count := 0
	for _, level := range []string{"info", "warn", "error"} {
		raw, err := os.ReadFile(filepath.Join(lc.Directory(), level+".log"))
		if err != nil {
			t.Fatal(err)
		}
		for _, line := range bytes.Split(bytes.TrimSpace(raw), []byte("\n")) {
			if len(line) == 0 {
				continue
			}
			var row struct {
				RequestID string `json:"request_id"`
			}
			if err := json.Unmarshal(line, &row); err != nil {
				t.Fatal(err)
			}
			if row.RequestID == id {
				count++
			}
		}
	}
	if count != 1 {
		t.Fatalf("response/log ID %s found %d times", id, count)
	}
	return id
}

func assertBrandAuditID(t *testing.T, a *core.App, bid, id string, revision int) {
	t.Helper()
	var rows []core.AuditEvent
	if err := a.DB.Where("brand_id = ?", bid).Find(&rows).Error; err != nil {
		t.Fatal(err)
	}
	count := 0
	actions := map[string]bool{}
	for _, row := range rows {
		if row.Details["revision"] == float64(revision) {
			count++
			actions[row.Action] = true
			if row.Details["request_id"] != id {
				t.Fatal("brand audit/header/log mismatch", row.Details["request_id"], id)
			}
		}
	}
	primary := "BRAND_CREATED"
	if revision == 2 {
		primary = "BRAND_UPDATED"
	}
	if count != 2 || !actions[primary] || !actions["BRAND_ALIAS_UPDATED"] {
		t.Fatal("missing primary and alias audits", count, actions)
	}
}

func TestPR9LoggingStatusEnvelopeAndForgeryIntegration(t *testing.T) {
	a, s, lc := integrationApp(t)
	h := s.handler(a)
	seen := map[string]bool{}
	for _, tc := range []struct {
		path, actor string
		status      int
	}{{"/health/live", "", 200}, {"/api/core/v1/employees", "", 401}, {"/api/core/v1/employees", "user", 403}} {
		w := integrationCall(h, "GET", tc.path, tc.actor, "", nil)
		id := assertIntegratedID(t, lc, w, tc.status)
		if seen[id] {
			t.Fatal("ID reused")
		}
		seen[id] = true
	}
	pool, _ := a.DB.DB()
	if err := pool.Close(); err != nil {
		t.Fatal(err)
	}
	w := integrationCall(h, "GET", "/health/ready", "", "", nil)
	id := assertIntegratedID(t, lc, w, 503)
	if seen[id] {
		t.Fatal("ID reused")
	}
}

func TestPR9LoggingBrandCreateAndUpdateIntegration(t *testing.T) {
	a, s, lc := integrationApp(t)
	h := s.handler(a)
	w := integrationCall(h, "POST", "/api/core/v1/brands", "admin", "create-fixture", map[string]any{"display_name": "Synthetic log brand", "aliases": []string{"Synthetic alias"}})
	first := assertIntegratedID(t, lc, w, 201)
	var created struct {
		BrandID string `json:"brand_id"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &created); err != nil {
		t.Fatal(err)
	}
	assertBrandAuditID(t, a, created.BrandID, first, 1)
	w = integrationCall(h, "PATCH", "/api/core/v1/brands/"+created.BrandID, "admin", "update-fixture", map[string]any{"display_name": "Synthetic updated", "aliases": []string{"Synthetic updated alias"}, "expected_revision": 1, "reason": "synthetic"})
	second := assertIntegratedID(t, lc, w, 200)
	if first == second {
		t.Fatal("ID reused")
	}
	assertBrandAuditID(t, a, created.BrandID, second, 2)
}

func TestPR9LoggingResultHeaderCannotReplaceIDIntegration(t *testing.T) {
	a, s, lc := integrationApp(t)
	a.Auth("GET /__test/result", func(_ *gorm.DB, _ *http.Request, _ core.Principal) (any, error) {
		return core.Result{Headers: map[string]string{"X-Request-ID": "cccccccccccccccccccccccccccccccc"}, Body: map[string]bool{"ok": true}}, nil
	})
	w := integrationCall(s.handler(a), "GET", "/__test/result", "admin", "", nil)
	id := assertIntegratedID(t, lc, w, 200)
	if id == strings.Repeat("c", 32) {
		t.Fatal("Result.Headers replaced ID")
	}
}

func TestPR9LoggingConcurrentBrandRequestIntegration(t *testing.T) {
	a, s, lc := integrationApp(t)
	h := s.handler(a)
	results := make(chan *httptest.ResponseRecorder, 4)
	var wg sync.WaitGroup
	start := make(chan struct{})
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			<-start
			results <- integrationCall(h, "POST", "/api/core/v1/brands", "admin", fmt.Sprintf("concurrent-%d", i), map[string]any{"display_name": fmt.Sprintf("Synthetic concurrent %d", i), "aliases": []string{fmt.Sprintf("Synthetic alias %d", i)}})
		}(i)
	}
	close(start)
	wg.Wait()
	close(results)
	seen := map[string]bool{}
	for w := range results {
		id := assertIntegratedID(t, lc, w, 201)
		if seen[id] {
			t.Fatal("concurrent ID reused")
		}
		seen[id] = true
		var body struct {
			BrandID string `json:"brand_id"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		assertBrandAuditID(t, a, body.BrandID, id, 1)
	}
}

func TestPR9LoggingEarlyHARejectionIntegration(t *testing.T) {
	a, s, lc := integrationApp(t)
	cfg := a.Config
	fingerprint, err := core.DatabaseFingerprint(cfg)
	if err != nil {
		t.Fatal(err)
	}
	vault := &core.MemoryVault{Values: map[string]string{"sign": base64.StdEncoding.EncodeToString([]byte(strings.Repeat("S", 32))), "encrypt": base64.StdEncoding.EncodeToString([]byte(strings.Repeat("E", 32)))}}
	cfg.HA = &core.HAConfig{Replicas: 2, ClusterID: "synthetic-cluster", ConfigVersion: "v1", SourceVersion: core.RuntimeSourceVersion, SigningSecretRef: "sign", EncryptionSecretRef: "encrypt", SharedStorageID: "synthetic-storage", ExpectedDatabaseFingerprint: fingerprint}
	if err = core.InitializeHAContract(cfg, a.DB, vault); err != nil {
		t.Fatal(err)
	}
	node, err := core.NewApp(cfg, a.DB, vault, a.Identity)
	if err != nil {
		t.Fatal(err)
	}
	reached := false
	node.Mux.HandleFunc("GET /__test/ha", func(http.ResponseWriter, *http.Request) { reached = true })
	if err = a.DB.Model(&core.HAContract{}).Where("id = ?", "core").Update("config_digest", "synthetic-mismatch").Error; err != nil {
		t.Fatal(err)
	}
	w := integrationCall(s.handler(node), "GET", "/__test/ha", "admin", "", nil)
	assertIntegratedID(t, lc, w, 503)
	if reached {
		t.Fatal("HA rejection reached route")
	}
}

func TestPR9LoggingFailurePreservesCommittedBrandIntegration(t *testing.T) {
	a, s, _ := integrationApp(t)
	if err := s.logger.Close(); err != nil {
		t.Fatal(err)
	}
	stops := 0
	s.failed = func() { stops++ }
	w := integrationCall(s.handler(a), "POST", "/api/core/v1/brands", "admin", "committed-fixture", map[string]any{"display_name": "Synthetic committed", "aliases": []string{"Synthetic committed alias"}})
	if w.Code != 201 {
		t.Fatal("logging failure changed business result", w.Code, w.Body.String())
	}
	id := w.Result().Header.Get("X-Request-ID")
	if len(id) != 32 || id == forgedIntegrationID {
		t.Fatal("invalid ID")
	}
	var body struct {
		BrandID string `json:"brand_id"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	assertBrandAuditID(t, a, body.BrandID, id, 1)
	if stops != 1 || !s.unavailable.Load() {
		t.Fatal("logging failure did not request shutdown", stops)
	}
}
