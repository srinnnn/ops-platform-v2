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
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"gorm.io/gorm"
)

// Real local TLS Core/P4 and immutable test child. The only merchant is a
// synthetic adapter. This explicitly does not claim a Portal browser visit,
// real employee login, or company/SIT acceptance. An explicitly supplied,
// already installed TEST_ONLY parent can replace the source-child process.
func TestReviewNativeEmployeeLocal(t *testing.T) {
	python, childPython := os.Getenv("OPS_P4_INTEGRATION_PYTHON"), os.Getenv("OPS_P4_NATIVE_CHILD_PYTHON")
	installedParent := os.Getenv("OPS_P4_NATIVE_INSTALLED_PARENT")
	portalDist := os.Getenv("OPS_P4_NATIVE_PORTAL_DIST")
	pathProbeRoot := os.Getenv("OPS_P4_NATIVE_PATH_PROBE_ROOT")
	if pathProbeRoot == "" {
		pathProbeRoot = "D:/AI_DEV/tmp"
	}
	scheduleProof := os.Getenv("OPS_P4_NATIVE_SCHEDULE_PROOF") == "1"
	if scheduleProof && (portalDist == "" || installedParent == "") {
		t.Fatal("schedule browser proof requires Portal and installed TEST_ONLY parent")
	}
	if portalDist != "" {
		if !filepath.IsAbs(portalDist) || installedParent == "" {
			t.Fatal("Portal preview requires explicit static dist and installed TEST_ONLY parent")
		}
		if info, err := os.Stat(filepath.Join(portalDist, "index.html")); err != nil || info.IsDir() {
			t.Fatal("Portal dist index.html missing")
		}
	}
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
	for _, scenario := range []string{"normal", "difference", "label-conflict", "cumulative"} {
		for _, pair := range []struct{ brand, label string }{{anfToolkitBrand, "ANF"}, {hcoToolkitBrand, "HCO"}} {
			t.Run(scenario+"/"+pair.label, func(t *testing.T) {
				f := newReleasedReviewFixture(t, pair.brand)
				if portalDist != "" {
					for _, migrate := range []func(*gorm.DB) error{MigrateEmployeeFeedback, MigrateWorkflowTemplates, MigrateWorkflowTemplatePresets, MigrateExecutionDisplayNames} {
						if err := migrate(f.a.DB); err != nil {
							t.Fatal(err)
						}
					}
					if err := f.a.DB.Model(&Employee{}).Where("id = ?", "user").Updates(map[string]any{"superadmin": true, "name": "本机合成员工"}).Error; err != nil {
						t.Fatal(err)
					}
					name := pair.label
					if name == "ANF" {
						name = "AF"
					}
					if err := f.a.DB.Model(&Brand{}).Where("id = ?", pair.brand).Update("name", name).Error; err != nil {
						t.Fatal(err)
					}
				}
				var app Application
				if err := f.a.DB.Take(&app, "id = ?", anfHcoToolkitApp).Error; err != nil {
					t.Fatal(err)
				}
				app.Actions = append(app.Actions, "file.metadata.read")
				if portalDist != "" {
					app.Name = "AF与HCO活动复查"
				}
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
				if portalDist != "" {
					cfg := f.a.Config
					cfg.OperationReceipts, cfg.OperationReceiptUploads = true, true
					app, err := NewApp(cfg, f.a.DB, f.a.Vault, f.a.Identity)
					if err != nil {
						t.Fatal(err)
					}
					f.a = app
				}
				admin := portableTestProof(t)
				if err := f.a.DB.Create(&LoginSession{SessionHash: textHash(admin), CSRFHash: textHash("fixture-csrf"), EmployeeID: "admin", Active: true, ExpiresAt: now().Add(time.Hour)}).Error; err != nil {
					t.Fatal(err)
				}
				var proxy atomic.Pointer[httputil.ReverseProxy]
				mux := http.NewServeMux()
				mux.Handle("/api/core/", f.a)
				mux.HandleFunc("/api/p4/", func(w http.ResponseWriter, r *http.Request) {
					if current := proxy.Load(); current != nil {
						current.ServeHTTP(w, r)
					} else {
						w.WriteHeader(http.StatusServiceUnavailable)
					}
				})
				if portalDist != "" {
					mux.HandleFunc("GET /__fixture/login", func(w http.ResponseWriter, r *http.Request) {
						http.SetCookie(w, &http.Cookie{Name: sessionCookie, Value: f.login, Path: "/", Secure: true, HttpOnly: true, SameSite: http.SameSiteLaxMode})
						http.SetCookie(w, &http.Cookie{Name: csrfCookie, Value: "fixture-csrf", Path: "/", Secure: true, SameSite: http.SameSiteLaxMode})
						w.Header().Set("Cache-Control", "no-store")
						http.Redirect(w, r, "/workspace/create?brand_id="+pair.brand+"&module=P4&application_id="+anfHcoToolkitApp, http.StatusSeeOther)
					})
					static := http.FileServer(http.Dir(portalDist))
					mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
						if r.Method != http.MethodGet && r.Method != http.MethodHead {
							w.WriteHeader(http.StatusMethodNotAllowed)
							return
						}
						if strings.HasPrefix(r.URL.Path, "/api/") {
							http.NotFound(w, r)
							return
						}
						clean := filepath.Join(portalDist, filepath.FromSlash(strings.TrimPrefix(path.Clean(r.URL.Path), "/")))
						if info, err := os.Stat(clean); err == nil && !info.IsDir() {
							static.ServeHTTP(w, r)
							return
						}
						http.ServeFile(w, r, filepath.Join(portalDist, "index.html"))
					})
				}
				portal := httptest.NewTLSServer(mux)
				defer portal.Close()
				f.a.Config.PublicOrigin = portal.URL
				if scheduleProof {
					ctx, cancel := context.WithCancel(context.Background())
					done := make(chan error, 1)
					go func() {
						ticker := time.NewTicker(250 * time.Millisecond)
						defer ticker.Stop()
						for {
							select {
							case <-ctx.Done():
								done <- nil
								return
							case <-ticker.C:
								if err := f.a.DispatchReviewSchedules(ctx); err != nil && ctx.Err() == nil {
									done <- err
									return
								}
							}
						}
					}()
					defer func() {
						cancel()
						if err := <-done; err != nil {
							t.Error("real Core schedule dispatcher", err)
						}
					}()
				}
				ca := filepath.Join(t.TempDir(), "native-local-test-ca.pem")
				if err := os.WriteFile(ca, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: portal.Certificate().Raw}), 0600); err != nil {
					t.Fatal(err)
				}
				evidenceRoot := os.Getenv("OPS_P4_NATIVE_EVIDENCE_DIR")
				if !filepath.IsAbs(evidenceRoot) {
					t.Fatal("explicit absolute local evidence directory required")
				}
				temp, err := os.MkdirTemp(evidenceRoot, "n10-"+pair.label+"-")
				if err != nil {
					t.Fatal(err)
				}
				settings := map[string]string{"root": root, "temp": temp, "portal_origin": portal.URL,
					"ca_file": ca, "brand_id": pair.brand, "brand": pair.label, "shop_id": releasedReviewShop(pair.brand),
					"scenario": scenario, "login": f.login, "admin_login": admin, "workload": f.workload,
					"workspace": f.workspace, "child_python": childPython, "path_probe_root": pathProbeRoot,
					"installed_parent":            installedParent,
					"portal_mode":                 fmt.Sprint(portalDist != ""),
					"schedule_proof":              fmt.Sprint(scheduleProof),
					"default_localappdata_length": fmt.Sprint(len(os.Getenv("LOCALAPPDATA")))}
				cmd := exec.Command(python, "-B", filepath.Join(root, "functions", "p4", "tests", "native_employee_core_helper.py"))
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
				if portalDist != "" {
					var form map[string]any
					if err := decoder.Decode(&form); err != nil || form["event"] != "PORTAL_FORM_READY" || form["original_path"] != filepath.Join(temp, "original.xlsx") || form["marker_path"] != filepath.Join(temp, "task-created.json") {
						t.Fatal("Portal form fixture did not become ready")
					}
					form["entry"] = portal.URL + "/__fixture/login"
					form["ca_file"] = ca
					form["result_window_seconds"] = 300
					data, err := json.Marshal(form)
					if err != nil {
						t.Fatal(err)
					}
					if err := os.WriteFile(filepath.Join(temp, "portal-ready.json"), data, 0600); err != nil {
						t.Fatal(err)
					}
					fmt.Printf("LOCAL_SYNTHETIC_NATIVE_PORTAL_READY %s\n", data)
					_ = os.Stdout.Sync()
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
				if execution.State != "EXECUTION_COMPLETED" || execution.ClosureState != "RECEIVED" || execution.EmployeeID != "user" || execution.BrandID != pair.brand || mapString(execution.Envelope, "task_id") != wire["task_id"] {
					t.Fatalf("unconfirmed actual Core completion: %s/%s", execution.State, execution.ClosureState)
				}
				if strings.Contains(string(data), "fixture-csrf") || strings.Contains(string(data), f.login) {
					t.Fatal("credentials leaked into evidence")
				}
				t.Logf("LOCAL_SYNTHETIC_NATIVE_SOURCE %s", data)
			})
		}
	}
}
