package core

import (
	"encoding/json"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"sync"
	"testing"
	"time"
)

type deviceFixture struct {
	app         *App
	login, csrf string
	config      Config
	vault       *MemoryVault
}

func employeeDeviceFixture(t *testing.T, withoutDeviceSchema ...bool) *deviceFixture {
	t.Helper()
	base, c, v := haFixture(t)
	base.DB.Logger = base.DB.Logger.LogMode(logger.Silent)
	if target := os.Getenv("OPS_A24_DEVICE_TEST_DSN"); target != "" {
		u, err := url.Parse(target)
		if err != nil || u.Scheme != "postgres" || u.Hostname() != "127.0.0.1" || u.Path != "/ops_a24_device_test" || u.User == nil {
			t.Fatal("dedicated loopback A24 database required")
		}
		if _, present := u.User.Password(); present {
			t.Fatal("test credentials must not be in DSN")
		}
		admin, err := gorm.Open(postgres.Open(target))
		if err != nil {
			t.Fatal(err)
		}
		name := "ops_core_test_a24_" + newID()
		if err := admin.Exec("CREATE DATABASE " + name).Error; err != nil {
			t.Fatal(err)
		}
		u.Path = "/" + name
		c.DatabaseDriver = "postgres"
		c.DatabaseDSN = u.String()
		c.EnableLocal = false
		db, err := gorm.Open(postgres.Open(c.DatabaseDSN))
		if err != nil {
			t.Fatal(err)
		}
		db.Logger = db.Logger.LogMode(logger.Silent)
		t.Cleanup(func() {
			pool, _ := db.DB()
			_ = pool.Close()
			if err := admin.Exec("DROP DATABASE " + name).Error; err != nil {
				t.Error("owned fixture cleanup failed", err)
			}
			ap, _ := admin.DB()
			_ = ap.Close()
		})
		if err := Migrate(db); err != nil {
			t.Fatal(err)
		}
		if err := db.Create(&[]Employee{{ID: "admin", Status: "ACTIVE", Superadmin: true, Revision: 1}, {ID: "user", Status: "ACTIVE", Revision: 1}}).Error; err != nil {
			t.Fatal(err)
		}
		base.DB = db
		fingerprint, err := DatabaseFingerprint(c)
		if err != nil {
			t.Fatal(err)
		}
		c.HA.ExpectedDatabaseFingerprint = fingerprint
	}

	c.PublicOrigin = employeeDeviceOrigin
	c.EmployeeDeviceBindings = len(withoutDeviceSchema) == 0 || !withoutDeviceSchema[0]
	c.OperationReceipts = true
	c.HA.DeploymentEnvironment = "sit"
	c.HA.Replicas = 1
	if c.EmployeeDeviceBindings {
		if err := MigrateEmployeeDeviceBindings(base.DB); err != nil {
			t.Fatal(err)
		}
	}
	if err := base.DB.Create(&IdentityMapping{ID: newID(), EmployeeID: "user", SubjectKey: textHash("synthetic-device-user"), Revision: 1}).Error; err != nil {
		t.Fatal(err)
	}
	if err := InitializeHAContract(c, base.DB, v); err != nil {
		t.Fatal(err)
	}
	a, err := NewApp(c, base.DB, v, nil)
	if err != nil {
		t.Fatal(err)
	}
	f := &deviceFixture{app: a, login: portableTestProof(t), csrf: portableTestProof(t), config: c, vault: v}
	if err := a.DB.Create(&LoginSession{SessionHash: textHash(f.login), EmployeeID: "user", CSRFHash: textHash(f.csrf), Active: true, ExpiresAt: now().Add(time.Hour).UTC().Truncate(time.Microsecond)}).Error; err != nil {
		t.Fatal(err)
	}
	return f
}

