package core

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestSortImageReviewsRequireEmployeeOwnerAndWorkload(t *testing.T) {
	seed := testApp(t)
	if err := MigrateTaskBindings(seed.DB); err != nil {
		t.Fatal(err)
	}
	if err := MigrateTaskWorkspaces(seed.DB); err != nil {
		t.Fatal(err)
	}
	mgWrite(t, seed, "POST", "/applications", map[string]any{"application_id": sortCollectApp, "module_id": "P3", "name": "Synthetic", "actions": []string{"view", "execute"}}, 201)
	for i, b := range []string{anfToolkitBrand, hcoToolkitBrand} {
		if err := seed.DB.Create(&Brand{ID: b, Name: b, Status: "ACTIVE", Epoch: 1, Revision: 1}).Error; err != nil {
			t.Fatal(err)
		}
		mgWrite(t, seed, "PUT", "/brands/"+b+"/applications/"+sortCollectApp, map[string]any{"module_id": "P3", "enabled": true, "expected_revision": 0, "reason": "fixture"}, 200)
		for _, suffix := range []string{"", "/modules/P3"} {
			mgWrite(t, seed, "PUT", "/employees/user/brands/"+b+suffix, map[string]any{"active": true, "expected_revision": 0, "expected_brand_epoch": 1, "reason": "fixture"}, 200)
		}
		mgWrite(t, seed, "POST", "/employees/user/grants", map[string]any{"brand_id": b, "module_id": "P3", "application_id": sortCollectApp, "actions": []string{"view"}, "expected_revision": i + 1, "reason": "fixture"}, 201)
	}
	for _, employee := range []string{"admin", "user"} {
		if err := seed.DB.Create(&LoginSession{EmployeeID: employee, SessionHash: textHash("session-" + employee), CSRFHash: textHash("csrf-" + employee), Active: true, ExpiresAt: now().Add(time.Hour)}).Error; err != nil {
			t.Fatal(err)
		}
	}
	token := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{7}, 32))
	replica := func() (app *App, mux *http.ServeMux) {
		app, err := NewApp(seed.Config, seed.DB, &MemoryVault{}, &SessionIdentity{})
		if err != nil {
			t.Fatal(err)
		}
		app.Config.SharedWorkload = &SharedWorkloadConfig{ServiceID: "fixture"}
		app.SharedTaskTrust = &persistedTaskTrust{db: app.DB, service: "fixture", fingerprint: textHash(token)}
		mux = http.NewServeMux()
		app.registerSITBusinessCallbacks(mux)
		return
	}
	one, privateOne := replica()
	two, privateTwo := replica()
	ticket := strings.Repeat("a", 64)
	base := "/api/core/v1/p3-sort-collections/" + anfToolkitBrand + "/" + ticket
	plan := map[string]any{"brand_id": anfToolkitBrand, "store_code": "ANF0S01", "source_sha256": strings.Repeat("b", 64), "listing_date": "2026-11-01", "rule_queries": []map[string]string{{"category": "女上", "code": "A0116-1"}}, "product_queries": [][]string{{"S1"}}, "collection_sha256": ticket}
	call := func(server http.Handler, method, path, employee, bearer string, body any, status int) map[string]any {
		t.Helper()
		raw, _ := json.Marshal(body)
		r := httptest.NewRequest(method, path, bytes.NewReader(raw))
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("Origin", seed.Config.PublicOrigin)
		r.Header.Set("X-P3-Collection-Employee", employee)
		r.Header.Set("X-CSRF-Token", "csrf-"+employee)
		if employee != "" {
			r.AddCookie(&http.Cookie{Name: sessionCookie, Value: "session-" + employee})
			r.AddCookie(&http.Cookie{Name: csrfCookie, Value: "csrf-" + employee})
		}
		if bearer != "" {
			r.Header.Set("Authorization", "Bearer "+bearer)
		}
		w := httptest.NewRecorder()
		server.ServeHTTP(w, r)
		if w.Code != status {
			t.Fatalf("%s %s: %d expected %d: %s", method, path, w.Code, status, w.Body)
		}
		var result map[string]any
		_ = json.Unmarshal(w.Body.Bytes(), &result)
		return result
	}
	ledger := base + "/image-reviews"
	record := map[string]any{"employee_id": "admin", "task_id": ticket, "idempotency_key": ticket, "request_sha256": ticket, "payload": map[string]string{"kind": "batch", "brand_id": anfToolkitBrand}, "summary": map[string]string{"kind": "batch"}}
	call(privateOne, "POST", ledger, "admin", token, record, 404)
	call(privateOne, "PUT", base+"/request", "admin", "", plan, 200)
	call(privateOne, "POST", ledger, "admin", "", record, 401)
	call(privateOne, "POST", ledger, "", token, record, 401)
	call(privateOne, "POST", ledger, "admin", token, record, 200)
	call(privateTwo, "POST", ledger, "admin", token, record, 200)
	call(privateTwo, "GET", ledger+"/"+ticket, "user", token, nil, 404)
	call(privateTwo, "GET", strings.Replace(ledger, anfToolkitBrand, hcoToolkitBrand, 1)+"/"+ticket, "admin", token, nil, 404)
	call(privateTwo, "GET", ledger+"/"+ticket, "admin", token, nil, 200)
	call(one, "GET", ledger+"/"+ticket, "admin", "", nil, 401)
	call(two, "GET", ledger+"/"+ticket, "admin", token, nil, 200)
	change := map[string]any{"payload": record["payload"], "summary": record["summary"], "expected_revision": 1}
	call(privateTwo, "PUT", ledger+"/"+ticket, "user", token, change, 403)
	call(privateTwo, "PUT", ledger+"/"+ticket, "admin", token, change, 200)
	call(privateOne, "PUT", ledger+"/"+ticket, "admin", token, change, 409)
	replay := call(privateTwo, "POST", ledger, "admin", token, record, 200)
	if replay["revision"] != float64(2) {
		t.Fatal("batch replay lost the updated revision")
	}
	// Individual images and original chunks are evidence, not additional batches.
	for i, kind := range []string{"image", "source", "source-chunk"} {
		key := strings.Repeat([]string{"b", "c", "d"}[i], 64)
		evidence := map[string]any{"employee_id": "admin", "task_id": key, "idempotency_key": key, "request_sha256": key,
			"payload": map[string]string{"kind": kind, "brand_id": anfToolkitBrand, "ticket": ticket},
			"summary": map[string]string{"kind": kind}}
		call(privateOne, "POST", ledger, "admin", token, evidence, 200)
		call(privateTwo, "POST", ledger, "admin", token, evidence, 200)
	}
	var events []AuditEvent
	if err := seed.DB.Where("action LIKE ?", "p3.sort.review.%").Find(&events).Error; err != nil {
		t.Fatal(err)
	}
	want := map[string]float64{"p3.sort.review.create": 1, "p3.sort.review.update": 2}
	for _, event := range events {
		if event.ActorID != "admin" || event.BrandID != anfToolkitBrand || event.ApplicationID != sortCollectApp ||
			event.Category != "MANAGEMENT" || event.Details["task_id"] != ticket || event.Details["revision"] != want[event.Action] {
			t.Fatal(event)
		}
		delete(want, event.Action)
	}
	if len(want) != 0 {
		t.Fatal(want)
	}
	checkManagementUsage(t, seed, "admin", anfToolkitBrand, sortCollectApp, "P3", "p3.sort.review.create", "success", 1)
	checkManagementUsage(t, seed, "admin", anfToolkitBrand, sortCollectApp, "P3", "p3.sort.review.update", "success", 1)
	t.Run("ANF plan has one claim across replicas and never grants a second save", func(t *testing.T) {
		path := base + "/execution"
		call(one, "GET", path, "admin", "", nil, 404)
		for _, app := range []*App{one, two} {
			app.Config.HA = &HAConfig{ClusterID: sitWorkspaceCluster, DeploymentEnvironment: "sit"}
		}
		capture := map[string]any{"collection_sha256": ticket, "observed_at": "2026-11-01T10:12:00Z", "rules": []any{map[string]any{"category": "女上", "response": map[string]any{"success": true}}}, "products": []any{map[string]any{"requested_codes": []string{"S1"}, "response": map[string]any{"success": true}}}}
		got := call(one, "PUT", base+"/capture", "admin", "", capture, 200)
		group := map[string]any{"category": "女上", "rule_code": "TOP_A0116-1", "rule_name": "示例", "before_order": []string{"S1"}, "proposed_order": []string{"S1", "S2"}, "scope_sha256": textHash("scope"), "protected_sha256": textHash("protected")}
		save := map[string]any{"brand_id": anfToolkitBrand, "application_id": sortCollectApp, "task_id": ticket, "source_sha256": plan["source_sha256"], "capture_sha256": got["capture_sha256"], "image_review_batch_id": ticket, "image_review_revision": 2, "store_code": "ANF0S01", "groups": []any{group}}
		pin := func() {
			delete(save, "plan_sha256")
			raw, _ := json.Marshal(save)
			save["plan_sha256"] = textHash(string(raw))
		}
		pin()
		call(privateOne, "PUT", path, "admin", "", save, 401)
		call(privateOne, "PUT", path, "user", token, save, 403)
		call(privateOne, "PUT", path, "admin", token, save, 200)
		call(privateTwo, "PUT", path, "admin", token, save, 200)
		call(one, "GET", path, "user", "", nil, 404)
		call(one, "GET", strings.Replace(path, anfToolkitBrand, hcoToolkitBrand, 1), "admin", "", nil, 404)
		claim := map[string]any{"claim_id": newID(), "plan_sha256": save["plan_sha256"]}
		call(one, "POST", path+"/claim", "admin", "", map[string]any{"claim_id": newID(), "plan_sha256": textHash("stale plan")}, 409)
		got = call(one, "POST", path+"/claim", "admin", "", claim, 200)
		if got["state"] != "CLAIMED" || got["plan"] == nil || got["claim_id"] == nil {
			t.Fatal(got)
		}
		call(two, "POST", path+"/claim", "admin", "", claim, 409)
		view := call(two, "GET", path, "admin", "", nil, 200)
		if view["claim_id"] != nil || view["plan"] != nil {
			t.Fatal("claim leaked through status")
		}
		check := map[string]any{"plan_sha256": save["plan_sha256"], "claim_id": claim["claim_id"]}
		checked := call(two, "POST", path+"/check", "admin", "", check, 200)
		if checked["state"] != "CLAIMED" || checked["claim_id"] != nil || checked["plan"] != nil {
			t.Fatal(checked)
		}
		if err := one.DB.Model(&Employee{}).Where("id = ?", "admin").Update("superadmin", false).Error; err != nil {
			t.Fatal(err)
		}
		call(two, "POST", path+"/check", "admin", "", check, 404)
		if err := one.DB.Model(&Employee{}).Where("id = ?", "admin").Update("superadmin", true).Error; err != nil {
			t.Fatal(err)
		}
		change["expected_revision"] = 2
		call(privateTwo, "PUT", ledger+"/"+ticket, "admin", token, change, 200)
		call(two, "POST", path+"/check", "admin", "", check, 409)
		end := map[string]any{"plan_sha256": save["plan_sha256"], "claim_id": "wrong", "state": "UNKNOWN"}
		call(two, "PUT", path+"/result", "admin", "", end, 409)
		end["claim_id"] = claim["claim_id"] // recover even if first claim response was lost
		call(two, "PUT", path+"/result", "admin", "", end, 200)
		call(one, "PUT", path+"/result", "admin", "", end, 200)
		end["state"] = "VERIFIED"
		call(two, "PUT", path+"/result", "admin", "", end, 409)
		call(one, "POST", path+"/claim", "admin", "", claim, 409)
		group["rule_code"] = "TOP_OTHER"
		pin()
		call(privateTwo, "PUT", path, "admin", token, save, 409)
	})
	t.Run("P3-only employee downloads the ANF integrated package", func(t *testing.T) {
		image := t.TempDir()
		dir := filepath.Join(image, "anf")
		if err := os.Mkdir(dir, 0700); err != nil {
			t.Fatal(err)
		}
		data := []byte("synthetic ANF installer")
		pkg := toolkitRelease{ID: p4PilotWorkerID, Version: "2.0", Size: int64(len(data)), SHA256: textHash(string(data))}
		raw, _ := json.Marshal(brandToolkitCatalog{BrandID: anfToolkitBrand, ApplicationID: anfHcoToolkitApp, Items: []toolkitRelease{pkg}})
		for name, body := range map[string][]byte{"catalog.json": raw, pkg.SHA256 + ".zip": data} {
			if err := os.WriteFile(filepath.Join(dir, name), body, 0600); err != nil {
				t.Fatal(err)
			}
		}
		// With no release registry fixture, use the actual image selector while
		// pointing its immutable directory at these synthetic packages.
		one.Config.HA = &HAConfig{ClusterID: sitWorkspaceCluster, DeploymentEnvironment: "sit"}
		if err := one.DB.AutoMigrate(&HAContract{}); err != nil {
			t.Fatal(err)
		}
		live := HAContract{ID: "core", SourceVersion: "fixture"}
		if err := one.DB.Save(&live).Error; err != nil {
			t.Fatal(err)
		}
		one.anfToolkits = &anfToolkitRelease{active: live, directory: image}
		path := "/api/core/v1/application-toolkits/" + anfToolkitBrand + "/" + sortCollectApp
		items := call(one, "GET", path, "user", "", nil, 200)["items"].([]any)
		if len(items) != 1 || items[0].(map[string]any)["path"] != path+"/"+p4PilotWorkerID+"/content/"+pkg.SHA256 {
			t.Fatal(items)
		}
		call(one, "GET", path+"/"+p4PilotWorkerID+"/content/"+pkg.SHA256, "user", "", nil, 200)
		call(one, "GET", path+"/anf-hco-review-tool/content", "user", "", nil, 404)
		call(one, "GET", strings.Replace(path, anfToolkitBrand, hcoToolkitBrand, 1), "user", "", nil, 403)
		one.Config.HA.DeploymentEnvironment = "production"
		call(one, "GET", path, "user", "", nil, 403)
	})
}
