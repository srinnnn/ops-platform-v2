package core

import (
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestEmployeeDailyFunctionsTLS(t *testing.T) {
	script, python, dir := os.Getenv("DAILY_FUNCTIONS_TLS_PROBE"), os.Getenv("BAPE_SHOPS_PROBE_PYTHON"), os.Getenv("BAPE_SHOPS_PROBE_CERT_DIR")
	if script == "" || python == "" || dir == "" {
		t.Skip("requires the local Functions daily workers and synthetic TLS fixtures")
	}
	seed := testApp(t)
	actions := []string{"view", "execute", "file.upload", "file.download"}
	mgWrite(t, seed, "POST", "/applications", map[string]any{"application_id": anfHcoDailyWorkspaceApp, "module_id": "P1", "name": "synthetic daily", "actions": actions}, 201)
	cfg := seed.Config
	cfg.EnableLocal = false
	cfg.PublicOrigin = "https://rscsiyu-sit.baozun.com"
	cfg.SharedNASRoot = t.TempDir()
	cfg.StorageRoot = cfg.SharedNASRoot
	cfg.SharedWorkload = &SharedWorkloadConfig{ServiceID: "synthetic-daily", VerifierRef: "test-workload", SigningKeyRef: "test-signing"}
	sign, _ := base64.RawURLEncoding.DecodeString(portableTestProof(t))
	vault := &MemoryVault{Values: map[string]string{"test-workload": textHash(portableTestProof(t)), "test-signing": base64.StdEncoding.EncodeToString(sign)}}
	env := os.Environ()
	for i, b := range []struct{ brand, code string }{{anfToolkitBrand, "ANF"}, {hcoToolkitBrand, "HCO"}} {
		if err := seed.DB.Create(&Brand{ID: b.brand, Name: b.code, Status: "ACTIVE", Epoch: 1, Revision: 1}).Error; err != nil {
			t.Fatal(err)
		}
		mgWrite(t, seed, "PUT", "/brands/"+b.brand+"/applications/"+anfHcoDailyWorkspaceApp, map[string]any{"module_id": "P1", "enabled": true, "expected_revision": 0, "reason": "fixture"}, 200)
		for _, suffix := range []string{"", "/modules/P1"} {
			mgWrite(t, seed, "PUT", "/employees/user/brands/"+b.brand+suffix, map[string]any{"active": true, "expected_revision": 0, "expected_brand_epoch": 1, "reason": "fixture"}, 200)
		}
		mgWrite(t, seed, "POST", "/employees/user/grants", map[string]any{"brand_id": b.brand, "module_id": "P1", "application_id": anfHcoDailyWorkspaceApp, "actions": actions, "expected_revision": i + 1, "reason": "fixture"}, 201)
		ref := "daily-" + b.code
		val := portableTestProof(t)
		cfg.SharedWorkload.WorkspaceScopes = append(cfg.SharedWorkload.WorkspaceScopes, TaskWorkspaceScope{ModuleID: "P1", ApplicationID: anfHcoDailyWorkspaceApp, BrandID: b.brand, VerifierRef: ref})
		vault.Values[ref] = textHash(val)
		env = append(env, "OPS_P1_"+b.code+"_DAILY_WORKSPACE_SECRET="+val)
	}
	for _, migrate := range []func() error{func() error { return MigrateTaskBindings(seed.DB) }, func() error { return MigrateTaskWorkspaces(seed.DB) }} {
		if err := migrate(); err != nil {
			t.Fatal(err)
		}
	}
	a, err := NewApp(cfg, seed.DB, vault, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := a.DB.Create(&Employee{ID: "daily-unassigned", Name: "synthetic", Status: "ACTIVE", Revision: 1}).Error; err != nil {
		t.Fatal(err)
	}
	for _, v := range []struct{ employee, env string }{{"user", "DAILY_TEST_SESSION"}, {"admin", "DAILY_TEST_OTHER_SESSION"}, {"daily-unassigned", "DAILY_TEST_UNASSIGNED"}} {
		session, csrf := newID(), newID()
		if err := a.DB.Create(&LoginSession{EmployeeID: v.employee, SessionHash: textHash(session), CSRFHash: textHash(csrf), Active: true, ExpiresAt: now().Add(time.Hour)}).Error; err != nil {
			t.Fatal(err)
		}
		env = append(env, v.env+"="+session)
		if v.employee == "user" {
			env = append(env, "DAILY_TEST_CSRF="+csrf)
		}
	}
	cert, err := tls.LoadX509KeyPair(filepath.Join(dir, "core.crt"), filepath.Join(dir, "core.key"))
	if err != nil {
		t.Fatal(err)
	}
	ca, err := os.ReadFile(filepath.Join(dir, "ca.pem"))
	if err != nil {
		t.Fatal(err)
	}
	roots := x509.NewCertPool()
	if !roots.AppendCertsFromPEM(ca) {
		t.Fatal("invalid fixture CA")
	}
	client := &http.Client{Transport: &http.Transport{TLSClientConfig: &tls.Config{RootCAs: roots, MinVersion: tls.VersionTLS12}}, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	var private http.Handler
	var interrupted sync.Map
	callbacks := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		for _, b := range []string{anfToolkitBrand, hcoToolkitBrand} {
			if r.Method == "PUT" && strings.Contains(r.URL.Path, "/"+b+"/tasks/") && strings.Contains(r.URL.Path, "/files/") {
				if _, was := interrupted.LoadOrStore(b, true); !was {
					http.Error(w, "synthetic interrupted original archive", 503)
					return
				}
			}
		}
		private.ServeHTTP(w, r)
	}))
	callbacks.TLS = &tls.Config{Certificates: []tls.Certificate{cert}, MinVersion: tls.VersionTLS12}
	portal := httptest.NewUnstartedServer(a)
	portal.TLS = callbacks.TLS.Clone()
	ready := filepath.Join(t.TempDir(), "port")
	proc := exec.Command(python, script, "serve", dir, "https://"+callbacks.Listener.Addr().String(), ready)
	proc.Env = env
	proc.Stderr = os.Stderr
	if err := proc.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = proc.Process.Kill(); _ = proc.Wait() }()
	port := 0
	for end := time.Now().Add(30 * time.Second); time.Now().Before(end); {
		if value, err := os.ReadFile(ready); err == nil {
			port, _ = strconv.Atoi(string(value))
			if port > 0 {
				break
			}
		}
		time.Sleep(50 * time.Millisecond)
	}
	if port < 1 || port > 65535 {
		t.Fatal("Functions did not start")
	}
	private = a.registerBAPEShops(client, "https://127.0.0.1:"+strconv.Itoa(port))
	callbacks.StartTLS()
	defer callbacks.Close()
	portal.StartTLS()
	defer portal.Close()
	driver := exec.Command(python, script, "check", dir, portal.URL, "https://127.0.0.1:"+strconv.Itoa(port), "https://"+callbacks.Listener.Addr().String())
	driver.Env = env
	if log, err := driver.CombinedOutput(); err != nil {
		t.Fatalf("daily workflow: %v\n%s", err, log)
	} else {
		t.Log(string(log))
	}
}
func TestDailyReportLinkQuery(t *testing.T) {
	id := "0123456789abcdef0123456789abcdef"
	for _, q := range []string{"", "report=" + id} {
		got, err := dailyQuery("/{$}", q)
		if err != nil || strings.TrimPrefix(got, "?") != q {
			t.Fatalf("page link rejected %q", q)
		}
	}
	for _, q := range []string{"report=", "report=ABC", "report=" + id + "&report=" + id, "extra=1", "report=" + id + "&extra=x"} {
		if _, err := dailyQuery("/{$}", q); err == nil {
			t.Fatalf("unexpected page query accepted %q", q)
		}
	}
	if _, err := dailyQuery("/api/daily-reports", "report="+id); err == nil {
		t.Fatal("page parameter enabled on the history endpoint")
	}
}