func (f *deviceFixture) send(t *testing.T, method, path string, body any, cookie bool, bearer, operation, key string) *httptest.ResponseRecorder {
	t.Helper()
	request := httptest.NewRequest(method, path, strings.NewReader(string(mustJSON(body))))
	request.Header.Set("Content-Type", "application/json")
	if cookie {
		request.AddCookie(&http.Cookie{Name: sessionCookie, Value: f.login})
		request.AddCookie(&http.Cookie{Name: csrfCookie, Value: f.csrf})
		request.Header.Set("X-CSRF-Token", f.csrf)
		request.Header.Set("Origin", employeeDeviceOrigin)
	}
	if bearer != "" {
		request.Header.Set("Authorization", "Bearer "+bearer)
	}
	if operation != "" {
		request.Header.Set("Operation-Id", operation)
	}
	if key != "" {
		request.Header.Set("Idempotency-Key", key)
	}
	response := httptest.NewRecorder()
	f.app.ServeHTTP(response, request)
	return response
}

func deviceResponse(t *testing.T, response *httptest.ResponseRecorder, status int) map[string]any {
	t.Helper()
	requireReceiptHTTP(t, response, status, "")
	var result map[string]any
	if err := json.Unmarshal(response.Body.Bytes(), &result); err != nil {
		t.Fatal(err)
	}
	return result
}

func (f *deviceFixture) approve(t *testing.T, proof string) map[string]any {
	t.Helper()
	r := f.send(t, "POST", "/api/core/v1/me/device-bindings/approvals", map[string]any{"code_challenge": reviewProofDigest(proof), "device_name": "合成本机设备"}, true, "", testReceiptID, testReceiptKey)
	return deviceResponse(t, r, 200)
}

func (f *deviceFixture) redeem(t *testing.T, id, proof string) map[string]any {
	t.Helper()
	body := map[string]any{"code_verifier": proof, "runtime_version": "1.0.0"}
	if id != "" {
		body["binding_id"] = id
	}
	return deviceResponse(t, f.send(t, "POST", "/api/core/v1/device-bindings/redeem", body, false, "", "", ""), 200)
}

