package core

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"gorm.io/gorm"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestReviewPilotTaskIntentBindingAndRevocation(t *testing.T) {
	for _, appID := range []string{"p4-biore-review", "p4-anf-hco-review", "p4-bape-price-verification"} {
		t.Run(appID, func(t *testing.T) { checkPilotBinding(t, appID) })
	}
}

func checkPilotBinding(t *testing.T, appID string) {
	t.Helper()
	seed := testApp(t)
	brand := mgSeed(t, seed)
	mgWrite(t, seed, "POST", "/applications", map[string]any{"application_id": appID, "module_id": "P4", "name": "fixture", "actions": []string{"file.upload", "file.download", "execute"}}, 201)
	mgWrite(t, seed, "PUT", "/brands/"+brand+"/applications/"+appID, map[string]any{"module_id": "P4", "enabled": true, "expected_revision": 0, "reason": "fixture"}, 200)
	mgWrite(t, seed, "PUT", "/employees/user/brands/"+brand+"/modules/P4", map[string]any{"active": true, "expected_revision": 0, "expected_brand_epoch": 1, "reason": "fixture"}, 200)
	mgWrite(t, seed, "POST", "/employees/user/grants", map[string]any{"brand_id": brand, "module_id": "P4", "application_id": appID, "actions": []string{"file.upload", "file.download", "execute"}, "expected_revision": 1, "role_id": nil, "expires_at": nil, "reason": "fixture"}, 201)
	cfg := seed.Config
	cfg.EnableLocal = false
	cfg.SharedNASRoot = t.TempDir()
	cfg.SharedWorkload = &SharedWorkloadConfig{ServiceID: "ops-business-shared-sit", SigningKeyRef: "sign-ref", VerifierRef: "verify-ref"}
	if additionalReviewApplication(appID) {
		cfg.SharedWorkload.ReviewPilots = []ReviewPilotScope{{BrandID: brand, ApplicationID: appID}}
	}

	signing := make([]byte, 32)
	rand.Read(signing)
	raw := make([]byte, 32)
	rand.Read(raw)
	bearer := base64.RawURLEncoding.EncodeToString(raw)
	vault := &MemoryVault{Values: map[string]string{"sign-ref": base64.StdEncoding.EncodeToString(signing), "verify-ref": textHash(bearer)}}
	if _, err := NewApp(cfg, seed.DB, vault, seed.Identity); err == nil {
		t.Fatal("unmigrated binding enabled")
	}
	for range 2 {
		if err := MigrateTaskBindings(seed.DB); err != nil {
			t.Fatal(err)
		}
	}
	if err := Migrate(seed.DB); err != nil {
		t.Fatal(err)
	}
	newApp := func() *App {
		a, err := NewApp(cfg, seed.DB, vault, seed.Identity)
		if err != nil {
			t.Fatal(err)
		}
		return a
	}
	one, two := newApp(), newApp()
	scope := SharedTaskScope{BrandID: brand, ModuleID: "P4", ApplicationID: appID, TaskID: "task-123"}
	bindPath := "/service-task-bindings/" + scope.TaskID
	req := map[string]any{"module_id": "P4", "brand_id": brand, "application_id": appID}
	intent := map[string]any{"employee_id": "user", "task_id": scope.TaskID, "module_id": "P4", "brand_id": brand, "application_id": appID}
	record := func(token string, status int) map[string]any {
		body, _ := json.Marshal(intent)
		return archiveTestRequest(t, one, "POST", "/service-task-intents", token, bytes.NewReader(body), nil, status)
	}
	issue := func(a *App, token string, status int) map[string]any {
		body, _ := json.Marshal(scope)
		return archiveTestRequest(t, a, "POST", "/service-credentials", token, bytes.NewReader(body), nil, status)
	}
	mgRequest(t, one, "PUT", bindPath, "user", "", req, 404)
	record("bad", 401)
	recorded := record(bearer, 200)
	record(bearer, 200)
	intent["employee_id"] = "admin"
	record(bearer, 409)
	issue(one, bearer, 403)
	mgRequest(t, one, "PUT", bindPath, "admin", "", req, 409)
	checkBindingCSRF(t, cfg, seed, vault, bindPath, req)
	bound := mgRequest(t, two, "PUT", bindPath, "user", "", req, 200)
	if recorded["binding_id"] != bound["binding_id"] || bound["revision"] != float64(1) {
		t.Fatal("invalid binding")
	}
	first := mgRequest(t, one, "PUT", bindPath, "user", "", req, 200)
	if first["expires_at"] != bound["expires_at"] || first["revision"] != bound["revision"] {
		t.Fatal("replay changed binding")
	}
	token := issue(one, bearer, 200)["access_token"].(string)
	decodeClaim := func(token string) sharedCredential {
		p := bytes.Split([]byte(token), []byte("."))
		b, _ := base64.RawURLEncoding.DecodeString(string(p[0]))
		var claim sharedCredential
		if err := json.Unmarshal(b, &claim); err != nil {
			t.Fatal(err)
		}
		return claim
	}
	checkBoundReviewArchive(t, one, two, scope, token)
	originalContent := "/service-file-uploads/" + scope.TaskID + "-original/content"
	contentReq := httptest.NewRequest("GET", "/api/core/v1"+originalContent, nil)
	contentReq.Header.Set("Authorization", "Bearer "+token)
	contentResp := httptest.NewRecorder()
	two.ServeHTTP(contentResp, contentReq)
	if contentResp.Code != 200 || contentResp.Body.String() != "fixture-input" {
		t.Fatalf("bound task could not read its original before dispatch: %d %s", contentResp.Code, contentResp.Body)
	}
	claim := decodeClaim(token)
	if err := two.authorizeSharedTask(seed.DB, claim); err != nil {
		t.Fatal(err)
	}
	if err := seed.DB.Model(&serviceTaskBinding{}).Where("id = ?", bound["binding_id"]).Update("expires_at", now().Add(-time.Minute)).Error; err != nil {
		t.Fatal(err)
	}
	archiveTestRequest(t, two, "GET", originalContent, token, nil, nil, 403)
	issue(two, bearer, 403)
	renewed := mgRequest(t, one, "PUT", bindPath, "user", "", req, 200)
	if renewed["revision"] != float64(2) || two.authorizeSharedTask(seed.DB, claim) == nil {
		t.Fatal("expired binding not versioned")
	}
	claim = decodeClaim(issue(two, bearer, 200)["access_token"].(string))
	// A new verifier cannot consume a claim minted against the old workload version.
	rotated := make([]byte, 32)
	if _, err := rand.Read(rotated); err != nil {
		t.Fatal(err)
	}
	rotatedBearer := base64.RawURLEncoding.EncodeToString(rotated)
	vault.Values["verify-ref"] = textHash(rotatedBearer)
	changed := newApp()
	issue(changed, bearer, 401)
	if changed.authorizeSharedTask(seed.DB, claim) == nil {
		t.Fatal("old token survived verifier rotation")
	}
	rotatedTaskToken := issue(changed, rotatedBearer, 200)["access_token"].(string)
	checkReviewRuntime(t, one, two, scope)
	ex := Execution{ID: newID(), SourceApplication: "ops-p4-review", EmployeeID: "admin", BrandID: brand, Envelope: map[string]any{"task_id": scope.TaskID, "application_id": appID}}
	if err := seed.DB.Transaction(func(tx *gorm.DB) error { return one.linkReviewExecution(tx, ex) }); err == nil {
		t.Fatal("mismatched execution accepted")
	}
	var binding serviceTaskBinding
	if err := seed.DB.First(&binding, "id = ?", bound["binding_id"]).Error; err != nil {
		t.Fatal(err)
	}
	ex = Execution{}
	if err := seed.DB.First(&ex, "id = ?", binding.ExecutionID).Error; err != nil {
		t.Fatal(err)
	}
	if err := two.authorizeSharedTask(seed.DB, claim); err != nil {
		t.Fatal(err)
	}
	if err := seed.DB.Model(&ex).Update("employee_id", "admin").Error; err != nil {
		t.Fatal(err)
	}
	if two.authorizeSharedTask(seed.DB, claim) == nil {
		t.Fatal("corrupt execution scope authorized")
	}
	if err := seed.DB.Model(&ex).Update("employee_id", "user").Error; err != nil {
		t.Fatal(err)
	}
	if err := changed.authorizeSharedTask(seed.DB, decodeClaim(rotatedTaskToken)); err != nil {
		t.Fatal(err)
	}
	revoke := "/service-task-bindings/" + bound["binding_id"].(string) + "/revocations"
	mgRequest(t, two, "POST", revoke, "user", "", map[string]any{"expected_revision": 1, "reason": "fixture"}, 409)
	mgRequest(t, two, "POST", revoke, "user", "", map[string]any{"expected_revision": 2, "reason": "fixture"}, 200)
	archiveTestRequest(t, changed, "GET", originalContent, rotatedTaskToken, nil, nil, 403)
	if err := one.authorizeSharedTask(seed.DB, claim); err == nil {
		t.Fatal("revoked token accepted")
	}
	issue(two, bearer, 403)
	mgRequest(t, two, "PUT", bindPath, "user", "", req, 409)
}
func checkReviewRuntime(t *testing.T, one, two *App, scope SharedTaskScope) {
	t.Helper()
	for _, pair := range []struct{ id, owner, brand string }{{"good", "user", scope.BrandID}, {"foreign", "admin", scope.BrandID}, {"wrong-brand", "user", "other"}, {"old-heartbeat", "user", scope.BrandID}} {
		at := now()
		if pair.id == "old-heartbeat" {
			at = at.Add(-24 * time.Hour)
		}
		row := Resource{ID: pair.id, OwnerSubject: "fixture", EmployeeID: pair.owner, Kind: "EMPLOYEE_AGENT", Generation: 1, RuntimeVersion: "1.0.0", Capabilities: []string{"review", reviewCapability(pair.brand, scope.ApplicationID)}, State: "READY", Revision: 1, LastHeartbeat: &at}
		if err := one.DB.Create(&row).Error; err != nil {
			t.Fatal(err)
		}
		one.Identity.(*SyntheticIdentity).Principals[pair.id] = Principal{Kind: "resource", Subject: pair.id, ResourceID: pair.id, ResourceGeneration: 1}
	}
	lookup := "/automation/my-review-resources?brand_id=" + scope.BrandID + "&application_id=" + scope.ApplicationID
	list := mgRequest(t, one, "GET", lookup, "user", "", nil, 200)["resources"].([]any)
	if len(list) != 1 || list[0].(map[string]any)["resource_id"] != "good" {
		t.Fatal("wrong resources", list)
	}
	req := armBody(scope.BrandID, scope.TaskID)
	for k, v := range map[string]any{"source_application": "ops-p4-review", "task_type": "review", "application_id": scope.ApplicationID, "task_id": scope.TaskID, "payload_ref": scope.TaskID, "execution_target": "EMPLOYEE_AGENT", "required_runtime_capabilities": []string{"review"}, "required_agent_version": "1.0.0"} {
		req[k] = v
	}
	delete(req, "required_worker_version")
	dispatch := "/automation/my-review-executions"
	mgRequest(t, one, "POST", dispatch, "admin", "", req, 403)
	receipt := mgRequest(t, one, "POST", dispatch, "user", "", req, 202)
	readback := dispatch + "/" + scope.TaskID + "?brand_id=" + scope.BrandID + "&application_id=" + scope.ApplicationID
	if mgRequest(t, two, "GET", readback, "user", "", nil, 200)["execution_id"] != receipt["execution_id"] {
		t.Fatal("receipt mismatch")
	}
	if mgRequest(t, two, "POST", dispatch, "user", "", req, 202)["execution_id"] != receipt["execution_id"] {
		t.Fatal("duplicate execution")
	}
	// An older generic task belonging to this employee must remain in its
	// own queue even when a dedicated resource advertises "review".
	generic := Execution{ID: newID(), SourceApplication: "ops-p4-review", EmployeeID: "user", BrandID: scope.BrandID, Kind: "EMPLOYEE_AGENT", State: "QUEUED", CreatedAt: now().Add(-time.Hour), ExpiresAt: now().Add(time.Hour), Envelope: map[string]any{"application_id": "other", "required_agent_version": "1.0.0", "required_runtime_capabilities": []string{"review"}}}
	if err := one.DB.Create(&generic).Error; err != nil {
		t.Fatal(err)
	}
	claimBody := map[string]any{"resource_generation": 1, "expected_revision": 1, "idempotency_key": "claim"}
	wrong := mgRequest(t, one, "POST", "/automation/resources/wrong-brand/claims", "wrong-brand", "", claimBody, 200)
	if wrong["assignment"] != nil {
		t.Fatal("wrong brand received task")
	}
	assigned := mgRequest(t, two, "POST", "/automation/resources/good/claims", "good", "", claimBody, 200)["assignment"].(map[string]any)
	check := "/automation/executions/" + receipt["execution_id"].(string) + "/lease-checks"
	in := map[string]any{"task_id": scope.TaskID, "brand_id": scope.BrandID, "application_id": scope.ApplicationID, "resource_id": "good", "resource_generation": 1, "lease_id": assigned["lease_id"], "fencing_token": assigned["fencing_token"]}
	proof := mgRequest(t, one, "POST", check, "good", "", in, 200)
	if proof["employee_id"] != "user" || proof["execution_revision"] != float64(2) {
		t.Fatal("invalid lease proof", proof)
	}
	mgRequest(t, one, "POST", check, "foreign", "", in, 404)
	mgRequest(t, one, "POST", check, "user", "", in, 403)
	wrongInput := copyMap(in)
	wrongInput["task_id"] = "other"
	mgRequest(t, one, "POST", check, "good", "", wrongInput, 403)
	wrongInput = copyMap(in)
	wrongInput["fencing_token"] = 2
	mgRequest(t, one, "POST", check, "good", "", wrongInput, 409)
	if err := one.DB.Model(&Execution{}).Where("id = ?", receipt["execution_id"]).Update("lease_expires_at", now().Add(-time.Minute)).Error; err != nil {
		t.Fatal(err)
	}
	mgRequest(t, one, "POST", check, "good", "", in, 409)
}

