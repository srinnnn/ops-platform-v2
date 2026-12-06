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
	"testing"
	"time"
)

// Optional cross-process test; the two endpoints are loopback-only and use a
// temporary synthetic CA. Core, its repository, and Functions are real here.
func TestBAPEShopsCompleteBusinessTLS(t *testing.T) {
	dir, python, script := os.Getenv("BAPE_SHOPS_PROBE_CERT_DIR"), os.Getenv("BAPE_SHOPS_PROBE_PYTHON"), os.Getenv("BAPE_BUSINESS_TLS_PROBE")
	if dir == "" || python == "" || script == "" {
		t.Skip("requires local Functions, employee fixture and synthetic CA")
	}
	seed, session := setupBAPEShopEmployee(t, "view", "execute", "file.upload", "file.download")
	csrf := newID()
	if err := seed.DB.Model(&LoginSession{}).Where("session_hash = ?", textHash(session)).Update("csrf_hash", textHash(csrf)).Error; err != nil {
		t.Fatal(err)
	}
	cfg := seed.Config
	cfg.EnableLocal = false
	cfg.PublicOrigin = "https://rscsiyu-sit.baozun.com"
	cfg.SharedNASRoot = t.TempDir()
	cfg.StorageRoot = cfg.SharedNASRoot
	cfg.PortableReviewSessions = true
	cfg.PortableReviewClosureScopes = []ReviewPilotScope{{BrandID: bapeToolkitBrand, ApplicationID: bapeToolkitApp}}
	cfg.SharedWorkload = &SharedWorkloadConfig{ServiceID: "test-service", SigningKeyRef: "sign-ref", VerifierRef: "verify-ref", ReviewPilots: cfg.PortableReviewClosureScopes,
		WorkspaceScopes: []TaskWorkspaceScope{{ModuleID: "P4", BrandID: bapeToolkitBrand, ApplicationID: bapeToolkitApp, VerifierRef: "workspace-ref"}}}
	archive, workspace, signer := portableTestProof(t), portableTestProof(t), portableTestProof(t)
	key, _ := base64.RawURLEncoding.DecodeString(portableTestProof(t))
	vault := &MemoryVault{Values: map[string]string{"sign-ref": base64.StdEncoding.EncodeToString(key), "verify-ref": textHash(archive), "workspace-ref": textHash(workspace)}}
	for _, migration := range []func() error{func() error { return MigrateTaskBindings(seed.DB) }, func() error { return MigrateTaskWorkspaces(seed.DB) }, func() error { return MigrateReviewSessions(seed.DB) }} {
		if err := migration(); err != nil {
			t.Fatal(err)
		}
	}
	a, err := NewApp(cfg, seed.DB, vault, nil)
	if err != nil {
		t.Fatal(err)
	}
	cert, err := tls.LoadX509KeyPair(filepath.Join(dir, "core.crt"), filepath.Join(dir, "core.key"))
	if err != nil {
		t.Fatal(err)
	}
	ca, err := os.ReadFile(filepath.Join(dir, "ca.pem"))
	if err != nil {
		t.Fatal(err)
	}
	pool := x509.NewCertPool()
	if !pool.AppendCertsFromPEM(ca) {
		t.Fatal("invalid test CA")
	}
	httpc := &http.Client{Transport: &http.Transport{TLSClientConfig: &tls.Config{RootCAs: pool, MinVersion: tls.VersionTLS12}}}
	var private http.Handler
	callbacks := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { private.ServeHTTP(w, r) }))
	callbacks.TLS = &tls.Config{Certificates: []tls.Certificate{cert}, MinVersion: tls.VersionTLS12}
	portal := httptest.NewUnstartedServer(a)
	portal.TLS = callbacks.TLS.Clone()
	coreURL := "https://" + callbacks.Listener.Addr().String()
	publicURL := "https://" + portal.Listener.Addr().String()
	ready := filepath.Join(t.TempDir(), "port")
	env := append(os.Environ(), "FIXTURE_WORKSPACE="+workspace, "FIXTURE_ARCHIVE="+archive, "FIXTURE_SIGNER="+signer, "FIXTURE_EMPLOYEE_SESSION="+session, "FIXTURE_CSRF="+csrf)
	proc := exec.Command(python, script, "serve", dir, coreURL, ready)
	proc.Env = env
	proc.Stderr = os.Stderr
	if err := proc.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = proc.Process.Kill(); _ = proc.Wait() }()
	port := 0
	for i := 0; i < 200; i++ {
		if b, err := os.ReadFile(ready); err == nil {
			port, _ = strconv.Atoi(string(b))
			if port > 0 {
				break
			}
		}
		time.Sleep(100 * time.Millisecond)
	}
	if port < 1 || port > 65535 {
		t.Fatal("synthetic Functions failed to start")
	}
	private = a.registerBAPEShops(httpc, "https://127.0.0.1:"+strconv.Itoa(port))
	callbacks.StartTLS()
	defer callbacks.Close()
	portal.StartTLS()
	defer portal.Close()
	driver := exec.Command(python, script, "check", dir, publicURL, coreURL)
	driver.Env = env
	driver.Stderr = os.Stderr
	driver.Stdout = os.Stdout
	if err := driver.Run(); err != nil {
		t.Fatal(err)
	}
	var row serviceTaskWorkspace
	if err := a.DB.Where("employee_id = ?", "user").First(&row).Error; err != nil {
		t.Fatal(err)
	}
	if err := a.DB.Model(&row).Update("employee_id", "other-synthetic-owner").Error; err != nil {
		t.Fatal(err)
	}
	request, err := http.NewRequest("GET", coreURL+"/api/core/v1/bape/price-verifications/"+row.TaskID, nil)
	if err != nil {
		t.Fatal(err)
	}
	request.AddCookie(&http.Cookie{Name: sessionCookie, Value: session})
	response, err := httpc.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	response.Body.Close()
	if response.StatusCode != 404 {
		t.Fatalf("foreign owner task returned %d", response.StatusCode)
	}
}