func TestEmployeeDeviceOrdinaryOwnerReceiptRedeemHeartbeatAndLostResponse(t *testing.T) {
	f := employeeDeviceFixture(t)
	proof := portableTestProof(t)
	approval := f.approve(t, proof)
	id := approval["binding_id"].(string)
	if approval["employee_id"] != "user" {
		t.Fatal("owner was not the current ordinary employee")
	}
	for _, field := range []string{"code_challenge", "code_verifier", "device_bearer", "credential_hash", "login_hash"} {
		if _, exists := approval[field]; exists {
			t.Fatal("approval exposed credential material", field)
		}
	}
	deviceResponse(t, f.send(t, "GET", "/api/core/v1/me/device-bindings/"+id, nil, true, "", "", ""), 200)
	first := f.redeem(t, "", proof)
	second := f.redeem(t, id, proof)
	if digest(first) != digest(second) {
		t.Fatal("response-loss recovery changed identity")
	}
	if first["employee_id"] != "user" || first["origin"] != employeeDeviceOrigin {
		t.Fatal("wrong device owner/origin")
	}
	var count int64
	f.app.DB.Model(&Resource{}).Where("id = ?", first["resource_id"]).Count(&count)
	if count != 1 {
		t.Fatal("duplicate resource")
	}
	var row employeeDeviceBinding
	f.app.DB.Take(&row, "id = ?", id)
	if row.CredentialHash == nil || *row.CredentialHash != textHash(first["device_bearer"].(string)) || strings.Contains(string(mustJSON(row)), first["device_bearer"].(string)) {
		t.Fatal("credential was not hash-only")
	}
	// Redemption does not invalidate the original immutable approval evidence.
	ack := f.send(t, "PUT", "/api/core/v1/operations/"+testReceiptID+"/acknowledgement", map[string]any{"mode": "OBJECT_VERIFIED"}, true, "", "", "")
	requireReceiptHTTP(t, ack, 200, "ACKNOWLEDGED")
	token := first["device_bearer"].(string)
	rid := first["resource_id"].(string)
	deviceResponse(t, f.send(t, "GET", "/api/core/v1/automation/resources/"+rid, nil, false, token, "", ""), 200)
	body := map[string]any{"resource_generation": 1, "expected_revision": 1, "event_id": newID(), "runtime_version": "1.0.0", "observed_at": now().UTC().Format(time.RFC3339Nano)}
	heartbeat := deviceResponse(t, f.send(t, "POST", "/api/core/v1/automation/resources/"+rid+"/heartbeats", body, false, token, "", ""), 200)
	if heartbeat["state"] != "READY" || heartbeat["revision"] != float64(2) {
		t.Fatal("heartbeat not persisted")
	}
	replay := deviceResponse(t, f.send(t, "POST", "/api/core/v1/automation/resources/"+rid+"/heartbeats", body, false, token, "", ""), 200)
	if digest(replay) != digest(heartbeat) {
		t.Fatal("heartbeat repeated")
	}
	var refreshed Resource
	f.app.DB.Take(&refreshed, "id = ?", rid)
	if refreshed.Revision != 2 || refreshed.LastHeartbeat == nil {
		t.Fatal("invalid stored heartbeat")
	}
	// A timed-out status-only device becomes READY after its next authorized
	// heartbeat; legacy review/runtime identities retain their existing rules.
	if err := f.app.DB.Model(&Resource{}).Where("id = ?", rid).Updates(map[string]any{"state": "OFFLINE", "revision": 3}).Error; err != nil {
		t.Fatal(err)
	}
	body["expected_revision"] = 3
	body["event_id"] = newID()
	reconnected := deviceResponse(t, f.send(t, "POST", "/api/core/v1/automation/resources/"+rid+"/heartbeats", body, false, token, "", ""), 200)
	if reconnected["state"] != "READY" || reconnected["revision"] != float64(4) {
		t.Fatal("device did not reconnect")
	}
	// The already redeemed proof recovers after the approval window, not after login expiry.
	f.app.DB.Model(&row).Update("redeem_by", now().Add(-time.Minute))
	if recovered := f.redeem(t, "", proof); digest(recovered) != digest(first) {
		t.Fatal("late lost-response recovery changed identity")
	}
	var events []AuditEvent
	if err := f.app.DB.Where("action IN ?", []string{"employee-device.approve", "employee-device.redeem"}).Find(&events).Error; err != nil {
		t.Fatal(err)
	}
	if len(events) != 2 || events[0].Action == events[1].Action {
		t.Fatal("heartbeat or redemption recovery changed device event counts", len(events))
	}
	for _, event := range events {
		fields := 2
		if event.Action == "employee-device.redeem" {
			fields++
			if event.Details["runtime_version"] != "1.0.0" {
				t.Fatal("missing binding version")
			}
		}
		if event.ActorID != "user" || event.Category != "MANAGEMENT" || event.Status != "success" ||
			event.Details["binding_id"] != id || event.Details["resource_id"] != rid || len(event.Details) != fields {
			t.Fatal("unexpected device audit scope")
		}
	}
}

