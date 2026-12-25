package core

import (
	"strings"
	"testing"
	"time"
)

func enrollChrome(t *testing.T, f *deviceFixture, durable bool) (string, string) {
	t.Helper()
	proof := portableTestProof(t)
	approval := map[string]any{"code_challenge": reviewProofDigest(proof), "device_name": "Chrome", "client": "chrome", "expected_employee_id": "user"}
	if durable {
		approval["scheduled_reviews"] = true
	}
	ack := deviceResponse(t, f.send(t, "POST", "/api/core/v1/me/device-bindings/approvals", approval, true, "", testReceiptID, testReceiptKey), 200)
	if ack["client"] != "chrome" || (ack["scheduled_reviews"] == true) != durable {
		t.Fatal("consent mismatch")
	}
	redeem := map[string]any{"code_verifier": proof, "runtime_version": "1.0.0", "scheduled_reviews": true}
	const path = "/api/core/v1/device-bindings/redeem"
	deviceResponse(t, f.send(t, "POST", path, redeem, false, "", "", ""), 401)
	redeem["client"] = "chrome"
	result := deviceResponse(t, f.send(t, "POST", path, redeem, false, "", "", ""), 200)
	retry := deviceResponse(t, f.send(t, "POST", path, redeem, false, "", "", ""), 200)
	if digest(result) != digest(retry) {
		t.Fatal("lost response changed identity")
	}
	return result["device_bearer"].(string), "/api/core/v1/automation/resources/" + result["resource_id"].(string)
}
func TestEmployeeDeviceChromeRenewAndRevoke(t *testing.T) {
	f := employeeDeviceFixture(t)
	f.app.registerReviewSessions()
	refresh, path := enrollChrome(t, f, true)
	items := deviceResponse(t, f.send(t, "GET", "/api/core/v1/me/device-bindings?client=chrome", nil, true, "", "", ""), 200)["items"].([]any)
	if len(items) != 1 || items[0].(map[string]any)["client"] != "chrome" {
		t.Fatal("chrome enrollment not visible")
	}
	deviceResponse(t, f.send(t, "GET", path, nil, false, refresh, "", ""), 401)
	if !strings.HasPrefix(refresh, deviceRefreshPrefix) {
		t.Fatal("expected refresh credential")
	}
	const endpoint = "/api/core/v1/device-bindings/refresh"
	renew := func(want int) map[string]any {
		return deviceResponse(t, f.send(t, "POST", endpoint, map[string]string{"refresh_token": refresh}, false, "", "", ""), want)
	}
	if err := f.app.DB.Where("session_hash = ?", textHash(f.login)).Delete(&LoginSession{}).Error; err != nil {
		t.Fatal(err)
	}
	renewed := renew(200)
	token := renewed["device_bearer"].(string)
	when, err := time.Parse(time.RFC3339, renewed["expires_at"].(string))
	if err != nil || when.After(now().Add(15*time.Minute)) || when.Before(now().Add(14*time.Minute)) {
		t.Fatal("expiry")
	}
	deviceResponse(t, f.send(t, "GET", path, nil, false, token, "", ""), 200)
	deviceResponse(t, f.send(t, "GET", path, nil, false, token+"x", "", ""), 401)
	deviceResponse(t, f.send(t, "POST", endpoint, map[string]string{"refresh_token": token}, false, "", "", ""), 401)
	deviceResponse(t, f.send(t, "POST", path+"/review-starts", map[string]string{"code_challenge": portableTestProof(t)}, false, token, "", ""), 409)
	for _, generation := range []int{2, 1} {
		want := 403
		if generation == 1 {
			want = 200
		}
		deviceResponse(t, f.send(t, "POST", path+"/device-revocation", map[string]int{"resource_generation": generation}, false, token, "", ""), want)
	}
	renew(401)
	const verify = "/api/core/v1/device-bindings/revocation-status"
	if deviceResponse(t, f.send(t, "POST", verify, map[string]string{"registration_token": refresh}, false, "", "", ""), 200)["revoked"] != true {
		t.Fatal("lost revoke not readable")
	}
	deviceResponse(t, f.send(t, "POST", verify, map[string]string{"registration_token": token}, false, "", "", ""), 401)
	deviceResponse(t, f.send(t, "GET", path, nil, false, token, "", ""), 401)
}

func TestEmployeeDeviceChromeExportDeniedRetainsConnection(t *testing.T) {
	f := employeeDeviceFixture(t)
	f.app.registerReviewSessions()
	refresh, path := enrollChrome(t, f, true)
	renew := func() string {
		return deviceResponse(t, f.send(t, "POST", "/api/core/v1/device-bindings/refresh", map[string]string{"refresh_token": refresh}, false, "", "", ""), 200)["device_bearer"].(string)
	}
	token := renew()
	deviceResponse(t, f.send(t, "POST", path+"/review-starts", map[string]any{chromeExportScope: true, "code_challenge": reviewProofDigest(portableTestProof(t))}, false, token, "", ""), 403)
	heartbeat := map[string]any{"resource_generation": 1, "expected_revision": 1, "event_id": newID(), "runtime_version": "1.0.0", "observed_at": now().UTC().Format(time.RFC3339Nano)}
	deviceResponse(t, f.send(t, "POST", path+"/heartbeats", heartbeat, false, token, "", ""), 200)
	state := deviceResponse(t, f.send(t, "GET", path, nil, false, renew(), "", ""), 200)
	if state["state"] != "READY" {
		t.Fatal("EXPORT denial must not disconnect the Chrome device")
	}
}

