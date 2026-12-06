package core

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

func TestBAPEEmployeePriceArchiveAndBatches(t *testing.T) {
	a, b, _ := sfNodes(t)
	if err := MigrateTaskBindings(a.DB); err != nil {
		t.Fatal(err)
	}
	if err := MigrateTaskWorkspaces(a.DB); err != nil {
		t.Fatal(err)
	}
	actions := []string{"view", "execute", "file.upload", "file.download", "file.metadata.read"}
	mgWrite(t, a, "POST", "/applications", map[string]any{"application_id": bapePriceApp, "module_id": "P3", "name": "Price", "actions": actions}, 201)
	if err := a.DB.Create(&Brand{ID: bapeToolkitBrand, Name: "Synthetic BAPE", Status: "ACTIVE", Epoch: 1, Revision: 1}).Error; err != nil {
		t.Fatal(err)
	}
	mgWrite(t, a, "PUT", "/brands/"+bapeToolkitBrand+"/applications/"+bapePriceApp, map[string]any{"module_id": "P3", "enabled": true, "expected_revision": 0, "reason": "fixture"}, 200)
	mgWrite(t, a, "POST", "/applications", map[string]any{"application_id": bapeToolkitApp, "module_id": "P4", "name": "Verify", "actions": actions}, 201)
	mgWrite(t, a, "PUT", "/brands/"+bapeToolkitBrand+"/applications/"+bapeToolkitApp, map[string]any{"module_id": "P4", "enabled": true, "expected_revision": 0, "reason": "fixture"}, 200)
	for _, suffix := range []string{"", "/modules/P3"} {
		mgWrite(t, a, "PUT", "/employees/user/brands/"+bapeToolkitBrand+suffix, map[string]any{"active": true, "expected_revision": 0, "expected_brand_epoch": 1, "reason": "fixture"}, 200)
	}
	// sfNodes previously enrolled the employee for another test application.
	var employee Employee
	if err := a.DB.First(&employee, "id = ?", "user").Error; err != nil {
		t.Fatal(err)
	}
	mgWrite(t, a, "POST", "/employees/user/grants", map[string]any{"brand_id": bapeToolkitBrand, "module_id": "P3", "application_id": bapePriceApp,
		"actions": []string{"view", "file.download"}, "expected_revision": employee.Revision, "reason": "fixture"}, 201)
	dir := filepath.Clean(t.TempDir())
	for _, n := range []*App{a, b} {
		n.Config.SharedNASRoot = dir
		n.Config.EnableLocal = false
		n.Config.MaxFileBytes = 10 << 20
		n.Config.SharedWorkload = &SharedWorkloadConfig{ServiceID: "fixture-workload"}
	}
	raw := bytes.Repeat([]byte("x"), (10<<20)+16)
	sha := textHash(string(raw))
	base := "/bape/price-workspaces/shop"
	path := base + "/files/" + sha
	req := func(n *App, method, url, who string, body []byte, want int) []byte {
		r := httptest.NewRequest(method, "/api/core/v1"+url, bytes.NewReader(body))
		r.Header.Set("X-Synthetic-Identity", who)
		if method == "PUT" || method == "POST" {
			r.Header.Set("Content-Type", "application/octet-stream")
			r.Header.Set("Content-Disposition", "attachment; filename=sample.xlsb")
			r.Header.Set("X-File-Role", "original")
			r.Header.Set("X-File-Size", strconv.Itoa(len(body)))
			r.Header.Set("X-File-SHA256", sha)
		}
		w := httptest.NewRecorder()
		n.ServeHTTP(w, r)
		if w.Code != want {
			t.Fatalf("%s %s = %d, want %d: %.160s", method, url, w.Code, want, w.Body.Bytes())
		}
		return w.Body.Bytes()
	}
	req(a, "PUT", path, "user", raw, 403)
	var receipt serviceArchiveReceipt
	if err := json.Unmarshal(req(a, "PUT", path, "admin", raw, 201), &receipt); err != nil {
		t.Fatal(err)
	}
	req(b, "PUT", path, "admin", raw, 200)
	reply := req(b, "POST", base+"/files", "admin", raw, 200)
	var uploaded struct {
		ID   string `json:"file_id"`
		Name string `json:"name"`
	}
	if json.Unmarshal(reply, &uploaded) != nil || uploaded.ID != sha || uploaded.Name != "sample.xlsb" {
		t.Fatal("server digest mismatch")
	}
	verifyBase := "/bape/verification-workspaces/shop"
	req(b, "GET", verifyBase+"/files/"+sha, "admin", nil, 404)
	req(a, "POST", verifyBase+"/files", "admin", raw, 201)
	draft := map[string]any{"file_id": sha, "mapping": map[string]any{"sheet": "A"}, "submission_id": "draft-1"}
	save := func(n *App, rev int, value any, want int) {
		mgRequest(t, n, "PUT", base+"/pending", "admin", "", map[string]any{"expected_revision": rev, "request": value}, want)
	}
	save(a, 0, draft, 200)
	save(b, 0, draft, 200)
	other := mgRequest(t, b, "GET", verifyBase+"/pending", "admin", "", nil, 200)
	if other["request"] != nil {
		t.Fatal("cross-workflow draft")
	}
	if mgRequest(t, b, "GET", base+"/pending", "user", "", nil, 200)["request"] != nil {
		t.Fatal("cross-employee draft")
	}
	draft["mode"] = "DIRECT"
	save(b, 0, draft, 409)
	save(b, 1, draft, 200)
	save(a, 2, nil, 200)
	if mgRequest(t, b, "GET", base+"/pending", "admin", "", nil, 200)["request"] != nil {
		t.Fatal("closed draft still active")
	}
	computed := 0
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := r.ParseMultipartForm(24 << 20); err != nil {
			t.Error(err)
			w.WriteHeader(400)
			return
		}
		defer r.MultipartForm.RemoveAll()
		fp, header, err := r.FormFile("file")
		if err != nil {
			t.Error(err)
			w.WriteHeader(400)
			return
		}
		defer fp.Close()
		data, err := io.ReadAll(fp)
		if err != nil || !bytes.Equal(raw, data) || header.Filename != "sample.xlsb" {
			t.Fatal("relayed original changed")
		}
		switch r.URL.Path {
		case "/api/p4/v1/bape/price-verifications":
			if r.Header.Get("Idempotency-Key") != "pending-key" || r.FormValue("shop_id") != "shop" || r.FormValue("mapping") == "" {
				t.Error("lost dispatch identity")
			}
			w.WriteHeader(202)
		case "/api/p3/v1/brands/" + bapeToolkitBrand + "/bape-price-source":
			if r.FormValue("options") == "" {
				t.Error("lost mapping")
			}
		default:
			t.Error("unexpected route", r.URL.Path)
			w.WriteHeader(404)
			return
		}
		computed++
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer target.Close()
	a.registerBAPEEmployeePortal(target.Client(), target.URL)
	compute := func(path string, payload map[string]any, status int) {
		data, _ := json.Marshal(payload)
		r := httptest.NewRequest("POST", "/api/core/v1"+path, bytes.NewReader(data))
		r.Header.Set("X-Synthetic-Identity", "admin")
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("Idempotency-Key", "pending-key")
		w := httptest.NewRecorder()
		a.ServeHTTP(w, r)
		if w.Code != status {
			t.Fatalf("compute %s %d %s", path, w.Code, w.Body.String())
		}
	}
	compute(path+"/inspection", map[string]any{"mapping": map[string]any{"sheet": "A"}}, 200)
	compute(verifyBase+"/verifications", map[string]any{"file_id": sha, "mapping": map[string]any{"sheet": "A"}}, 202)
	if computed != 2 {
		t.Fatal("archived computations missing")
	}
	req(b, "GET", path, "user", nil, 404)
	req(b, "GET", strings.Replace(path, "/shop/", "/other/", 1), "admin", nil, 404)
	if !bytes.Equal(req(b, "GET", path+"/content", "admin", nil, 200), raw) {
		t.Fatal("archive changed")
	}
	req(a, "GET", "/files/"+receipt.FileID+"/metadata?brand_id="+bapeToolkitBrand, "user", nil, 404)
	p4id := strings.Repeat("a", 32)
	id := strings.Repeat("b", 32)
	scope := workspaceScope{service: "fixture-workload", module: "P4", app: bapeToolkitApp, brand: bapeToolkitBrand}
	calculated := map[string]string{"source_sha256": sha, "computed_by": "functions", "evidence_sha256": strings.Repeat("d", 64)}
	resultBytes, _ := json.Marshal(calculated)
	rawTask, _ := json.Marshal(map[string]any{"archive": map[string]any{"inputs": map[string]any{"state": "VERIFIED", "files": []any{map[string]string{"file_id": "fixture"}}}}, "task": map[string]any{"task_id": p4id, "employee_id": "admin", "shop_id": "shop",
		"brand_id": bapeToolkitBrand, "application_id": bapeToolkitApp, "tool": "bape", "operation": "price_review",
		"standard_sha256": sha, "execution_id": "exec", "result": calculated,
		"result_receipt": map[string]string{"task_id": p4id, "execution_id": "exec", "result_id": strings.Repeat("e", 32), "result_sha256": textHash(string(resultBytes))}}})
	pk := scope.key("task", p4id)
	record := serviceTaskWorkspace{TaskKey: pk, OwnerKey: pk, EmployeeScope: "fixture", CreationNonce: newID(), TaskID: p4id, EmployeeID: "admin", IdempotencyKey: "fixture", RequestSHA256: textHash(string(rawTask)), Revision: 1, Payload: workspaceJSON(rawTask), Summary: "{}"}
	if err := a.DB.Create(&record).Error; err != nil {
		t.Fatal(err)
	}
	request := map[string]any{"file_id": sha, "mapping": map[string]string{"sheet": "Prices"}, "exclusions": map[string]string{"3": "fixture"}, "mode": "DIRECT", "collection": map[string]string{"task_id": p4id, "shop_id": "shop"}}
	mgRequest(t, a, "PUT", base+"/batches/"+id, "admin", "", request, 200)
	mgRequest(t, b, "PUT", base+"/batches/"+id, "admin", "", request, 200)
	mgRequest(t, b, "GET", base+"/batches/"+id, "user", "", nil, 404)
	mgRequest(t, b, "PUT", base+"/batches/"+id, "user", "", request, 403)
	if got := mgRequest(t, b, "GET", base+"/batches", "admin", "", nil, 200)["items"].([]any); len(got) != 1 {
		t.Fatalf("wrong history %v", got)
	}
	request["mode"] = "PROMOTION"
	mgRequest(t, b, "PUT", base+"/batches/"+id, "admin", "", request, 409)
	broken := strings.Replace(string(rawTask), textHash(string(resultBytes)), strings.Repeat("0", 64), 1)
	if err := a.DB.Model(&serviceTaskWorkspace{}).Where("task_key=?", pk).Update("payload", workspaceJSON(broken)).Error; err != nil {
		t.Fatal(err)
	}
	mgRequest(t, b, "PUT", base+"/batches/"+strings.Repeat("c", 32), "admin", "", request, 409)
}