func TestEmployeeDeviceApprovalRejectsUnboundInactiveAndForgedOwner(t *testing.T) {
	for _, kind := range []string{"unbound", "inactive", "forged-owner", "foreign-session", "csrf", "device-name"} {
		t.Run(kind, func(t *testing.T) {
			f := employeeDeviceFixture(t)
			body := map[string]any{"code_challenge": reviewProofDigest(portableTestProof(t)), "device_name": "合成设备"}
			status := 403
			switch kind {
			case "unbound":
				f.app.DB.Where("employee_id = ?", "user").Delete(&IdentityMapping{})
			case "inactive":
				f.app.DB.Model(&Employee{}).Where("id = ?", "user").Update("status", "INACTIVE")
				status = 401
			case "forged-owner":
				body["employee_id"] = "admin"
				status = 422
			case "foreign-session":
				f.app.Identity = &SyntheticIdentity{Principals: map[string]Principal{"admin": {Kind: "employee", Subject: "admin", EmployeeID: "admin"}}}
				status = 401
			case "csrf":
				f.csrf = "not-the-session-csrf"
			case "device-name":
				body["device_name"] = "unsafe\nname"
				status = 422
			}
			requireReceiptHTTP(t, f.send(t, "POST", "/api/core/v1/me/device-bindings/approvals", body, true, "", testReceiptID, testReceiptKey), status, "")
			var n int64
			f.app.DB.Model(&employeeDeviceBinding{}).Count(&n)
			if n != 0 {
				t.Fatal("invalid approval wrote binding")
			}
		})
	}
}

func TestEmployeeDevicePKCEAndChallengeUniqueness(t *testing.T) {
	f := employeeDeviceFixture(t)
	proof := portableTestProof(t)
	requireReceiptHTTP(t, f.send(t, "POST", "/api/core/v1/device-bindings/redeem", map[string]any{"code_verifier": proof, "runtime_version": "1.0.0"}, false, "", "", ""), 404, "DEVICE_BINDING_NOT_READY")
	approval := f.approve(t, proof)
	id := approval["binding_id"].(string)
	requireReceiptHTTP(t, f.send(t, "POST", "/api/core/v1/device-bindings/redeem", map[string]any{"binding_id": id, "code_verifier": portableTestProof(t), "runtime_version": "1.0.0"}, false, "", "", ""), 404, "DEVICE_BINDING_NOT_READY")
	requireReceiptHTTP(t, f.send(t, "POST", "/api/core/v1/device-bindings/redeem", map[string]any{"binding_id": id, "code_verifier": proof, "runtime_version": "1.0.0", "employee_id": "admin"}, false, "", "", ""), 422, "")
	var n int64
	f.app.DB.Model(&Resource{}).Count(&n)
	if n != 0 {
		t.Fatal("failed proof created resource")
	}
	// Another bound employee cannot approve the same challenge or read its metadata.
	f.app.DB.Create(&IdentityMapping{ID: newID(), EmployeeID: "admin", SubjectKey: textHash("synthetic-device-admin"), Revision: 1})
	f.app.DB.Model(&LoginSession{}).Where("session_hash = ?", textHash(f.login)).Update("employee_id", "admin")
	requireReceiptHTTP(t, f.send(t, "GET", "/api/core/v1/me/device-bindings/"+id, nil, true, "", "", ""), 404, "")
	requireReceiptHTTP(t, f.send(t, "POST", "/api/core/v1/me/device-bindings/approvals", map[string]any{"code_challenge": reviewProofDigest(proof), "device_name": "另一合成设备"}, true, "", testReceiptID2, testReceiptKey2), 409, "DEVICE_BINDING_CONFLICT")
}

