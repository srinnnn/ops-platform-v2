//go:build baseplatform

package core

import (
	"bytes"
	"context"
	"encoding/json"
	"encoding/pem"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

// Opt-in synthetic integration: real loopback HTTP/TLS and SQLite, not SIT.
func TestP4ScheduleRealWorkerLocalE2E(t *testing.T) {
	python := os.Getenv("OPS_P4_INTEGRATION_PYTHON")
	if python == "" {
		t.Skip("set OPS_P4_INTEGRATION_PYTHON to the approved local runtime")
	}
	if info, err := os.Stat(python); err != nil || info.IsDir() {
		t.Fatal("configured integration Python is not an executable file")
	}
	_, source, _, _ := runtime.Caller(0)
	root := filepath.Clean(filepath.Join(filepath.Dir(source), "..", "..", ".."))
	helper := filepath.Join(root, "functions", "p4", "tests", "run_schedule_worker_local_e2e.py")
	for _, brand := range []string{anfToolkitBrand, hcoToolkitBrand} {
		t.Run(brand, func(t *testing.T) {
			f := newReleasedReviewFixture(t, brand)
			// Explicit synthetic rights exercise the real service archive checks.
			var application Application
			if err := f.a.DB.Take(&application, "id = ?", anfHcoToolkitApp).Error; err != nil {
				t.Fatal(err)
			}
			application.Actions = append(application.Actions, "file.metadata.read")
			if err := f.a.DB.Save(&application).Error; err != nil {
				t.Fatal(err)
			}
			var grant Grant
			if err := f.a.DB.Take(&grant, "employee_id = ? AND brand_id = ?", "user", brand).Error; err != nil {
				t.Fatal(err)
			}
			grant.Actions = application.Actions
			if err := f.a.DB.Save(&grant).Error; err != nil {
				t.Fatal(err)
			}
			adminLogin := portableTestProof(t)
			if err := f.a.DB.Create(&LoginSession{SessionHash: textHash(adminLogin), CSRFHash: textHash("fixture-csrf"), EmployeeID: "admin", Active: true, ExpiresAt: now().Add(time.Hour)}).Error; err != nil {
				t.Fatal(err)
			}
			// Reuse the synthetic seed, then move its snapshot to our own file.
			// Subsequent connections and restarts must read persisted facts.
			fileConfig := f.a.Config
			fileConfig.DatabaseDSN = filepath.Join(t.TempDir(), "scheduled-worker.sqlite")
			if err := f.a.DB.Exec("VACUUM INTO ?", fileConfig.DatabaseDSN).Error; err != nil {
				t.Fatal(err)
			}
			fileDB, err := OpenDB(fileConfig, f.a.Vault)
			if err != nil {
				t.Fatal(err)
			}
			filePool, _ := fileDB.DB()
			defer filePool.Close()
			persisted, err := NewApp(fileConfig, fileDB, f.a.Vault, nil)
			if err != nil {
				t.Fatal(err)
			}
			f.a = persisted
			server := httptest.NewTLSServer(f.a)
			defer server.Close()
			ca := filepath.Join(t.TempDir(), "core-test-ca.pem")
			if err := os.WriteFile(ca, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: server.Certificate().Raw}), 0600); err != nil {
				t.Fatal(err)
			}
			// Run the existing dispatcher, not a test rewrite of its SQL/state.
			schedulerContext, stopScheduler := context.WithCancel(context.Background())
			schedulerDone := make(chan error, 1)
			go func() {
				ticker := time.NewTicker(100 * time.Millisecond)
				defer ticker.Stop()
				for {
					select {
					case <-schedulerContext.Done():
						schedulerDone <- nil
						return
					case <-ticker.C:
						if err := f.a.DispatchReviewSchedules(schedulerContext); err != nil {
							if schedulerContext.Err() != nil {
								schedulerDone <- nil
							} else {
								schedulerDone <- err
							}
							return
						}
					}
				}
			}()
			defer stopScheduler()
			input := map[string]any{"root": root, "core_origin": server.URL, "ca_file": ca, "public_origin": f.a.Config.PublicOrigin,
				"brand_id": brand, "shop_id": releasedReviewShop(brand), "login": f.login, "admin_login": adminLogin,
				"workload": f.workload, "workspace": f.workspace, "temp": t.TempDir(), "lose_remember": brand == hcoToolkitBrand}
			wire, err := json.Marshal(input)
			if err != nil {
				t.Fatal(err)
			}
			ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
			defer cancel()
			cmd := exec.CommandContext(ctx, python, "-B", helper)
			cmd.Stdin = bytes.NewReader(wire)
			cmd.Env = append(os.Environ(), "PYTHONUTF8=1", "PYTHONNOUSERSITE=1")
			output, runErr := cmd.CombinedOutput()
			stopScheduler()
			if err := <-schedulerDone; err != nil {
				t.Fatalf("real dispatcher failed: %v", err)
			}
			if runErr != nil {
				t.Fatalf("local scheduled worker HTTP chain failed: %v\n%s", runErr, output)
			}
			lines := strings.Split(strings.TrimSpace(string(output)), "\n")
			var result struct {
				Result      string `json:"result"`
				TaskID      string `json:"task_id"`
				ScheduleID  string `json:"schedule_id"`
				ExecutionID string `json:"execution_id"`
				ResourceID  string `json:"resource_id"`
			}
			if err := json.Unmarshal([]byte(lines[len(lines)-1]), &result); err != nil || result.Result != "PASS" {
				t.Fatalf("invalid helper result: %s", output)
			}
			var execution Execution
			var schedule reviewSchedule
			if err := f.a.DB.Take(&execution, "id = ?", result.ExecutionID).Error; err != nil {
				t.Fatal(err)
			}
			if err := f.a.DB.Take(&schedule, "id = ?", result.ScheduleID).Error; err != nil {
				t.Fatal(err)
			}
			if execution.EmployeeID != "user" || execution.BrandID != brand || execution.ResourceID != result.ResourceID || mapString(execution.Envelope, "task_id") != result.TaskID ||
				execution.State != "EXECUTION_COMPLETED" || execution.ClosureState != "RECEIVED" || execution.Revision < 4 ||
				schedule.ExecutionID != execution.ID || schedule.TaskID != result.TaskID || schedule.Status != "DISPATCHED" {
				t.Fatal("scheduled final identity/state mismatch")
			}
			var count int64
			if err := f.a.DB.Model(&Execution{}).Count(&count).Error; err != nil || count != 1 {
				t.Fatal("duplicate execution", count, err)
			}
			if err := f.a.DB.Model(&reviewSchedule{}).Count(&count).Error; err != nil || count != 1 {
				t.Fatal("duplicate schedule", count, err)
			}
			readBoth := func(app *App) []map[string]any {
				t.Helper()
				readServer := httptest.NewTLSServer(app)
				defer readServer.Close()
				rows := []map[string]any{}
				for _, audience := range []struct{ prefix, login string }{{"me", f.login}, {"admin", adminLogin}} {
					request, err := http.NewRequest("GET", readServer.URL+"/api/core/v1/"+audience.prefix+"/review-collections/"+result.TaskID+"?brand_id="+brand+"&application_id="+anfHcoToolkitApp, nil)
					if err != nil {
						t.Fatal(err)
					}
					request.AddCookie(&http.Cookie{Name: sessionCookie, Value: audience.login})
					response, err := readServer.Client().Do(request)
					if err != nil {
						t.Fatal(err)
					}
					var row map[string]any
					err = json.NewDecoder(response.Body).Decode(&row)
					response.Body.Close()
					if err != nil || response.StatusCode != 200 || row["execution_id"] != result.ExecutionID || row["schedule_id"] != result.ScheduleID {
						t.Fatal("persisted HTTP projection mismatch", response.StatusCode, err)
					}
					for _, key := range []string{"review_input", "review_result", "execution_source", "file_archive"} {
						if _, ok := row[key].(map[string]any); !ok {
							t.Fatal("missing persisted evidence", key)
						}
					}
					rows = append(rows, row)
				}
				return rows
			}
			originalRows := readBoth(f.a)
			replicaDB, err := OpenDB(fileConfig, f.a.Vault)
			if err != nil {
				t.Fatal(err)
			}
			replicaPool, _ := replicaDB.DB()
			replica, err := NewApp(fileConfig, replicaDB, f.a.Vault, nil)
			if err != nil {
				t.Fatal(err)
			}
			if string(mustJSON(readBoth(replica))) != string(mustJSON(originalRows)) {
				t.Fatal("independent connection changed evidence")
			}
			server.Close()
			if err := filePool.Close(); err != nil {
				t.Fatal(err)
			}
			if err := replicaPool.Close(); err != nil {
				t.Fatal(err)
			}
			restartedDB, err := OpenDB(fileConfig, f.a.Vault)
			if err != nil {
				t.Fatal(err)
			}
			restartedPool, _ := restartedDB.DB()
			defer restartedPool.Close()
			restarted, err := NewApp(fileConfig, restartedDB, f.a.Vault, nil)
			if err != nil {
				t.Fatal(err)
			}
			if string(mustJSON(readBoth(restarted))) != string(mustJSON(originalRows)) {
				t.Fatal("restart changed persisted evidence")
			}
			t.Log(string(output))
			t.Log("independent Core App/SQLite connection and closed-connection restart: employee/admin projections identical")
		})
	}
}
