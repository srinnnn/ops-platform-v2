//go:build baseplatform

package core

import (
	"bytes"
	"context"
	"encoding/json"
	"encoding/pem"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

// Optional local protocol integration. No Python/runtime install is performed;
// CI without the explicit runtime keeps the ordinary Go-only test boundary.
func TestReviewRealWorkerLoop(t *testing.T) {
	python := os.Getenv("OPS_P4_INTEGRATION_PYTHON")
	if python == "" {
		t.Skip("set OPS_P4_INTEGRATION_PYTHON to the approved local Python runtime")
	}
	if info, err := os.Stat(python); err != nil || info.IsDir() {
		t.Fatal("configured integration Python is not an executable file")
	}
	_, source, _, _ := runtime.Caller(0)
	root := filepath.Clean(filepath.Join(filepath.Dir(source), "..", "..", ".."))
	helper := filepath.Join(root, "functions", "p4", "tests", "real_worker_loop_helper.py")
	if _, err := os.Stat(helper); err != nil {
		t.Fatal(err)
	}
	for _, scenario := range []string{"complete", "close-fails", "lease-expires"} {
		for _, brand := range []string{anfToolkitBrand, hcoToolkitBrand} {
			t.Run(scenario+"/"+brand, func(t *testing.T) {
				f := newReleasedReviewFixture(t, brand)
				if scenario == "lease-expires" {
					f.a.Config.LeaseSeconds = 1
				}
				// Real file metadata reading must be declared, not bypassed by the harness.
				var app Application
				if err := f.a.DB.Take(&app, "id = ?", anfHcoToolkitApp).Error; err != nil {
					t.Fatal(err)
				}
				app.Actions = append(app.Actions, "file.metadata.read")
				if err := f.a.DB.Save(&app).Error; err != nil {
					t.Fatal(err)
				}
				var grant Grant
				if err := f.a.DB.Take(&grant, "employee_id = ? AND brand_id = ?", "user", brand).Error; err != nil {
					t.Fatal(err)
				}
				grant.Actions = app.Actions
				if err := f.a.DB.Save(&grant).Error; err != nil {
					t.Fatal(err)
				}
				adminLogin := portableTestProof(t)
				if err := f.a.DB.Create(&LoginSession{SessionHash: textHash(adminLogin), CSRFHash: textHash("fixture-csrf"), EmployeeID: "admin", Active: true, ExpiresAt: now().Add(time.Hour)}).Error; err != nil {
					t.Fatal(err)
				}
				server := httptest.NewTLSServer(f.a)
				defer server.Close()
				ca := filepath.Join(t.TempDir(), "core-test-ca.pem")
				if err := os.WriteFile(ca, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: server.Certificate().Raw}), 0600); err != nil {
					t.Fatal(err)
				}
				input := map[string]string{"scenario": scenario, "root": root, "core_origin": server.URL, "ca_file": ca, "public_origin": f.a.Config.PublicOrigin, "brand_id": brand, "shop_id": releasedReviewShop(brand), "login": f.login, "admin_login": adminLogin, "workload": f.workload, "workspace": f.workspace, "temp": t.TempDir()}
				wire, err := json.Marshal(input)
				if err != nil {
					t.Fatal(err)
				}
				ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
				defer cancel()
				cmd := exec.CommandContext(ctx, python, "-B", helper)
				cmd.Stdin = bytes.NewReader(wire)
				cmd.Env = append(os.Environ(), "PYTHONUTF8=1", "PYTHONNOUSERSITE=1")
				out, err := cmd.CombinedOutput()
				if err != nil {
					t.Fatalf("real Core/P4 HTTP protocol integration failed: %v\n%s", err, out)
				}
				lines := strings.Split(strings.TrimSpace(string(out)), "\n")
				var result struct {
					TaskID      string `json:"task_id"`
					ExecutionID string `json:"execution_id"`
					Result      string `json:"result"`
				}
				if err := json.Unmarshal([]byte(lines[len(lines)-1]), &result); err != nil || result.Result != "PASS" {
					t.Fatalf("invalid worker result: %s", out)
				}
				var ex Execution
				if err := f.a.DB.Take(&ex, "id = ?", result.ExecutionID).Error; err != nil {
					t.Fatal(err)
				}
				if ex.EmployeeID != "user" || ex.BrandID != brand || mapString(ex.Envelope, "task_id") != result.TaskID || ex.SourceApplication != "ops-p4-review" || ex.Revision < 3 {
					t.Fatal("persisted execution identity or renewal mismatch")
				}
				var account AccountLock
				if err := f.a.DB.Take(&account, "account_ref = ?", ex.AccountRef).Error; err != nil {
					t.Fatal(err)
				}
				var count int64
				if err := f.a.DB.Model(&Execution{}).Count(&count).Error; err != nil || count != 1 {
					t.Fatal("worker duplicated execution")
				}
				if scenario == "complete" {
					if ex.State != "EXECUTION_COMPLETED" || ex.ClosureState != "RECEIVED" || account.ExecutionID != "" {
						t.Fatalf("unconfirmed final state: %s/%s", ex.State, ex.ClosureState)
					}
				} else {
					expectedState := "RUNNING"
					if scenario == "lease-expires" {
						expectedState = "OUTCOME_UNKNOWN"
					}
					if ex.State != expectedState || ex.ClosureState != "" || account.ExecutionID != ex.ID {
						t.Fatalf("unsafe failed closure: %s/%s", ex.State, ex.ClosureState)
					}
					if scenario == "lease-expires" && (ex.LeaseExpiresAt == nil || ex.LeaseExpiresAt.After(now())) {
						t.Fatal("lease never actually expired")
					}
				}
				t.Log(string(out))
			})
		}
	}
}
