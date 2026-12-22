package core

import (
	"context"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"
)

type threeBrandHTTPPilot struct {
	Tool            string `json:"tool"`
	Brand           string `json:"brand"`
	BrandID         string `json:"brand_id"`
	ApplicationID   string `json:"application_id"`
	ShopID          string `json:"shop_id"`
	Label           string `json:"label"`
	WorkspaceBearer string `json:"workspace_bearer"`
}

// This optional harness uses a real Core application/database and loopback HTTP.
// It contains no business results: the external Functions process must create them.
func TestThreeBrandHTTPHarness(t *testing.T) {
	manifestPath := os.Getenv("P4_THREE_BRAND_CORE_MANIFEST")
	if manifestPath == "" {
		t.Skip("requires the local three-brand HTTP driver")
	}
	if !filepath.IsAbs(manifestPath) {
		t.Fatal("fixture manifest requires an absolute temporary path")
	}
	seed := testApp(t)
	actions := []string{"view", "execute", "file.upload", "file.download"}
	pilots := []threeBrandHTTPPilot{
		{"bape", "BAPE", bapeToolkitBrand, bapeToolkitApp, "22", "Synthetic BAPE", portableTestProof(t)},
		{"rapido", "RAPIDO", "842552234f8c9496f6c55ba2359ae221", "p4-rapido-review", "sit-rapido-review", "Synthetic RAPIDO", portableTestProof(t)},
		{"columbia", "Columbia", "44fb5b8cf9f4700a8ca57bd06605377e", "p4-columbia-review", "sit-columbia-review", "Synthetic Columbia", portableTestProof(t)},
	}
	switch os.Getenv("P4_HTTP_FIXTURE_SCOPE") {
	case "":
	case "bape":
		pilots = pilots[:1]
	case "rapido", "rapido-coupon":
		pilots = pilots[1:2]
	case "columbia":
		pilots = pilots[2:]
	default:
		t.Fatal("unsupported synthetic HTTP fixture scope")
	}
	if err := seed.DB.Create(&Employee{ID: "outsider", Name: "Synthetic ungranted employee", Status: "ACTIVE", Revision: 1}).Error; err != nil {
		t.Fatal(err)
	}
	for _, p := range pilots {
		if err := seed.DB.Create(&Brand{ID: p.BrandID, Name: p.Label, Status: "ACTIVE", Epoch: 1, Revision: 1}).Error; err != nil {
			t.Fatal(err)
		}
		mgWrite(t, seed, "POST", "/applications", map[string]any{"application_id": p.ApplicationID, "module_id": "P4", "name": p.Label, "actions": actions}, 201)
		mgWrite(t, seed, "PUT", "/brands/"+p.BrandID+"/applications/"+p.ApplicationID, map[string]any{"module_id": "P4", "enabled": true, "expected_revision": 0, "reason": "synthetic HTTP fixture"}, 200)
		for _, suffix := range []string{"", "/modules/P4"} {
			mgWrite(t, seed, "PUT", "/employees/user/brands/"+p.BrandID+suffix, map[string]any{"active": true, "expected_revision": 0, "expected_brand_epoch": 1, "reason": "synthetic HTTP fixture"}, 200)
		}
		var employee Employee
		if err := seed.DB.Take(&employee, "id = ?", "user").Error; err != nil {
			t.Fatal(err)
		}
		mgWrite(t, seed, "POST", "/employees/user/grants", map[string]any{"brand_id": p.BrandID, "module_id": "P4", "application_id": p.ApplicationID, "actions": actions, "expected_revision": employee.Revision, "reason": "synthetic HTTP fixture"}, 201)
	}
	sessions := map[string]map[string]string{}
	for _, employee := range []string{"user", "admin", "outsider"} {
		token, csrf := portableTestProof(t), portableTestProof(t)
		if err := seed.DB.Create(&LoginSession{EmployeeID: employee, SessionHash: textHash(token), CSRFHash: textHash(csrf), Active: true, ExpiresAt: now().Add(time.Hour)}).Error; err != nil {
			t.Fatal(err)
		}
		sessions[employee] = map[string]string{"session": token, "csrf": csrf}
	}
	for _, migrate := range []func() error{func() error { return MigrateTaskBindings(seed.DB) }, func() error { return MigrateTaskWorkspaces(seed.DB) }, func() error { return MigrateReviewSessions(seed.DB) }, func() error { return MigrateExecutionDisplayNames(seed.DB) }, func() error { return MigrateTaskNotifications(seed.DB) }, func() error { return MigrateTaskNotificationRequests(seed.DB) }} {
		if err := migrate(); err != nil {
			t.Fatal(err)
		}
	}
	workload := portableTestProof(t)
	cfg := seed.Config
	cfg.EnableLocal = false
	cfg.PublicOrigin = "https://functions.synthetic.invalid"
	cfg.SharedNASRoot = t.TempDir()
	cfg.StorageRoot = cfg.SharedNASRoot
	cfg.PortableReviewSessions = true
	cfg.TaskNotifications = &TaskNotificationConfig{AppID: "fixture-notifications", SecretRef: "fixture-notifications-secret"}
	cfg.SharedWorkload = &SharedWorkloadConfig{ServiceID: "three-brand-http-fixture", SigningKeyRef: "fixture-sign", VerifierRef: "fixture-workload"}
	vault := &MemoryVault{Values: map[string]string{"fixture-sign": base64.StdEncoding.EncodeToString([]byte(strings.Repeat("K", 32))), "fixture-workload": textHash(workload)}}
	vault.Values["fixture-notifications-secret"] = "synthetic-no-provider-worker"
	for _, p := range pilots {
		scope := ReviewPilotScope{BrandID: p.BrandID, ApplicationID: p.ApplicationID}
		cfg.SharedWorkload.ReviewPilots = append(cfg.SharedWorkload.ReviewPilots, scope)
		cfg.PortableReviewClosureScopes = append(cfg.PortableReviewClosureScopes, scope)
		ref := "fixture-workspace-" + p.Tool
		cfg.SharedWorkload.WorkspaceScopes = append(cfg.SharedWorkload.WorkspaceScopes, TaskWorkspaceScope{ModuleID: "P4", BrandID: p.BrandID, ApplicationID: p.ApplicationID, VerifierRef: ref})
		vault.Values[ref] = textHash(p.WorkspaceBearer)
		// Queue-only local recipient. This harness never starts the provider sender.
		id := "a1111111-1111-4111-8111-111111111111"
		if p.Tool == "rapido" {
			id = "a2222222-2222-4222-8222-222222222222"
		}
		if p.Tool == "columbia" {
			id = "a3333333-3333-4333-8333-333333333333"
		}
		if err := seed.DB.Create(&TaskNotificationRecipientBinding{ID: id, EmployeeID: "user", BrandID: p.BrandID, ApplicationID: p.ApplicationID, Kind: "person", ProviderApplicationID: cfg.TaskNotifications.AppID, ProviderID: "ou_synthetic_fixture", Name: "合成接收者", Active: true}).Error; err != nil {
			t.Fatal(err)
		}
	}
	a, err := NewApp(cfg, seed.DB, vault, nil)
	if err != nil {
		t.Fatal(err)
	}
	if os.Getenv("P4_HTTP_FIXTURE_SCOPE") == "rapido-coupon" {
		if err := MigrateEmployeeDeviceBindings(a.DB); err != nil {
			t.Fatal(err)
		}
		if err := a.DB.Create(&IdentityMapping{ID: newID(), EmployeeID: "user", SubjectKey: newID(), Revision: 1}).Error; err != nil {
			t.Fatal(err)
		}
		a.Config.EmployeeDeviceBindings = true
		a.Config.HA = &HAConfig{SigningSecretRef: "test-device-sign", EncryptionSecretRef: "test-device-enc"}
		vault.Values["test-device-sign"] = base64.StdEncoding.EncodeToString([]byte(strings.Repeat("D", 32)))
		vault.Values["test-device-enc"] = base64.StdEncoding.EncodeToString([]byte(strings.Repeat("E", 32)))
	}
	// Exercise the existing production due/expiry pass in this optional local
	// harness as well; no business algorithm runs in Core.
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() {
		ticker := time.NewTicker(time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				if err := a.DispatchReviewSchedules(ctx); err != nil && ctx.Err() == nil {
					t.Errorf("synthetic schedule pass: %v", err)
					return
				}
			}
		}
	}()
	stopToken := portableTestProof(t)
	stopped := make(chan struct{})
	var once sync.Once
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/__fixture/expire" {
			if r.Method != "POST" || subtle.ConstantTimeCompare([]byte(r.Header.Get("Authorization")), []byte("Bearer "+stopToken)) != 1 {
				http.Error(w, "fixture authorization required", 403)
				return
			}
			var body struct {
				ExecutionID string `json:"execution_id"`
			}
			if json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body) != nil || !validID(body.ExecutionID) {
				http.Error(w, "invalid synthetic execution", 422)
				return
			}
			var execution Execution
			if a.DB.Take(&execution, "id = ?", body.ExecutionID).Error != nil {
				http.Error(w, "synthetic execution not found", 404)
				return
			}
			if err := a.DB.Model(&execution).Update("lease_expires_at", now().Add(-time.Second)).Error; err != nil {
				http.Error(w, "synthetic lease expiry failed", 500)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			fmt.Fprint(w, `{"expired":true}`)
			return
		}
		if r.URL.Path == "/__fixture/stop" {
			if r.Method != "POST" || subtle.ConstantTimeCompare([]byte(r.Header.Get("Authorization")), []byte("Bearer "+stopToken)) != 1 {
				http.Error(w, "fixture authorization required", 403)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			fmt.Fprint(w, `{"stopped":true}`)
			once.Do(func() { close(stopped) })
			return
		}
		a.ServeHTTP(w, r)
	}))
	defer server.Close()
	manifest := map[string]any{"core_url": server.URL, "public_origin": cfg.PublicOrigin, "sessions": sessions, "workload_bearer": workload, "pilots": pilots, "stop_url": server.URL + "/__fixture/stop", "expire_url": server.URL + "/__fixture/expire", "stop_token": stopToken}
	raw, err := json.Marshal(manifest)
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(manifestPath, raw, 0600); err != nil {
		t.Fatal(err)
	}
	t.Log("real loopback Core harness ready; synthetic credentials withheld")
	select {
	case <-stopped:
	case <-time.After(4 * time.Minute):
		t.Fatal("three-brand HTTP driver did not finish")
	}
	verifyThreeBrandHTTPMonitoring(t, a, server.URL, sessions, pilots)
}

