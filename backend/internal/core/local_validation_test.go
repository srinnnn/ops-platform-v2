package core

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"mime/multipart"
	"net"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

// These fixtures exercise the real net/http TCP boundary on loopback only.
// They do not start the production CLI or supply production identity adapters.
type localValidationHTTP struct {
	t      *testing.T
	base   string
	client *http.Client
}

func localValidationServer(t *testing.T, app *App) *localValidationHTTP {
	t.Helper()
	server := httptest.NewServer(app)
	address, ok := server.Listener.Addr().(*net.TCPAddr)
	if !ok || !address.IP.IsLoopback() {
		server.Close()
		t.Fatal("synthetic validation listener must be loopback")
	}
	transport := &http.Transport{
		Proxy:                 nil,
		DialContext:           (&net.Dialer{Timeout: 3 * time.Second}).DialContext,
		ResponseHeaderTimeout: 5 * time.Second,
	}
	client := &http.Client{
		Transport:     transport,
		Timeout:       10 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	t.Cleanup(func() { transport.CloseIdleConnections(); server.Close() })
	t.Log("transport=TCP_LOOPBACK; identity=SYNTHETIC; persistence=ISOLATED_SQLITE; external_integrations=NOT_TESTED")
	return &localValidationHTTP{t: t, base: server.URL, client: client}
}

func (h *localValidationHTTP) raw(method, path, actor, key, contentType string, body io.Reader, expected int) []byte {
	h.t.Helper()
	request, err := http.NewRequest(method, h.base+path, body)
	if err != nil {
		h.t.Fatal(err)
	}
	if actor != "" {
		request.Header.Set("X-Synthetic-Identity", actor)
	}
	if key != "" {
		request.Header.Set("Idempotency-Key", key)
	}
	if contentType != "" {
		request.Header.Set("Content-Type", contentType)
	}
	response, err := h.client.Do(request)
	if err != nil {
		h.t.Fatal(err)
	}
	defer response.Body.Close()
	data, err := io.ReadAll(io.LimitReader(response.Body, 1<<20))
	if err != nil {
		h.t.Fatal(err)
	}
	if response.StatusCode != expected {
		h.t.Fatalf("TCP %s %s status=%d expected=%d body=%s", method, path, response.StatusCode, expected, data)
	}
	if response.Header.Get("Cache-Control") != "no-store" || response.Header.Get("X-Request-ID") == "" {
		h.t.Fatal("Core response boundary headers missing")
	}
	return data
}

func (h *localValidationHTTP) json(method, path, actor, key string, body any, expected int) map[string]any {
	h.t.Helper()
	var reader io.Reader
	if body != nil {
		encoded, err := json.Marshal(body)
		if err != nil {
			h.t.Fatal(err)
		}
		reader = bytes.NewReader(encoded)
	}
	data := h.raw(method, path, actor, key, "application/json", reader, expected)
	var out map[string]any
	if err := json.Unmarshal(data, &out); err != nil {
		h.t.Fatal(err)
	}
	return out
}

func TestLocalLoopbackHealthIdentityAndBrandScope(t *testing.T) {
	a := testApp(t)
	bid := mgSeed(t, a) // Controlled fixture setup, not network acceptance evidence.
	h := localValidationServer(t, a)
	if h.json("GET", "/health/live", "", "", nil, 200)["service"] != "ops-core" {
		t.Fatal("wrong service")
	}
	h.json("GET", "/health/ready", "", "", nil, 200)
	h.json("GET", "/api/core/v1/me", "", "", nil, 401)
	if h.json("GET", "/api/core/v1/me", "user", "", nil, 200)["employee_id"] != "user" {
		t.Fatal("wrong synthetic employee")
	}
	h.json("GET", "/api/core/v1/me/permissions?brand_id=foreign", "user", "", nil, 404)
	visible := h.json("GET", "/api/core/v1/brands", "user", "", nil, 200)
	items := visible["items"].([]any)
	if len(items) != 1 || items[0].(map[string]any)["brand_id"] != bid {
		t.Fatal("brand scope was not preserved over TCP")
	}
}

func TestLocalLoopbackFileHashDownloadAndRevocation(t *testing.T) {
	a, bid := fileTestApp(t)
	h := localValidationServer(t, a)
	permission := h.json("POST", "/api/core/v1/employees/user/grants", "admin", newID(), map[string]any{
		"starts_at": syntheticGrantStart(), "brand_id": bid, "module_id": "P1", "application_id": "daily", "role_id": nil,
		"actions": []string{"file.download", "file.metadata.read"}, "expires_at": nil, "expected_revision": 1, "reason": "synthetic download",
	}, 201)
	if permission["grant_id"] == nil {
		t.Fatal("missing permission")
	}
	content := []byte("synthetic evidence: 中文\n")
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	for key, value := range map[string]string{"brand_id": bid, "module_id": "P1", "application_id": "daily"} {
		if err := writer.WriteField(key, value); err != nil {
			t.Fatal(err)
		}
	}
	part, err := writer.CreateFormFile("file", "evidence.txt")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = part.Write(content); err != nil {
		t.Fatal(err)
	}
	if err = writer.Close(); err != nil {
		t.Fatal(err)
	}
	raw := h.raw("POST", "/api/core/v1/files", "admin", newID(), writer.FormDataContentType(), &body, 201)
	var uploaded map[string]any
	if err = json.Unmarshal(raw, &uploaded); err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(content)
	if uploaded["sha256"] != hex.EncodeToString(sum[:]) || uploaded["storage_key"] != nil {
		t.Fatal("file hash or public metadata invalid")
	}
	fid := uploaded["file_id"].(string)
	h.json("GET", "/api/core/v1/files/"+fid+"/metadata?brand_id=foreign", "user", "", nil, 404)
	access := h.json("POST", "/api/core/v1/files/"+fid+"/access-authorizations", "user", newID(), map[string]any{
		"brand_id": bid, "operation": "DOWNLOAD", "reason": "synthetic readback",
	}, 201)
	path := "/api/core/v1/files/" + fid + "/content?brand_id=" + bid + "&authorization_id=" + access["authorization_id"].(string)
	if !bytes.Equal(h.raw("GET", path, "user", "", "", nil, 200), content) {
		t.Fatal("download differed from uploaded evidence")
	}
	h.json("GET", path, "admin", "", nil, 403)
	h.json("PUT", "/api/core/v1/employees/user/brands/"+bid+"/modules/P1", "admin", newID(), map[string]any{
		"active": false, "expected_revision": 1, "expected_brand_epoch": 1, "reason": "synthetic withdrawal",
	}, 200)
	h.json("GET", path, "user", "", nil, 403)
}

func TestLocalLoopbackWarehouseBatchDedupAndUnknownReadback(t *testing.T) {
	a, bid, adapter := warehouseSeed(t) // Synthetic adapter/data only, no company warehouse.
	h := localValidationServer(t, a)
	body := warehouseBody(adapter, bid)
	// This route authenticates explicitly in writeWarehouse so ACCEPTED can
	// commit before the external adapter call. It must still reject both cases.
	h.json("POST", "/api/core/v1/warehouse/write-requests", "", "anonymous", body, 401)
	h.json("POST", "/api/core/v1/warehouse/write-requests", "user", "unauthorized", body, 403)
	if len(adapter.writes) != 0 {
		t.Fatal("denied network request reached the synthetic write boundary")
	}
	one := h.json("POST", "/api/core/v1/warehouse/write-requests", "admin", "first", body, 202)
	two := h.json("POST", "/api/core/v1/warehouse/write-requests", "admin", "different-key", body, 202)
	if one["operation_id"] != two["operation_id"] || one["state"] != "COMMITTED" {
		t.Fatal("network replay did not preserve original operation")
	}
	query := h.json("POST", "/api/core/v1/warehouse/queries", "admin", "", warehouseQueryBody(bid), 200)
	rows := query["rows"].([]any)
	if len(rows) != 2 || rows[0].(map[string]any)["amount"] != "12.30" || rows[1].(map[string]any)["amount"] != nil {
		t.Fatal("decimal/null or batch dedup changed")
	}
	// A second synthetic batch injects unknown response after adapter commit.
	adapter.TimeoutAfterCommit = true
	sha := adapter.RegisterData("data2", bid, "daily", "task2", []map[string]any{{"brand": bid, "amount": "0.10"}})
	second := map[string]any{"brand_id": bid, "module_id": "P1", "application_id": "daily", "dataset_id": "daily", "schema_version": "1",
		"batch_id": "batch2", "task_id": "task2", "validated_data_ref": "data2", "sha256": sha}
	unknownResult := h.json("POST", "/api/core/v1/warehouse/write-requests", "admin", "unknown", second, 202)
	if unknownResult["state"] != "UNKNOWN" {
		t.Fatal("synthetic timeout was promoted to success")
	}
	replay := h.json("POST", "/api/core/v1/warehouse/write-requests", "admin", "unknown-other-key", second, 202)
	if replay["operation_id"] != unknownResult["operation_id"] || replay["state"] != "UNKNOWN" {
		t.Fatal("UNKNOWN replay created a new write")
	}
	status := h.json("GET", "/api/core/v1/warehouse/write-requests/"+unknownResult["operation_id"].(string)+"?brand_id="+bid, "admin", "", nil, 200)
	if status["state"] != "COMMITTED" {
		t.Fatal("original-operation readback did not reconcile")
	}
	adapter.mu.Lock()
	writes := len(adapter.writes)
	adapter.mu.Unlock()
	if writes != 2 {
		t.Fatal("synthetic external write duplicated")
	}
}

func TestLocalLoopbackAutomationLeaseFenceAndAccountIsolation(t *testing.T) {
	a, bid := armSeed(t)
	h := localValidationServer(t, a)
	ready := func() string {
		registered := h.json("POST", "/api/core/v1/automation/resources", "service", "", map[string]any{
			"enrollment_approval_ref": "approval", "resource_kind": "SERVER_WORKER", "runtime_version": "1.0.0",
			"capabilities": []string{"report"}, "idempotency_key": newID(),
		}, 201)
		rid := registered["resource_id"].(string)
		a.Identity.(*SyntheticIdentity).Principals[rid] = Principal{Subject: rid, Kind: "resource", ResourceID: rid, ResourceGeneration: 1}
		h.json("POST", "/api/core/v1/automation/resources/"+rid+"/heartbeats", rid, "", map[string]any{
			"resource_generation": 1, "expected_revision": 1, "event_id": newID(), "runtime_version": "1.0.0", "observed_at": now().Format(time.RFC3339Nano),
		}, 200)
		return rid
	}
	rid1, rid2 := ready(), ready()
	body1 := armBody(bid, "network-first")
	ex1 := h.json("POST", "/api/core/v1/automation/executions", "service", "", body1, 202)
	duplicate := h.json("POST", "/api/core/v1/automation/executions", "service", "", body1, 202)
	if ex1["execution_id"] != duplicate["execution_id"] {
		t.Fatal("execution submit repeated")
	}
	claim1 := h.json("POST", "/api/core/v1/automation/resources/"+rid1+"/claims", rid1, "", map[string]any{
		"resource_generation": 1, "expected_revision": 2, "idempotency_key": "claim-first",
	}, 200)
	assignment := claim1["assignment"].(map[string]any)
	eid := assignment["execution_id"].(string)
	renew := map[string]any{"resource_id": rid1, "resource_generation": 1, "lease_id": assignment["lease_id"],
		"fencing_token": assignment["fencing_token"], "expected_revision": 2, "idempotency_key": "renew"}
	wrongFence := copyMap(renew)
	wrongFence["fencing_token"] = assignment["fencing_token"].(float64) + 1
	h.json("POST", "/api/core/v1/automation/executions/"+eid+"/lease-renewals", rid1, "", wrongFence, 409)
	wrongGeneration := copyMap(renew)
	wrongGeneration["resource_generation"] = 2
	h.json("POST", "/api/core/v1/automation/executions/"+eid+"/lease-renewals", rid1, "", wrongGeneration, 409)
	if h.json("POST", "/api/core/v1/automation/executions/"+eid+"/lease-renewals", rid1, "", renew, 200)["revision"] != float64(3) {
		t.Fatal("valid lease did not renew")
	}
	// Sequential contention on the same synthetic account demonstrates refusal,
	// not real-engine concurrent row-lock behavior.
	h.json("POST", "/api/core/v1/automation/executions", "service", "", armBody(bid, "network-second"), 202)
	blocked := h.json("POST", "/api/core/v1/automation/resources/"+rid2+"/claims", rid2, "", map[string]any{
		"resource_generation": 1, "expected_revision": 2, "idempotency_key": "blocked-account",
	}, 200)
	if blocked["assignment"] != nil {
		t.Fatal("same account assigned to two synthetic resources")
	}
	// Fault injection is confined to isolated SQLite; no real runtime clock/process.
	if err := a.DB.Model(&Execution{}).Where("id = ?", eid).Update("lease_expires_at", now().Add(-time.Second)).Error; err != nil {
		t.Fatal(err)
	}
	h.json("POST", "/api/core/v1/automation/resources/"+rid1+"/claims", rid1, "", map[string]any{
		"resource_generation": 1, "expected_revision": 2, "idempotency_key": "claim-first",
	}, 503)
	var account AccountLock
	var execution Execution
	if err := a.DB.First(&account, "account_ref = ?", "account").Error; err != nil {
		t.Fatal(err)
	}
	if err := a.DB.First(&execution, "id = ?", eid).Error; err != nil {
		t.Fatal(err)
	}
	if account.ExecutionID != eid || execution.State != "OUTCOME_UNKNOWN" {
		t.Fatal("unknown result released account or lost execution fact")
	}
	blocked = h.json("POST", "/api/core/v1/automation/resources/"+rid2+"/claims", rid2, "", map[string]any{
		"resource_generation": 1, "expected_revision": 2, "idempotency_key": "still-blocked-account",
	}, 200)
	if blocked["assignment"] != nil {
		t.Fatal("UNKNOWN lease allowed second execution")
	}
}