func TestEmployeeDeviceChromeLogoutAndLegacy(t *testing.T) {
	for _, durable := range []bool{false, true} {
		f := employeeDeviceFixture(t)
		key, path := enrollChrome(t, f, durable)
		token := key
		if durable {
			token = deviceResponse(t, f.send(t, "POST", "/api/core/v1/device-bindings/refresh", map[string]string{"refresh_token": key}, false, "", "", ""), 200)["device_bearer"].(string)
			deviceResponse(t, f.send(t, "POST", "/api/core/v1/auth/logout", map[string]any{}, true, "", "", ""), 200)
			if err := f.app.DB.Where("session_hash = ?", textHash(f.login)).Delete(&LoginSession{}).Error; err != nil {
				t.Fatal(err)
			}
			deviceResponse(t, f.send(t, "POST", "/api/core/v1/device-bindings/refresh", map[string]string{"refresh_token": key}, false, "", "", ""), 401)
		} else {
			if err := f.app.DB.Model(&LoginSession{}).Where("session_hash = ?", textHash(f.login)).Update("expires_at", now().Add(-time.Hour)).Error; err != nil {
				t.Fatal(err)
			}
		}
		deviceResponse(t, f.send(t, "GET", path, nil, false, token, "", ""), 401)
	}
}

func TestEmployeeDeviceChromePickupBoundary(t *testing.T) {
	s := reviewSchedule{DueAt: now()}
	end := s.DueAt.Add(30 * time.Minute)
	if scheduledPickupExpired(s, Execution{}, end.Add(-time.Nanosecond)) || !scheduledPickupExpired(s, Execution{}, end) || scheduledPickupExpired(s, Execution{ResourceID: "already-claimed"}, end) {
		t.Fatal("pickup limit must apply only to new starts before the deadline")
	}
}

func TestEmployeeDeviceChromeApprovalRequiresSameEmployeeBeforeReceipt(t *testing.T) {
	f := employeeDeviceFixture(t)
	const path = "/api/core/v1/me/device-bindings/approvals"
	approval := map[string]any{"code_challenge": reviewProofDigest(portableTestProof(t)), "device_name": "Chrome", "client": "chrome"}
	for _, durable := range []bool{false, true} {
		approval["scheduled_reviews"] = durable
		for _, employee := range []string{"", "admin"} {
			if employee == "" {
				delete(approval, "expected_employee_id")
			} else {
				approval["expected_employee_id"] = employee
			}
			requireReceiptHTTP(t, f.send(t, "POST", path, approval, true, "", testReceiptID, testReceiptKey), 403, "PERMISSION_DENIED")
		}
	}
	for _, model := range []any{&employeeDeviceBinding{}, &OperationReceipt{}} {
		var count int64
		if err := f.app.DB.Model(model).Count(&count).Error; err != nil || count != 0 {
			t.Fatalf("rejected approval persisted %T: %d %v", model, count, err)
		}
	}
	approval["expected_employee_id"] = "user"
	ack := deviceResponse(t, f.send(t, "POST", path, approval, true, "", testReceiptID, testReceiptKey), 200)
	if ack["employee_id"] != "user" {
		t.Fatal("wrong employee")
	}
	requireReceiptHTTP(t, f.send(t, "POST", path, approval, true, "", testReceiptID, testReceiptKey), 200, "COMMITTED")
	approval["expected_employee_id"] = "admin"
	requireReceiptHTTP(t, f.send(t, "POST", path, approval, true, "", testReceiptID, testReceiptKey), 403, "PERMISSION_DENIED")
}

func TestEmployeeDeviceChromeLogoutWhileDisabledSurvivesSessionCleanup(t *testing.T) {
	f := employeeDeviceFixture(t)
	refresh, path := enrollChrome(t, f, true)
	renew := func(status int) map[string]any {
		return deviceResponse(t, f.send(t, "POST", "/api/core/v1/device-bindings/refresh", map[string]string{"refresh_token": refresh}, false, "", "", ""), status)
	}
	access := renew(200)["device_bearer"].(string)
	restart := func(enabled bool) {
		t.Helper()
		cfg := f.config
		cfg.EmployeeDeviceBindings = enabled
		if err := RenewHAContract(cfg, f.app.DB, f.vault); err != nil {
			t.Fatal(err)
		}
		app, err := NewApp(cfg, f.app.DB, f.vault, nil)
		if err != nil {
			t.Fatal(err)
		}
		f.app = app
	}
	restart(false)
	deviceResponse(t, f.send(t, "POST", "/api/core/v1/auth/logout", map[string]any{}, true, "", "", ""), 200)
	if err := f.app.DB.Where("session_hash = ?", textHash(f.login)).Delete(&LoginSession{}).Error; err != nil {
		t.Fatal(err)
	}
	restart(true)
	renew(401)
	deviceResponse(t, f.send(t, "GET", path, nil, false, access, "", ""), 401)
	status := deviceResponse(t, f.send(t, "POST", "/api/core/v1/device-bindings/revocation-status", map[string]string{"registration_token": refresh}, false, "", "", ""), 200)
	if status["revoked"] != true {
		t.Fatal("disabled feature concealed active registration")
	}
}