func threeBrandRead(t *testing.T, base, path, session string, status int) map[string]json.RawMessage {
	t.Helper()
	req, err := http.NewRequest("GET", base+"/api/core/v1"+path, nil)
	if err != nil {
		t.Fatal(err)
	}
	if session != "" {
		req.AddCookie(&http.Cookie{Name: sessionCookie, Value: session})
	}
	client := &http.Client{Timeout: 10 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != status {
		t.Fatalf("monitor HTTP %s returned %d want %d: %s", path, resp.StatusCode, status, raw)
	}
	if status == 200 && resp.Header.Get("Cache-Control") != "no-store" {
		t.Fatal("monitor read permits stale or shared caching")
	}
	var result map[string]json.RawMessage
	if err = json.Unmarshal(raw, &result); err != nil {
		t.Fatal(err)
	}
	return result
}

func verifyThreeBrandHTTPMonitoring(t *testing.T, a *App, base string, sessions map[string]map[string]string, pilots []threeBrandHTTPPilot) {
	t.Helper()
	for _, p := range pilots {
		scope := workspaceScope{service: a.Config.SharedWorkload.ServiceID, module: "P4", app: p.ApplicationID, brand: p.BrandID}
		var stored []serviceTaskWorkspace
		if err := a.DB.Select("task_id,employee_id,task_key,employee_scope,summary").Find(&stored).Error; err != nil {
			t.Fatal(err)
		}
		expected := map[string]reviewCollectionPublic{}
		for _, row := range stored {
			if row.TaskKey != scope.key("task", row.TaskID) || row.EmployeeScope != scope.key("employee", row.EmployeeID) {
				continue
			}
			var summary reviewCollectionPublic
			if err := json.Unmarshal([]byte(row.Summary), &summary); err != nil {
				t.Fatal(err)
			}
			if summary.Version != reviewCollectionVersion {
				t.Fatal("Functions did not publish p4-review-v2")
			}
			expected[row.TaskID] = summary
		}
		if len(expected) == 0 {
			t.Fatalf("no actual Functions task was stored for %s", p.Tool)
		}
		path := "/admin/review-collections?brand_id=" + p.BrandID + "&application_id=" + p.ApplicationID
		threeBrandRead(t, base, path, sessions["user"]["session"], 403)
		threeBrandRead(t, base, path, "", 401)
		seen := map[string]bool{}
		outcomes := map[string]int{"PASS": 0, "FAIL": 0, "UNKNOWN": 0}
		states := map[string]int{}
		results := 0
		cursor := ""
		for {
			query := path + "&limit=1"
			if cursor != "" {
				query += "&cursor=" + url.QueryEscape(cursor)
			}
			page := threeBrandRead(t, base, query, sessions["admin"]["session"], 200)
			var items []reviewCollectionItem
			if err := json.Unmarshal(page["items"], &items); err != nil {
				t.Fatal(err)
			}
			if len(items) > 1 {
				t.Fatal("monitor pagination exceeded requested page size")
			}
			for _, item := range items {
				raw, ok := expected[item.TaskID]
				if !ok || seen[item.TaskID] {
					t.Fatal("monitor crossed scope or duplicated a task")
				}
				seen[item.TaskID] = true
				if item.EmployeeID != raw.Identity.EmployeeID || item.BrandID != p.BrandID || item.ApplicationID != p.ApplicationID || item.ShopID != p.ShopID || item.Tool != p.Tool || item.Operation != raw.Identity.Operation {
					t.Fatal("monitor identity differs from Functions source")
				}
				var detail reviewCollectionItem
				detailPath := "/admin/review-collections/" + item.TaskID + "?brand_id=" + p.BrandID + "&application_id=" + p.ApplicationID
				doc := threeBrandRead(t, base, detailPath, sessions["admin"]["session"], 200)
				encoded, _ := json.Marshal(doc)
				if err := json.Unmarshal(encoded, &detail); err != nil {
					t.Fatal(err)
				}
				if detail.Outcome != item.Outcome || detail.BindingState != item.BindingState || !reflect.DeepEqual(detail.Collection, item.Collection) || !reflect.DeepEqual(detail.Timing, item.Timing) {
					t.Fatal("monitor list/detail facts disagree")
				}
				computed := raw.ReviewResult != nil && validSHA256(raw.ReviewResult.ResultSHA256)
				if computed {
					if detail.BindingState != "BOUND" || !reflect.DeepEqual(detail.Timing, raw.Timing) {
						t.Fatal("executed task binding or measured timing differs from actual Functions summary")
					}
					if detail.Timing.ExecutionMs == nil || detail.ExecutionFinishedAt == nil || detail.Timing.DeliveryMs == nil || detail.DeliveryFinishedAt == nil {
						t.Fatal("executed task has no measured execution/delivery timing")
					}
					if raw.ReviewResult.Complete {
						if detail.ReviewResult == nil || !reflect.DeepEqual(detail.ReviewResult, raw.ReviewResult) {
							t.Fatal("complete result differs from actual Functions summary")
						}
					} else if detail.Outcome != "UNKNOWN" || detail.ReviewResult != nil {
						t.Fatal("executed incomplete task was promoted into a complete business result")
					}
				} else if detail.Outcome != "UNKNOWN" || detail.ReviewResult != nil || detail.Timing.ExecutionMs != nil || detail.Timing.DeliveryMs != nil {
					t.Fatal("unexecuted draft was promoted into a result or measured execution")
				}
				if doc["payload"] != nil {
					t.Fatal("monitor disclosed private task payload")
				}
				outcomes[item.Outcome]++
				states[item.State]++
				if item.ReviewResult != nil {
					results++
				}
				for _, other := range pilots {
					if other.Tool != p.Tool {
						threeBrandRead(t, base, "/admin/review-collections/"+item.TaskID+"?brand_id="+other.BrandID+"&application_id="+other.ApplicationID, sessions["admin"]["session"], 404)
					}
				}
			}
			var next *string
			if err := json.Unmarshal(page["next_cursor"], &next); err != nil {
				t.Fatal(err)
			}
			if next == nil {
				break
			}
			if *next == cursor {
				t.Fatal("monitor cursor did not advance")
			}
			cursor = *next
		}
		if len(seen) != len(expected) {
			t.Fatal("monitor did not return every task stored by Functions")
		}
		stats := threeBrandRead(t, base, "/admin/review-collections/summary?brand_id="+p.BrandID+"&application_id="+p.ApplicationID, sessions["admin"]["session"], 200)
		var total int
		var resultCount int
		var actualOutcomes, actualStates map[string]int
		json.Unmarshal(stats["total"], &total)
		json.Unmarshal(stats["result_count"], &resultCount)
		json.Unmarshal(stats["outcomes"], &actualOutcomes)
		json.Unmarshal(stats["states"], &actualStates)
		if total != len(expected) || resultCount != results || !reflect.DeepEqual(outcomes, actualOutcomes) || !reflect.DeepEqual(states, actualStates) {
			t.Fatal("monitor summary does not cover the complete independently paged task set")
		}
		for state, count := range states {
			filtered := threeBrandRead(t, base, "/admin/review-collections/summary?brand_id="+p.BrandID+"&application_id="+p.ApplicationID+"&state="+url.QueryEscape(state), sessions["admin"]["session"], 200)
			var actual int
			json.Unmarshal(filtered["total"], &actual)
			if actual != count {
				t.Fatal("monitor state filter changed the independently observed count")
			}
		}
		empty := threeBrandRead(t, base, "/admin/review-collections/summary?brand_id="+p.BrandID+"&application_id="+p.ApplicationID+"&employee_id=outsider", sessions["admin"]["session"], 200)
		var filteredTotal int
		json.Unmarshal(empty["total"], &filteredTotal)
		if filteredTotal != 0 {
			t.Fatal("monitor employee filter exposed another employee's tasks")
		}
	}
}