func TestBioreHARotation(t *testing.T) {
	for _, legacy := range []bool{false, true} {
		base, c, v := haFixture(t)
		preset := &SharedWorkloadConfig{ServiceID: "ops-business-shared-sit", SigningKeyRef: "shared"}
		v.Values["shared"] = base64.StdEncoding.EncodeToString([]byte(strings.Repeat("K", 32)))
		if legacy {
			c.SharedWorkload = preset
		}
		if err := InitializeHAContract(c, base.DB, v); err != nil {
			t.Fatal(err)
		}
		old := haNode(t, base, c, v)
		c.SharedWorkload = &SharedWorkloadConfig{ServiceID: preset.ServiceID, SigningKeyRef: preset.SigningKeyRef, VerifierRef: "verify"}
		v.Values["verify"] = textHash("test-verifier-A")
		if err := RenewHAContract(c, base.DB, v); err == nil {
			t.Fatal("renew accepted missing migration")
		}
		if err := MigrateTaskBindings(base.DB); err != nil {
			t.Fatal(err)
		}
		if err := RenewHAContract(c, base.DB, v); err != nil {
			t.Fatal(err)
		}
		if err := old.haCheck(context.Background()); err == nil {
			t.Fatal("unenrolled replica served")
		}
		current := haNode(t, base, c, v)
		v.Values["verify"] = textHash("test-verifier-B")
		if _, err := NewApp(c, base.DB, v, base.Identity); err == nil {
			t.Fatal("unapproved verifier enabled")
		}
		if err := RenewHAContract(c, base.DB, v); err != nil {
			t.Fatal(err)
		}
		if current.haCheck(context.Background()) == nil {
			t.Fatal("old verifier replica served")
		}
		haNode(t, base, c, v)
	}
}
func checkBindingCSRF(t *testing.T, c Config, base *App, v SecretStore, path string, body any) {
	t.Helper()
	c.PublicOrigin = "https://portal.example.test"
	a, err := NewApp(c, base.DB, v, &SessionIdentity{})
	if err != nil {
		t.Fatal(err)
	}
	session, csrf := newID(), newID()
	if err := a.DB.Create(&LoginSession{SessionHash: textHash(session), CSRFHash: textHash(csrf), EmployeeID: "user", Active: true, ExpiresAt: now().Add(time.Hour)}).Error; err != nil {
		t.Fatal(err)
	}
	for _, valid := range []bool{false, true} {
		r := httptest.NewRequest("PUT", "/api/core/v1"+path, bytes.NewReader(mustJSON(body)))
		r.AddCookie(&http.Cookie{Name: sessionCookie, Value: session})
		r.AddCookie(&http.Cookie{Name: csrfCookie, Value: csrf})
		r.Header.Set("Origin", c.PublicOrigin)
		want := 403
		if valid {
			r.Header.Set("X-CSRF-Token", csrf)
			want = 200
		}
		w := httptest.NewRecorder()
		a.ServeHTTP(w, r)
		if w.Code != want {
			t.Fatalf("session/CSRF status %d, want %d", w.Code, want)
		}
	}
}
func checkBoundReviewArchive(t *testing.T, one, two *App, scope SharedTaskScope, token string) {
	t.Helper()
	ids := map[string]bool{}
	for _, f := range []struct{ role, data string }{{"original", "fixture-input"}, {"result", "fixture-output"}} {
		op := "/service-file-uploads/" + scope.TaskID + "-" + f.role
		headers := map[string]string{"Content-Type": "application/octet-stream", "Content-Disposition": "attachment; filename=fixture.bin", "X-File-Role": f.role, "X-File-SHA256": textHash(f.data), "X-File-Size": strconv.Itoa(len(f.data))}
		saved := archiveTestRequest(t, one, "PUT", op, token, strings.NewReader(f.data), headers, 201)
		fid := saved["file_id"].(string)
		if ids[fid] || fid == "" {
			t.Fatal("file IDs not distinct")
		}
		ids[fid] = true
		seen := archiveTestRequest(t, two, "GET", op, token, nil, nil, 200)
		if seen["file_id"] != fid {
			t.Fatal("receipt not shared")
		}
		grant := mgRequest(t, two, "POST", "/files/"+fid+"/access-authorizations", "user", newID(), map[string]any{"brand_id": scope.BrandID, "operation": "DOWNLOAD", "reason": "fixture"}, 201)
		path := "/api/core/v1/files/" + fid + "/content?brand_id=" + scope.BrandID + "&authorization_id=" + grant["authorization_id"].(string)
		got := fileGet(t, two, path, "user", 200)
		if len(got) != len(f.data) || textHash(string(got)) != textHash(f.data) {
			t.Fatal("employee download content mismatch")
		}
	}
}
func TestBioreTwoReplicaSITProfile(t *testing.T) {
	t.Setenv(beePublicOriginVariable, "https://portal.example.invalid")
	c := syntheticBEERuntimeConfig(t)
	c.HA.Replicas = 2
	c.SharedWorkload = &SharedWorkloadConfig{ServiceID: "ops-business-shared-sit", SigningKeyRef: "shared-test", VerifierRef: "verifier-test"}
	c.SecretProvider.Bindings["shared-test"] = "OPS_CORE_SHARED_TASK_KEY_V1"
	c.SecretProvider.Bindings["verifier-test"] = "OPS_CORE_BUSINESS_WORKLOAD_SECRET_SHA256"
	if _, err := loadBEERuntimeTestConfig(t, c); err != nil {
		t.Fatal(err)
	}
	c.SharedNASRoot = ""
	if _, err := loadBEERuntimeTestConfig(t, c); err == nil {
		t.Fatal("two-replica SIT without shared storage accepted")
	}
}