func TestEmployeeDeviceBearerCannotEnterBusinessOrAnotherResource(t *testing.T) {
	f := employeeDeviceFixture(t)
	proof := portableTestProof(t)
	approval := f.approve(t, proof)
	identity := f.redeem(t, approval["binding_id"].(string), proof)
	bearer := identity["device_bearer"].(string)
	rid := identity["resource_id"].(string)
	// Even a browser cookie must not promote an explicit device identity on
	// handlers that do not go through App.Auth.
	requireReceiptHTTP(t, f.send(t, "GET", "/api/core/v1/statistics/task-summary", nil, true, bearer, "", ""), 401, "")
	requireReceiptHTTP(t, f.send(t, "GET", "/api/core/v1/automation/resources/not-own", nil, false, bearer, "", ""), 404, "")
	for _, path := range []string{"/api/core/v1/me", "/api/core/v1/me/device-bindings/" + approval["binding_id"].(string), "/api/core/v1/operations", "/api/core/v1/automation/executions/not-own/lease-renewals", "/api/core/v1/automation/executions/not-own/events", "/api/core/v1/automation/executions/not-own/lease-checks", "/api/core/v1/automation/executions/not-own/closure-evidence", "/api/core/v1/automation/resources/" + rid + "/claims"} {
		method := "POST"
		if path == "/api/core/v1/me" || path == "/api/core/v1/operations" || strings.Contains(path, "/me/device-bindings/") {
			method = "GET"
		}
		r := f.send(t, method, path, map[string]any{}, false, bearer, "", "")
		if r.Code != 401 && !(BasePlatformDelivery() && r.Code == 503) && !(strings.HasSuffix(path, "/lease-checks") && r.Code == 404) {
			t.Fatalf("device entered %s: %d", path, r.Code)
		}
	}
	if BasePlatformDelivery() {
		for _, path := range []string{"/api/core/v1/automation/resources", "/api/core/v1/automation/my-review-session-grants", "/api/core/v1/automation/review-session-grants/redeem"} {
			requireReceiptHTTP(t, f.send(t, "POST", path, map[string]any{}, false, bearer, "", ""), 503, "BUSINESS_FUNCTION_NOT_RELEASED")
		}
	}
}

func TestEmployeeDeviceExpiryLogoutRevocationGenerationAndBindingChecks(t *testing.T) {
	for _, kind := range []string{"login-revoked", "login-expired", "device-expired", "employee-inactive", "unbound", "binding-revoked", "resource-revoked", "generation", "approval-expired"} {
		t.Run(kind, func(t *testing.T) {
			f := employeeDeviceFixture(t)
			proof := portableTestProof(t)
			approval := f.approve(t, proof)
			id := approval["binding_id"].(string)
			if kind == "approval-expired" {
				f.app.DB.Model(&employeeDeviceBinding{}).Where("id = ?", id).Update("redeem_by", now().Add(-time.Second))
				requireReceiptHTTP(t, f.send(t, "POST", "/api/core/v1/device-bindings/redeem", map[string]any{"binding_id": id, "code_verifier": proof, "runtime_version": "1.0.0"}, false, "", "", ""), 410, "")
				return
			}
			identity := f.redeem(t, id, proof)
			rid := identity["resource_id"].(string)
			switch kind {
			case "login-revoked":
				f.app.DB.Model(&LoginSession{}).Where("session_hash = ?", textHash(f.login)).Update("revoked", true)
			case "login-expired":
				f.app.DB.Model(&LoginSession{}).Where("session_hash = ?", textHash(f.login)).Update("expires_at", now().Add(-time.Second))
			case "device-expired":
				f.app.DB.Model(&employeeDeviceBinding{}).Where("id = ?", id).Update("expires_at", now().Add(-time.Second))
			case "employee-inactive":
				f.app.DB.Model(&Employee{}).Where("id = ?", "user").Update("status", "INACTIVE")
			case "unbound":
				f.app.DB.Where("employee_id = ?", "user").Delete(&IdentityMapping{})
			case "binding-revoked":
				f.app.DB.Model(&employeeDeviceBinding{}).Where("id = ?", id).Update("revoked", true)
			case "resource-revoked":
				f.app.DB.Model(&Resource{}).Where("id = ?", rid).Update("state", "REVOKED")
			case "generation":
				f.app.DB.Model(&Resource{}).Where("id = ?", rid).Update("generation", 2)
			}
			r := f.send(t, "GET", "/api/core/v1/automation/resources/"+rid, nil, false, identity["device_bearer"].(string), "", "")
			if r.Code != 401 && r.Code != 403 {
				t.Fatalf("invalid device authenticated: %d %s", r.Code, r.Body.String())
			}
		})
	}
}

