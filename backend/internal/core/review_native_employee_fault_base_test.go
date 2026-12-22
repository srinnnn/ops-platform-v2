//go:build baseplatform

package core

import (
	"bufio"
	"bytes"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// Real local TLS Core/P4 and immutable test child. The only merchant is a
// synthetic adapter. This explicitly does not claim a Portal browser visit,
// real employee login, or company/SIT acceptance. An explicitly supplied,
// already installed TEST_ONLY parent can replace the source-child process.
func TestReviewNativeEmployeeInFlightFault(t *testing.T) {
	python, childPython := os.Getenv("OPS_P4_INTEGRATION_PYTHON"), os.Getenv("OPS_P4_NATIVE_CHILD_PYTHON")
	installedParent := os.Getenv("OPS_P4_NATIVE_INSTALLED_PARENT")
	if python == "" || childPython == "" && installedParent == "" {
		t.Skip("set both existing approved local Python runtimes; no install is performed")
	}
	executables := []string{python}
	if installedParent != "" {
		if !filepath.IsAbs(installedParent) {
			t.Fatal("installed TEST_ONLY parent must be an explicit absolute executable path")
		}
		executables = append(executables, installedParent)
	} else {
		executables = append(executables, childPython)
	}
	for _, executable := range executables {
		if info, err := os.Stat(executable); err != nil || info.IsDir() {
			t.Fatal("approved runtime file missing")
		}
	}
	_, file, _, _ := runtime.Caller(0)
	root := os.Getenv("OPS_P4_PREVIEW_SOURCE_ROOT")
	if root == "" {
		root = filepath.Clean(filepath.Join(filepath.Dir(file), "..", "..", ".."))
	}
	for _, scenario := range []string{"cancel", "revoke", "lease-expiry", "network-recovery", "pause-recovery"} {
		for _, pair := range []struct{ brand, label string }{{anfToolkitBrand, "ANF"}, {hcoToolkitBrand, "HCO"}} {
			t.Run(scenario+"/"+pair.label, func(t *testing.T) {
				f := newReleasedReviewFixture(t, pair.brand)
				if scenario == "lease-expiry" || scenario == "pause-recovery" {
					// Actual lease time passes while a real P4 progress response is
					// held; no execution timestamp or persisted state is rewritten.
					f.a.Config.LeaseSeconds = 8
				}
				var app Application
				if err := f.a.DB.Take(&app, "id = ?", anfHcoToolkitApp).Error; err != nil {
					t.Fatal(err)
				}
				app.Actions = append(app.Actions, "file.metadata.read")
				if err := f.a.DB.Save(&app).Error; err != nil {
					t.Fatal(err)
				}
				var grant Grant
				if err := f.a.DB.Take(&grant, "employee_id = ? AND brand_id = ?", "user", pair.brand).Error; err != nil {
					t.Fatal(err)
				}
				grant.Actions = app.Actions
				if err := f.a.DB.Save(&grant).Error; err != nil {
					t.Fatal(err)
				}
				admin := portableTestProof(t)
				if err := f.a.DB.Create(&LoginSession{SessionHash: textHash(admin), CSRFHash: textHash("fixture-csrf"), EmployeeID: "admin", Active: true, ExpiresAt: now().Add(time.Hour)}).Error; err != nil {
					t.Fatal(err)
				}
				var proxy atomic.Pointer[httputil.ReverseProxy]
				var disconnected atomic.Bool
				var dropped atomic.Int64
				controlToken := portableTestProof(t)
				mux := http.NewServeMux()
				mux.HandleFunc("POST /__fixture/recovery/disconnect", func(w http.ResponseWriter, r *http.Request) {
					if scenario != "network-recovery" || r.Header.Get("X-Fixture-Control") != controlToken {
						w.WriteHeader(403)
						return
					}
					disconnected.Store(true)
					// Only this owned loopback listener is unavailable. No global
					// network/firewall change and no fabricated Core response.
					time.AfterFunc(5*time.Second, func() { disconnected.Store(false) })
					w.WriteHeader(204)
				})
				mux.HandleFunc("/api/core/", func(w http.ResponseWriter, r *http.Request) {
					if disconnected.Load() {
						dropped.Add(1)
						conn, _, err := w.(http.Hijacker).Hijack()
						if err == nil {
							_ = conn.Close()
						}
						return
					}
					f.a.ServeHTTP(w, r)
				})
				mux.HandleFunc("/api/p4/", func(w http.ResponseWriter, r *http.Request) {
					if current := proxy.Load(); current != nil {
						current.ServeHTTP(w, r)
					} else {
						w.WriteHeader(http.StatusServiceUnavailable)
					}
				})
				portal := httptest.NewTLSServer(mux)
				defer portal.Close()
				f.a.Config.PublicOrigin = portal.URL
				ca := filepath.Join(t.TempDir(), "native-local-test-ca.pem")
				if err := os.WriteFile(ca, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: portal.Certificate().Raw}), 0600); err != nil {
					t.Fatal(err)
				}
				evidenceRoot := os.Getenv("OPS_P4_NATIVE_EVIDENCE_DIR")
				if !filepath.IsAbs(evidenceRoot) {
					t.Fatal("explicit absolute local evidence directory required")
				}
				temp, err := os.MkdirTemp(evidenceRoot, "recovery-"+pair.label+"-")
				if err != nil {
					t.Fatal(err)
				}
				settings := map[string]string{"root": root, "temp": temp, "portal_origin": portal.URL,
					"ca_file": ca, "brand_id": pair.brand, "brand": pair.label, "shop_id": releasedReviewShop(pair.brand),
					"scenario": scenario, "login": f.login, "admin_login": admin, "workload": f.workload,
					"recovery_control": controlToken,
					"workspace":        f.workspace, "child_python": childPython, "path_probe_root": "D:/AI_DEV/tmp",
					"installed_parent":            installedParent,
					"default_localappdata_length": fmt.Sprint(len(os.Getenv("LOCALAPPDATA")))}
				cmd := exec.Command(python, "-B", filepath.Join(root, "functions", "p4", "tests", "native_employee_fault_helper.py"))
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
				if err := json.NewEncoder(in).Encode(settings); err != nil {
					t.Fatal(err)
				}
				decoder := json.NewDecoder(bufio.NewReader(out))
				var ready struct{ Origin, Event string }
				if err := decoder.Decode(&ready); err != nil || ready.Event != "P4_READY" {
					_ = in.Close()
					_ = cmd.Wait()
					t.Fatalf("P4 fixture startup failed: %s", stderr.String())
				}
				origin, err := url.Parse(ready.Origin)
				if err != nil || origin.Scheme != "http" || origin.Hostname() != "127.0.0.1" || origin.Port() == "" {
					t.Fatal("P4 fixture must be loopback HTTP")
				}
				proxy.Store(httputil.NewSingleHostReverseProxy(origin))
				if _, err := fmt.Fprintln(in, "RUN"); err != nil {
					t.Fatal(err)
				}
				var result struct {
					Result, TaskID, ExecutionID, ReviewOutcome string
				}
				var wire map[string]any
				decodeErr := decoder.Decode(&wire)
				_ = in.Close()
				waitErr := cmd.Wait()
				if decodeErr != nil || waitErr != nil {
					t.Fatalf("source child protocol failed: decode=%v wait=%v %s", decodeErr, waitErr, stderr.String())
				}
				data, err := json.Marshal(wire)
				if err != nil || json.Unmarshal(data, &result) != nil || wire["result"] != "PASS" {
					t.Fatal("source child result invalid")
				}
				var execution Execution
				if err := f.a.DB.Take(&execution, "id = ?", wire["execution_id"]).Error; err != nil {
					t.Fatal(err)
				}
				if execution.State == "EXECUTION_COMPLETED" || execution.ClosureState == "RECEIVED" || execution.EmployeeID != "user" || execution.BrandID != pair.brand || mapString(execution.Envelope, "task_id") != wire["task_id"] {
					t.Fatalf("unexpected trusted completion after fault: %s/%s", execution.State, execution.ClosureState)
				}
				if scenario == "network-recovery" && (dropped.Load() < 1 || disconnected.Load()) {
					t.Fatal("owned connection outage/recovery was not observed")
				}
				var count int64
				if err := f.a.DB.Model(&Execution{}).Count(&count).Error; err != nil || count != 1 {
					t.Fatal("fault recovery created another execution", count, err)
				}
				var account AccountLock
				if err := f.a.DB.Take(&account, "account_ref = ?", execution.AccountRef).Error; err != nil || account.ExecutionID != execution.ID {
					t.Fatal("unconfirmed fault released the original account lock", err)
				}
				if strings.Contains(string(data), "fixture-csrf") || strings.Contains(string(data), f.login) {
					t.Fatal("credentials leaked into evidence")
				}
				t.Logf("LOCAL_SYNTHETIC_INSTALLED_FAULT %s", data)
			})
		}
	}
}
