//go:build baseplatform

package core

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"

	"gorm.io/gorm"
)

// Explicitly opted-in, temporary LOCAL_SYNTHETIC preview, never a login route
// in the product server. All processes and database rows belong to this test.
func TestReviewLocalPortalPreview(t *testing.T) {
	duration, err := strconv.Atoi(os.Getenv("OPS_P4_PREVIEW_SECONDS"))
	if os.Getenv("OPS_P4_PREVIEW_SECONDS") == "" {
		t.Skip("set OPS_P4_PREVIEW_SECONDS, OPS_P4_PREVIEW_DIST and OPS_P4_INTEGRATION_PYTHON for a temporary local preview")
	}
	if err != nil || duration < 1 || duration > 1800 {
		t.Fatal("preview duration must be 1..1800 seconds")
	}
	dist, err := filepath.Abs(os.Getenv("OPS_P4_PREVIEW_DIST"))
	if err != nil {
		t.Fatal(err)
	}
	if os.Getenv("OPS_P4_PREVIEW_DIST") == "" {
		t.Fatal("explicit Portal dist path required")
	}
	if info, err := os.Stat(filepath.Join(dist, "index.html")); err != nil || info.IsDir() {
		t.Fatal("Portal dist index.html missing")
	}
	python := os.Getenv("OPS_P4_INTEGRATION_PYTHON")
	if info, err := os.Stat(python); err != nil || info.IsDir() {
		t.Fatal("explicit approved Python runtime required")
	}
	_, source, _, _ := runtime.Caller(0)
	root := filepath.Clean(filepath.Join(filepath.Dir(source), "..", "..", ".."))
	p4root := os.Getenv("OPS_P4_PREVIEW_SOURCE_ROOT")
	if p4root == "" {
		p4root = root
	}
	if _, err := os.Stat(filepath.Join(p4root, "functions", "p4", "anf_preparation.py")); err != nil {
		t.Fatal("preview P4 source must include workbook preparation API")
	}
	f := newReleasedReviewFixture(t, anfToolkitBrand)
	for _, migrate := range []func(*gorm.DB) error{MigrateEmployeeFeedback, MigrateWorkflowTemplates, MigrateWorkflowTemplatePresets, MigrateExecutionDisplayNames} {
		if err := migrate(f.a.DB); err != nil {
			t.Fatal(err)
		}
	}
	if err := f.a.DB.Model(&Employee{}).Where("id = ?", "user").Updates(map[string]any{"superadmin": true, "name": "本机合成员工"}).Error; err != nil {
		t.Fatal(err)
	}
	if err := f.a.DB.Model(&Brand{}).Where("id = ?", anfToolkitBrand).Update("name", "AF").Error; err != nil {
		t.Fatal(err)
	}
	var app Application
	if err := f.a.DB.Take(&app, "id = ?", anfHcoToolkitApp).Error; err != nil {
		t.Fatal(err)
	}
	app.Name = "AF与HCO活动复查"
	app.Actions = []string{"view", "execute", "file.upload", "file.download", "file.metadata.read"}
	if err := f.a.DB.Save(&app).Error; err != nil {
		t.Fatal(err)
	}
	for _, brand := range []string{anfToolkitBrand, hcoToolkitBrand} {
		var grant Grant
		if err := f.a.DB.Take(&grant, "employee_id = ? AND brand_id = ?", "user", brand).Error; err != nil {
			t.Fatal(err)
		}
		grant.Actions = app.Actions
		if err := f.a.DB.Save(&grant).Error; err != nil {
			t.Fatal(err)
		}
	}
	portalMux := http.NewServeMux()
	portal := httptest.NewUnstartedServer(portalMux)
	portalOrigin := "https://" + portal.Listener.Addr().String()
	cfg := f.a.Config
	cfg.PublicOrigin = portalOrigin
	cfg.OperationReceipts = true
	cfg.OperationReceiptUploads = true
	// Two distinct, existing fixture accounts avoid bypassing Core's one-live-
	// execution-per-merchant lock while showing RUNNING and UNKNOWN together.
	hco := ReviewPilotScope{BrandID: hcoToolkitBrand, ApplicationID: anfHcoToolkitApp}
	cfg.ReleasedReviewScopes = append(cfg.ReleasedReviewScopes, hco)
	cfg.PortableReviewClosureScopes = append(cfg.PortableReviewClosureScopes, hco)
	cfg.SharedWorkload.ReviewPilots = append(cfg.SharedWorkload.ReviewPilots, hco)
	cfg.SharedWorkload.WorkspaceScopes = append(cfg.SharedWorkload.WorkspaceScopes,
		TaskWorkspaceScope{ModuleID: "P4", ApplicationID: anfHcoToolkitApp, BrandID: hcoToolkitBrand, VerifierRef: "workspace-hco-ref"})
	hcoWorkspace := portableTestProof(t)
	f.a.Vault.(*MemoryVault).Values["workspace-hco-ref"] = textHash(hcoWorkspace)
	core, err := NewApp(cfg, f.a.DB, f.a.Vault, f.a.Identity)
	if err != nil {
		t.Fatal(err)
	}
	coreServer := httptest.NewTLSServer(core)
	defer coreServer.Close()
	ca := filepath.Join(t.TempDir(), "local-test-ca.pem")
	if err := os.WriteFile(ca, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: coreServer.Certificate().Raw}), 0600); err != nil {
		t.Fatal(err)
	}
	// Seed a completed task through the real Worker/Core/P4 protocol, so the
	// browser can inspect actual stored result and file responses. Only the
	// merchant adapter is synthetic; no product route returns a fake response.
	adminLogin := portableTestProof(t)
	if err := core.DB.Create(&LoginSession{SessionHash: textHash(adminLogin), CSRFHash: textHash("fixture-csrf"), EmployeeID: "admin", Active: true, ExpiresAt: now().Add(time.Hour)}).Error; err != nil {
		t.Fatal(err)
	}
	seedSettings := map[string]string{"scenario": "complete", "root": p4root, "core_origin": coreServer.URL,
		"ca_file": ca, "public_origin": portalOrigin, "brand_id": anfToolkitBrand, "shop_id": "ANF0S01",
		"login": f.login, "admin_login": adminLogin, "workload": f.workload, "workspace": f.workspace, "temp": t.TempDir()}
	seedInput, err := json.Marshal(seedSettings)
	if err != nil {
		t.Fatal(err)
	}
	seedContext, seedCancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer seedCancel()
	seed := exec.CommandContext(seedContext, python, "-B", filepath.Join(root, "functions", "p4", "tests", "real_worker_loop_helper.py"))
	seed.Env = append(os.Environ(), "PYTHONUTF8=1", "PYTHONNOUSERSITE=1")
	seed.Stdin = bytes.NewReader(seedInput)
	seedOutput, err := seed.CombinedOutput()
	if err != nil {
		t.Fatalf("real local preview seed failed: %v\n%s", err, seedOutput)
	}
	seedLines := strings.Split(strings.TrimSpace(string(seedOutput)), "\n")
	var seeded struct {
		Result      string `json:"result"`
		TaskID      string `json:"task_id"`
		ExecutionID string `json:"execution_id"`
	}
	if err := json.Unmarshal([]byte(seedLines[len(seedLines)-1]), &seeded); err != nil || seeded.Result != "PASS" || !validID(seeded.ExecutionID) {
		t.Fatal("local preview seed did not complete")
	}
	if err := core.DB.Create(&executionDisplayName{ExecutionID: seeded.ExecutionID, DisplayName: "AF 本机合成复查结果", Revision: 1, UpdatedAt: now()}).Error; err != nil {
		t.Fatal(err)
	}
	helper := filepath.Join(p4root, "functions", "p4", "tests", "review_collection_preview_helper.py")
	cmd := exec.Command(python, "-B", helper)
	cmd.Env = append(os.Environ(), "PYTHONUTF8=1", "PYTHONNOUSERSITE=1")
	in, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	out, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		_ = in.Close()
		done := make(chan error, 1)
		go func() { done <- cmd.Wait() }()
		select {
		case err := <-done:
			if err != nil {
				t.Errorf("preview fixture process failed: %v %s", err, stderr.String())
			}
		case <-time.After(15 * time.Second):
			_ = cmd.Process.Kill()
			<-done
		}
	}()
	settings := map[string]string{"root": p4root, "core_origin": coreServer.URL, "ca_file": ca, "public_origin": portalOrigin,
		"brand_id": anfToolkitBrand, "hco_brand_id": hcoToolkitBrand, "shop_id": "ANF0S01", "workload": f.workload, "workspace": f.workspace,
		"hco_workspace": hcoWorkspace,
		"login":         f.login, "admin_login": adminLogin, "completed_task_id": seeded.TaskID, "temp": t.TempDir()}
	if err := json.NewEncoder(in).Encode(settings); err != nil {
		t.Fatal(err)
	}
	type ready struct {
		Origin   string           `json:"origin"`
		Fixtures []map[string]any `json:"fixtures"`
	}
	response := make(chan ready, 1)
	failures := make(chan error, 1)
	go func() {
		var r ready
		err := json.NewDecoder(bufio.NewReader(out)).Decode(&r)
		if err != nil {
			failures <- err
			return
		}
		response <- r
	}()
	var p4origin string
	select {
	case r := <-response:
		p4origin = r.Origin
		if len(r.Fixtures) != 3 || r.Fixtures[0]["state"] != "COMPLETED" || r.Fixtures[1]["state"] != "RUNNING" || r.Fixtures[2]["state"] != "UNKNOWN" {
			t.Fatal("preview must read back three precise collection states from Core")
		}
		wire, err := json.Marshal(r.Fixtures)
		if err != nil {
			t.Fatal(err)
		}
		fmt.Printf("LOCAL_SYNTHETIC_COLLECTION_FIXTURES %s\n", wire)
	case err := <-failures:
		t.Fatalf("preview process failed: %v %s", err, stderr.String())
	case <-time.After(20 * time.Second):
		t.Fatal("P4 preview startup timed out")
	}
	p4url, err := url.Parse(p4origin)
	if err != nil || p4url.Scheme != "http" || p4url.Hostname() != "127.0.0.1" {
		t.Fatal("P4 preview origin must be loopback HTTP")
	}
	coreURL, _ := url.Parse(coreServer.URL)
	coreProxy := httputil.NewSingleHostReverseProxy(coreURL)
	coreProxy.Transport = coreServer.Client().Transport
	p4Proxy := httputil.NewSingleHostReverseProxy(p4url)
	portalMux.Handle("/api/core/", coreProxy)
	portalMux.Handle("/api/p4/", p4Proxy)
	portalMux.HandleFunc("GET /__fixture/login", func(w http.ResponseWriter, r *http.Request) {
		http.SetCookie(w, &http.Cookie{Name: sessionCookie, Value: f.login, Path: "/", Secure: true, HttpOnly: true, SameSite: http.SameSiteLaxMode})
		http.SetCookie(w, &http.Cookie{Name: csrfCookie, Value: "fixture-csrf", Path: "/", Secure: true, SameSite: http.SameSiteLaxMode})
		w.Header().Set("Cache-Control", "no-store")
		http.Redirect(w, r, "/workspace/create?brand_id="+anfToolkitBrand+"&module=P4&application_id="+anfHcoToolkitApp, http.StatusSeeOther)
	})
	static := http.FileServer(http.Dir(dist))
	portalMux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		if strings.HasPrefix(r.URL.Path, "/api/") {
			http.NotFound(w, r)
			return
		}
		clean := filepath.Join(dist, filepath.FromSlash(strings.TrimPrefix(path.Clean(r.URL.Path), "/")))
		if info, err := os.Stat(clean); err == nil && !info.IsDir() {
			static.ServeHTTP(w, r)
			return
		}
		http.ServeFile(w, r, filepath.Join(dist, "index.html"))
	})
	portal.StartTLS()
	defer portal.Close()
	// httptest servers use the same short-lived testing CA certificate. Never
	// install it globally; browser review may trust this isolated test origin.
	fmt.Printf("LOCAL_SYNTHETIC_PREVIEW_READY entry=%s/__fixture/login ca=%s expires_seconds=%d\n", portal.URL, ca, duration)
	<-time.After(time.Duration(duration) * time.Second)
}