func TestEmployeeDeviceMigrationAndFeatureOffCompatibility(t *testing.T) {
	f := employeeDeviceFixture(t)
	proof := portableTestProof(t)
	approval := f.approve(t, proof)
	identity := f.redeem(t, "", proof)
	if err := MigrateEmployeeDeviceBindings(f.app.DB); err != nil {
		t.Fatal(err)
	}
	if err := Migrate(f.app.DB); err != nil {
		t.Fatal("new ledger not recognized", err)
	}
	var before employeeDeviceBinding
	f.app.DB.Take(&before, "id = ?", approval["binding_id"])
	c := f.config
	c.EmployeeDeviceBindings = false
	if err := RenewHAContract(c, f.app.DB, f.vault); err != nil {
		t.Fatal(err)
	}
	compat, err := NewApp(c, f.app.DB, f.vault, nil)
	if err != nil {
		t.Fatal("same new schema feature-off startup", err)
	}
	f.app = compat
	requireReceiptHTTP(t, f.send(t, "GET", "/api/core/v1/me/device-bindings/"+before.ID, nil, true, "", "", ""), 200, "")
	requireReceiptHTTP(t, f.send(t, "GET", "/api/core/v1/automation/resources/"+identity["resource_id"].(string), nil, false, identity["device_bearer"].(string), "", ""), 401, "")
	requireReceiptHTTP(t, f.send(t, "POST", "/api/core/v1/device-bindings/redeem", map[string]any{"code_verifier": proof, "runtime_version": "1.0.0"}, false, "", "", ""), 503, "EMPLOYEE_DEVICE_BINDINGS_NOT_AVAILABLE")
	requireReceiptHTTP(t, f.send(t, "PUT", "/api/core/v1/operations/"+testReceiptID+"/acknowledgement", map[string]any{"mode": "OBJECT_VERIFIED"}, true, "", "", ""), 200, "ACKNOWLEDGED")
	var after employeeDeviceBinding
	f.app.DB.Take(&after, "id = ?", before.ID)
	if digest(before) != digest(after) {
		t.Fatal("feature-off changed history")
	}
	if err := f.app.DB.Migrator().DropIndex(&employeeDeviceBinding{}, "ux_employee_device_challenge"); err != nil {
		t.Fatal(err)
	}
	if err := MigrateEmployeeDeviceBindings(f.app.DB); err == nil {
		t.Fatal("partial schema silently repaired")
	}
}

func TestEmployeeDeviceConcurrentRedemption(t *testing.T) {
	if os.Getenv("OPS_A24_DEVICE_TEST_DSN") == "" {
		t.Skip("dedicated local PostgreSQL not supplied")
	}
	f := employeeDeviceFixture(t)
	proof := portableTestProof(t)
	approval := f.approve(t, proof)
	var group sync.WaitGroup
	responses := make(chan *httptest.ResponseRecorder, 2)
	for range 2 {
		group.Add(1)
		go func() {
			defer group.Done()
			responses <- f.send(t, "POST", "/api/core/v1/device-bindings/redeem", map[string]any{"code_verifier": proof, "runtime_version": "1.0.0"}, false, "", "", "")
		}()
	}
	group.Wait()
	close(responses)
	var first map[string]any
	for response := range responses {
		v := deviceResponse(t, response, 200)
		if first == nil {
			first = v
		} else if digest(first) != digest(v) {
			t.Fatal("concurrent recovery produced different identity")
		}
	}
	var count int64
	f.app.DB.Model(&Resource{}).Where("id = ?", approval["resource_id"]).Count(&count)
	if count != 1 {
		t.Fatal("concurrent duplicate resource", count)
	}
}

