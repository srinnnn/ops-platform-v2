package core

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"testing"
	"time"

	"gorm.io/gorm"
)

func TestBAPEEvidenceAcrossReplicasWithoutGenericFileAccess(t *testing.T) {
	checkPrivatePartsAcrossReplicas(t, bapeParts, "/bape-evidence/", "evidence-000001.json.part", "evidence-000002.json.part")
}
func TestRitualsPDFAcrossReplicasWithoutGenericFileAccess(t *testing.T) {
	name := "source-" + textHash("sample")
	checkPrivatePartsAcrossReplicas(t, ritualsPDFParts, "/rituals-pdf/", name+"-000.pdf.part", name+"-001.pdf.part")
}
func checkPrivatePartsAcrossReplicas(t *testing.T, policy privatePartPolicy, route, name, nextName string) {
	t.Helper()
	seed := testApp(t)
	brand, appID := policy.brand, policy.app
	scope := SharedTaskScope{BrandID: brand, ModuleID: "P4", ApplicationID: appID, TaskID: "task-evidence"}
	grants := []string{"view", "file.upload", "execute"}
	if err := seed.DB.Create(&Brand{ID: brand, Name: "synthetic", Status: "ACTIVE", Epoch: 1, Revision: 1}).Error; err != nil {
		t.Fatal(err)
	}
	mgWrite(t, seed, "POST", "/applications", map[string]any{"application_id": appID, "module_id": "P4", "name": "fixture", "actions": grants}, 201)
	mgWrite(t, seed, "PUT", "/brands/"+brand+"/applications/"+appID, map[string]any{"module_id": "P4", "enabled": true, "expected_revision": 0, "reason": "fixture"}, 200)
	for _, suffix := range []string{"", "/modules/P4"} {
		mgWrite(t, seed, "PUT", "/employees/user/brands/"+brand+suffix, map[string]any{"active": true, "expected_revision": 0, "expected_brand_epoch": 1, "reason": "fixture"}, 200)
	}
	initial := mgWrite(t, seed, "POST", "/employees/user/grants", map[string]any{"brand_id": brand, "module_id": "P4", "application_id": appID, "actions": grants, "expected_revision": 1, "reason": "fixture"}, 201)
	if err := MigrateTaskBindings(seed.DB); err != nil {
		t.Fatal(err)
	}
	if err := MigrateTaskWorkspaces(seed.DB); err != nil {
		t.Fatal(err)
	}
	cfg := seed.Config
	cfg.EnableLocal = false
	cfg.SharedNASRoot = t.TempDir()
	cfg.MaxFileBytes = 10 << 20
	serviceBearer := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{1}, 32))
	workspaceBearer := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{2}, 32))
	vault := &MemoryVault{Values: map[string]string{"fixture-sign": base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{3}, 32)), "fixture-verify": textHash(serviceBearer), "fixture-bape": textHash(workspaceBearer)}}
	cfg.SharedWorkload = &SharedWorkloadConfig{ServiceID: "fixture-workload", SigningKeyRef: "fixture-sign", VerifierRef: "fixture-verify", ReviewPilots: []ReviewPilotScope{{BrandID: brand, ApplicationID: appID}},
		WorkspaceScopes: []TaskWorkspaceScope{{ModuleID: "P4", ApplicationID: appID, BrandID: brand, VerifierRef: "fixture-bape"}}}
	if policy.app == ritualsPDFParts.app {
		cfg.SharedWorkload.ReviewPilots = nil
	}
	open := func() *App {
		a, err := NewApp(cfg, seed.DB, vault, seed.Identity)
		if err != nil {
			t.Fatal(err)
		}
		return a
	}
	one, two := open(), open()
	raw := func(v any) *bytes.Reader {
		b, e := json.Marshal(v)
		if e != nil {
			t.Fatal(e)
		}
		return bytes.NewReader(b)
	}
	work := "/service-task-workspaces/P4/" + appID + "/" + brand + "/tasks"
	archiveTestRequest(t, one, "POST", work, workspaceBearer, raw(createWorkspaceRequest{TaskID: scope.TaskID, EmployeeID: "user", IdempotencyKey: "fixture-request", RequestSHA256: textHash("fixture"), Payload: json.RawMessage("{}"), Summary: json.RawMessage("{}")}), nil, 201)
	intent := map[string]any{"employee_id": "user", "task_id": scope.TaskID, "module_id": "P4", "brand_id": brand, "application_id": appID}
	archiveTestRequest(t, one, "POST", "/service-task-intents", serviceBearer, raw(intent), nil, 200)
	mgRequest(t, one, "PUT", "/service-task-bindings/"+scope.TaskID, "user", "", map[string]any{"module_id": "P4", "brand_id": brand, "application_id": appID}, 200)
	cred := archiveTestRequest(t, one, "POST", "/service-credentials", serviceBearer, raw(scope), nil, 200)["access_token"].(string)
	op := policy.prefix + textHash("synthetic-first")
	archive := "/service-file-uploads/" + op
	body := bytes.Repeat([]byte("s"), privatePartLimit)
	sum := textHash(string(body))
	hdr := map[string]string{"Content-Disposition": "attachment; filename=" + name, "Content-Type": "application/octet-stream", "X-File-Size": strconv.Itoa(len(body)), "X-File-SHA256": sum, "X-File-Role": "evidence"}
	archiveTestRequest(t, two, "GET", archive, cred, nil, nil, 404)
	first := archiveTestRequest(t, one, "PUT", archive, cred, bytes.NewReader(body), hdr, 201)
	id := first["file_id"].(string)
	if first["file_role"] != "evidence" {
		t.Fatal(first["file_role"])
	}
	// Model expiry after outer authentication but before idempotent publication.
	// Keep every other authorization check active.
	dead := aDeadEvidenceAccessForTest(one, scope)
	expiringInput := serviceArchiveInput{Scope: scope, Role: "evidence", Filename: nextName, Size: int64(len(body)), SHA256: sum}
	expiringOperation := policy.prefix + textHash("expired-evidence")
	expiringRequest := httptest.NewRequest("PUT", "/", bytes.NewReader(body))
	expiringResponse := httptest.NewRecorder()
	one.putPrivatePart(expiringResponse, expiringRequest, dead, expiringOperation, expiringInput, policy)
	if expiringResponse.Code != 401 {
		t.Fatalf("expired commit: %d", expiringResponse.Code)
	}
	archiveTestRequest(t, two, "GET", "/service-file-uploads/"+expiringOperation, cred, nil, nil, 404)
	if archiveTestRequest(t, two, "PUT", archive, cred, bytes.NewReader(body), hdr, 200)["file_id"] != id || archiveTestRequest(t, two, "GET", archive, cred, nil, nil, 200)["file_id"] != id {
		t.Fatal("part replay changed file")
	}
	hdr["X-File-Role"] = "result"
	archiveTestRequest(t, one, "PUT", archive, cred, bytes.NewReader(body), hdr, 422)
	hdr["X-File-Role"] = "evidence"
	hdr["X-File-Size"] = strconv.Itoa(len(body) + 1)
	archiveTestRequest(t, one, "PUT", archive, cred, bytes.NewReader(append(bytes.Clone(body), 1)), hdr, 413)
	serviceRead := 404
	if policy.app == ritualsPDFParts.app {
		serviceRead = 403
	}
	archiveTestRequest(t, two, "GET", archive+"/content", cred, nil, nil, serviceRead)
	get := func(a *App, path, actor, operation string, code int) *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodGet, "/api/core/v1"+path, nil)
		r.Header.Set("X-Synthetic-Identity", actor)
		r.Header.Set(policy.operationHeader, operation)
		out := httptest.NewRecorder()
		a.ServeHTTP(out, r)
		if out.Code != code {
			t.Fatalf("read %s: %d wanted %d", path, out.Code, code)
		}
		return out
	}
	path := route + scope.TaskID + "/" + id + "/content?brand_id=" + brand
	get(two, path, "", op, 401)
	get(two, path, "admin", op, 404)
	get(two, path, "user", policy.prefix+textHash("wrong"), 404)
	get(two, strings.Replace(path, scope.TaskID, "task-other", 1), "user", op, 404)
	get(two, strings.Replace(path, brand, "another-brand", 1), "user", op, 404)
	get(two, "/files/"+id+"/content?brand_id="+brand, "admin", op, 404)
	get(two, "/files/"+id+"/metadata?brand_id="+brand, "admin", op, 404)
	listed := archiveTestRequest(t, two, "GET", work+"?employee_id=user", workspaceBearer, nil, nil, 200)
	listBytes, _ := json.Marshal(listed)
	if bytes.Contains(listBytes, []byte(op)) || bytes.Count(listBytes, []byte(scope.TaskID)) != 1 {
		t.Fatal("private part escaped into task listing")
	}
	view := mgWrite(t, seed, "POST", "/employees/user/grants", map[string]any{"brand_id": brand, "module_id": "P4", "application_id": appID, "actions": []string{"view", "file.upload"}, "expected_revision": 2, "reason": "fixture"}, 201)
	revoke := func(grant map[string]any) {
		mgWrite(t, seed, "POST", "/employees/user/grants/"+grant["grant_id"].(string)+"/revoke", map[string]any{"brand_id": brand, "expected_revision": 1, "reason": "fixture"}, 200)
	}
	cookie := newID()
	if err := seed.DB.Create(&LoginSession{SessionHash: textHash(cookie), EmployeeID: "user", Active: true, ExpiresAt: now().Add(5 * time.Minute), TokenRef: "session-" + newID()}).Error; err != nil {
		t.Fatal(err)
	}
	endpoint := open()
	endpoint.Identity = &SessionIdentity{}
	probe := "BAPE_EVIDENCE_PROBE_"
	if policy.app == ritualsPDFParts.app {
		probe = "RITUALS_PDF_PROBE_"
	}
	if script := os.Getenv(probe + "SCRIPT"); script != "" {
		httpServer := httptest.NewServer(endpoint)
		defer httpServer.Close()
		cmd := exec.Command(os.Getenv(probe+"PYTHON"), script, httpServer.URL+"/api/core/v1", brand, appID, scope.TaskID)
		cmd.Env = append(os.Environ(), "SYNTHETIC_ARCHIVE_BEARER="+cred, "SYNTHETIC_EMPLOYEE_COOKIE="+sessionCookie+"="+cookie)
		if policy.app == ritualsPDFParts.app {
			cmd.Env = append(cmd.Env, "SYNTHETIC_WORKLOAD_BEARER="+serviceBearer, "SYNTHETIC_WORKSPACE_BEARER="+workspaceBearer)
		}
		if result, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("synthetic Functions test: %v %s", err, result)
		} else {
			t.Log(string(result))
		}
	}
	revoke(initial)
	archiveTestRequest(t, two, "GET", archive, cred, nil, nil, 403)
	hdr["X-File-Size"] = strconv.Itoa(len(body))
	archiveTestRequest(t, two, "PUT", archive, cred, bytes.NewReader(body), hdr, 403)
	out := get(open(), path, "user", op, 200)
	if !bytes.Equal(out.Body.Bytes(), body) || out.Header().Get("Content-Length") != strconv.Itoa(len(body)) || out.Header().Get("X-File-SHA256") != sum || out.Header().Get("Content-Type") != "application/octet-stream" {
		t.Fatal("part bytes or headers changed after restart")
	}
	request := httptest.NewRequest("GET", "/api/core/v1"+path, nil)
	request.AddCookie(&http.Cookie{Name: sessionCookie, Value: cookie})
	request.Header.Set(policy.operationHeader, op)
	response := httptest.NewRecorder()
	endpoint.ServeHTTP(response, request)
	if response.Code != 200 || !bytes.Equal(response.Body.Bytes(), body) {
		t.Fatalf("employee session: %d", response.Code)
	}
	revoke(view)
	get(two, path, "user", op, 403)
	var count int64
	if err := seed.DB.Model(&FileRecord{}).Where("id = ?", id).Count(&count).Error; err != nil || count != 0 {
		t.Fatal("registered as generic file")
	}
}

func aDeadEvidenceAccessForTest(app *App, scope SharedTaskScope) serviceArchiveAccess {
	return serviceArchiveAccess{scope: scope, principal: Principal{Kind: "service", Subject: app.Config.SharedWorkload.ServiceID, EmployeeID: "user"},
		receiptScope: serviceArchiveScope, expiresAt: now().Unix() - 1, authorize: func(*gorm.DB) error { return nil }}
}