func TestEmployeeDeviceConfigAndApprovalReceiptGuards(t *testing.T) {
	f := employeeDeviceFixture(t)
	for _, mutate := range []func(*Config){
		func(c *Config) { c.PublicOrigin = "https://other.invalid" },
		func(c *Config) { c.HA = nil },
		func(c *Config) { c.OperationReceipts = false },
		func(c *Config) { c.Mode = "local" },
	} {
		c := f.config
		mutate(&c)
		if c.Validate() == nil {
			t.Fatal("invalid employee-device configuration accepted")
		}
	}
	proof := portableTestProof(t)
	body := map[string]any{"code_challenge": reviewProofDigest(proof), "device_name": "合成设备"}
	requireReceiptHTTP(t, f.send(t, "POST", "/api/core/v1/me/device-bindings/approvals", body, true, "", "", testReceiptKey), 422, "OPERATION_ID_REQUIRED")
	f.approve(t, proof)
	requireReceiptHTTP(t, f.send(t, "POST", "/api/core/v1/me/device-bindings/approvals", map[string]any{"code_challenge": reviewProofDigest(proof), "device_name": "合成本机设备"}, true, "", testReceiptID, testReceiptKey), 200, "COMMITTED")
	var count int64
	f.app.DB.Model(&employeeDeviceBinding{}).Count(&count)
	if count != 1 {
		t.Fatal("approval receipt replay created another binding")
	}
}

func TestEmployeeDeviceFeatureOffNineteenLedgerAndTwentyLedgerUpgrade(t *testing.T) {
	f := employeeDeviceFixture(t, true)
	for _, migrate := range []func(*gorm.DB) error{MigrateTaskBindings, MigrateTaskWorkspaces, MigrateEmployeeFeedback, MigrateWorkflowTemplates, MigrateTaskNotifications, MigrateTaskNotificationRequests, MigrateExecutionDisplayNames} {
		if err := migrate(f.app.DB); err != nil {
			t.Fatal(err)
		}
	}
	var n int64
	f.app.DB.Model(&SchemaMigration{}).Count(&n)
	if n != 19 || f.app.DB.Migrator().HasTable(&employeeDeviceBinding{}) {
		t.Fatal("not the exact pre-device 19-ledger shape", n)
	}
	unready := f.config
	unready.EmployeeDeviceBindings = true
	if err := RenewHAContract(unready, f.app.DB, f.vault); err == nil || err.Error() != "EMPLOYEE_DEVICE_MIGRATION_REQUIRED" {
		t.Fatal("HA accepted device activation before explicit migration", err)
	}
	requireReceiptHTTP(t, f.send(t, "GET", "/api/core/v1/me/device-bindings/not-created", nil, true, "", "", ""), 404, "RESOURCE_NOT_FOUND")
	if err := MigrateEmployeeDeviceBindings(f.app.DB); err != nil {
		t.Fatal(err)
	}
	f.app.DB.Model(&SchemaMigration{}).Count(&n)
	if n != 20 {
		t.Fatal("not an additive single migration", n)
	}
	c := f.config
	c.EmployeeDeviceBindings = true
	if err := RenewHAContract(c, f.app.DB, f.vault); err != nil {
		t.Fatal(err)
	}
	active, err := NewApp(c, f.app.DB, f.vault, nil)
	if err != nil {
		t.Fatal(err)
	}
	f.app = active
	approval := f.approve(t, portableTestProof(t))
	c.EmployeeDeviceBindings = false
	if err := RenewHAContract(c, f.app.DB, f.vault); err != nil {
		t.Fatal(err)
	}
	compat, err := NewApp(c, f.app.DB, f.vault, nil)
	if err != nil {
		t.Fatal(err)
	}
	f.app = compat
	read := deviceResponse(t, f.send(t, "GET", "/api/core/v1/me/device-bindings/"+approval["binding_id"].(string), nil, true, "", "", ""), 200)
	if digest(read) != digest(approval) {
		t.Fatal("disabled new-schema program changed historical metadata")
	}
	requireReceiptHTTP(t, f.send(t, "PUT", "/api/core/v1/operations/"+testReceiptID+"/acknowledgement", map[string]any{"mode": "OBJECT_VERIFIED"}, true, "", "", ""), 200, "ACKNOWLEDGED")
}
