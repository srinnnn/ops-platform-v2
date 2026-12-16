//go:build baseplatform

package core

import (
	"context"
	"regexp"
	"testing"
	"time"
)

const startPath = "/automation/my-review-starts"
const devicesPath = "/me/device-bindings"

type startClient struct {
	releasedReviewFixture
	token, path string
	device      employeeDeviceBinding
}

func startFixture(t *testing.T, brand string) startClient {
	t.Helper()
	f := newReleasedReviewFixture(t, brand)
	if err := MigrateEmployeeDeviceBindings(f.a.DB); err != nil {
		t.Fatal(err)
	}
	f.a.Config.EmployeeDeviceBindings = true
	if err := f.a.DB.Create(&IdentityMapping{ID: newID(), SubjectKey: newID(), EmployeeID: "user", Revision: 1}).Error; err != nil {
		t.Fatal(err)
	}
	return f.bindClient(t)
}

func (f releasedReviewFixture) bindClient(t *testing.T) startClient {
	t.Helper()
	id := newID()
	token := employeeDeviceBearerPrefix + id + "." + portableTestProof(t)
	hash := textHash(token)
	stamp := now()
	b := employeeDeviceBinding{ID: id, EmployeeID: "user", LoginHash: textHash(f.login), Challenge: portableTestProof(t), DeviceName: "synthetic", ResourceID: newID(), Generation: 1, CredentialHash: &hash, RuntimeVersion: "1.0.0", ApprovedAt: stamp, RedeemBy: stamp, ExpiresAt: stamp.Add(45 * time.Minute), RedeemedAt: &stamp, Revision: 2}
	res := Resource{ID: b.ResourceID, OwnerSubject: b.EmployeeID, EmployeeID: b.EmployeeID, Kind: "EMPLOYEE_AGENT", Generation: 1, RuntimeVersion: b.RuntimeVersion, Capabilities: []string{"device.heartbeat", "device.status"}, State: "READY", LastHeartbeat: &stamp, Revision: 1}
	if err := f.a.DB.Create(&res).Error; err != nil {
		t.Fatal(err)
	}
	if err := f.a.DB.Create(&b).Error; err != nil {
		t.Fatal(err)
	}
	return startClient{f, token, "/automation/resources/" + res.ID + "/review-starts", b}
}
func (c startClient) poll(t *testing.T, proof string, want bool) map[string]any {
	t.Helper()
	out := c.send(t, "POST", c.path, "", c.token, map[string]any{"code_challenge": reviewProofDigest(proof)}, 200)
	if out["available"] != want {
		t.Fatalf("poll %v", out)
	}
	return out
}
func (c startClient) input(id, task string) reviewStart {
	return reviewStart{BindingID: c.device.ID, Generation: 1, BrandID: c.brand, ApplicationID: anfHcoToolkitApp, TaskID: task, ExecutionID: id}
}
func TestReviewStartImmediateAndScheduled(t *testing.T) {
	for _, brand := range []string{anfToolkitBrand, hcoToolkitBrand} {
		t.Run(brand, func(t *testing.T) {
			c := startFixture(t, brand)
			if len(c.send(t, "GET", devicesPath, c.login, "", nil, 200)["items"].([]any)) != 0 {
				t.Fatal("heartbeat only")
			}
			c.poll(t, portableTestProof(t), false)
			if len(c.send(t, "GET", devicesPath, c.login, "", nil, 200)["items"].([]any)) != 1 {
				t.Fatal("missing device")
			}
			other := c.bindClient(t)
			other.poll(t, portableTestProof(t), false)
			var id string
			due := now().Add(2 * time.Second)
			if brand == anfToolkitBrand {
				id = c.queue(t, "owned")
			} else {
				id = c.prepareSchedule(t, "owned", due)["execution_id"].(string)
			}
			in := c.input(id, "owned")
			bad := in
			bad.Generation++
			c.send(t, "POST", startPath, c.login, "", bad, 403)
			bad = in
			bad.ExecutionID = newID()
			c.send(t, "POST", startPath, c.login, "", bad, 404)
			for i := 0; i < 2; i++ {
				if out := c.send(t, "POST", startPath, c.login, "", in, 200); out["execution_id"] != id || out["binding_id"] != in.BindingID {
					t.Fatal(out)
				}
			}
			c.send(t, "POST", startPath, c.login, "", other.input(id, "owned"), 409)
			other.poll(t, portableTestProof(t), false)
			if brand == hcoToolkitBrand {
				c.poll(t, portableTestProof(t), false)
				time.Sleep(time.Until(due) + time.Millisecond)
				if err := c.a.DispatchReviewSchedules(context.Background()); err != nil {
					t.Fatal(err)
				}
			}
			proof := portableTestProof(t)
			c.send(t, "POST", "/automation/my-review-session-grants", c.login, "", map[string]any{"brand_id": brand, "application_id": anfHcoToolkitApp, "task_id": "owned", "code_challenge": reviewProofDigest(proof)}, 409)
			multi := map[string]any{"code_challenge": reviewProofDigest(proof), "pilot_auto": true, "pilot_scopes": []string{textHash("one"), textHash("two")}}
			if out := c.send(t, "POST", c.path, "", c.token, multi, 200); out["available"] != true || out["execution_id"] != id || out["brand_id"] != brand {
				t.Fatal(out)
			}
			for i := 0; i < 2; i++ {
				if out := c.poll(t, proof, true); out["execution_id"] != id {
					t.Fatal(out)
				}
			}
			c.poll(t, portableTestProof(t), false)
			body := map[string]any{"code_verifier": proof, "collection_source_protocol": reviewSourceProtocol}
			redeem := "/automation/review-session-grants/redeem"
			grant := c.send(t, "POST", redeem, "", "", body, 200)
			// Both the AF700 and current employee engines validate IDs more strictly than Core.
			if ok, _ := regexp.MatchString(`^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$`, grant["resource_id"].(string)); !ok {
				t.Fatal("resource ID rejected by employee engine")
			}
			t.Logf("synthetic review resource %s", grant["resource_id"])
			if retry := c.send(t, "POST", redeem, "", "", body, 200); retry["resource_id"] != grant["resource_id"] {
				t.Fatal("duplicated")
			}
			c.poll(t, portableTestProof(t), false)
			token := grant["device_bearer"].(string)
			path := "/automation/resources/" + grant["resource_id"].(string)
			hb := c.send(t, "POST", path+"/heartbeats", "", token, map[string]any{"resource_generation": 1, "expected_revision": 1, "event_id": newID(), "runtime_version": "1.0.0", "observed_at": now().Format(time.RFC3339Nano)}, 200)
			assignment := c.send(t, "POST", path+"/claims", "", token, map[string]any{"resource_generation": 1, "expected_revision": hb["revision"], "idempotency_key": newID()}, 200)["assignment"].(map[string]any)
			if assignment["execution_id"] != id {
				t.Fatal(assignment)
			}
			if err := c.a.DB.Model(&c.device).Update("revoked", true).Error; err != nil {
				t.Fatal(err)
			}
			c.send(t, "GET", path, "", token, nil, 401)
		})
	}
}
func TestReviewStartRejectsStaleAndCancelledWork(t *testing.T) {
	c := startFixture(t, anfToolkitBrand)
	proof := portableTestProof(t)
	id := c.queue(t, "recover")
	in := c.input(id, "recover")
	c.send(t, "POST", startPath, c.login, "", in, 409)
	c.poll(t, proof, false)
	c.send(t, "POST", startPath, c.login, "", in, 200)
	c.poll(t, proof, true)
	c.send(t, "POST", c.path, "", c.token, map[string]bool{"enabled": false}, 200)
	if len(c.send(t, "GET", devicesPath, c.login, "", nil, 200)["items"].([]any)) != 0 {
		t.Fatal("disabled device still listed")
	}
	redeem := "/automation/review-session-grants/redeem"
	body := map[string]any{"code_verifier": proof}
	c.send(t, "POST", redeem, "", "", body, 409)
	if err := c.a.DB.Model(&reviewSessionGrant{}).Where("execution_id = ?", id).Update("redeem_by", now().Add(-time.Second)).Error; err != nil {
		t.Fatal(err)
	}
	replacement := portableTestProof(t)
	c.poll(t, replacement, true)
	c.send(t, "POST", redeem, "", "", body, 404)
	if err := c.a.DB.Model(&Resource{}).Where("id = ?", c.device.ResourceID).Update("generation", 2).Error; err != nil {
		t.Fatal(err)
	}
	body["code_verifier"] = replacement
	c.send(t, "POST", redeem, "", "", body, 403)
	if err := c.a.DB.Model(&Resource{}).Where("id = ?", c.device.ResourceID).Update("generation", 1).Error; err != nil {
		t.Fatal(err)
	}
	// Immediate cancellation is an admin operation. Inject the terminal
	// state into this isolated fixture without giving the task owner admin.
	if err := c.a.DB.Model(&Execution{}).Where("id = ?", id).Update("state", "CANCELLED").Error; err != nil {
		t.Fatal(err)
	}
	c.poll(t, replacement, false)
	c.send(t, "POST", redeem, "", "", body, 409)
}

func TestReviewStartRequiresBothLiveLogins(t *testing.T) {
	c := startFixture(t, hcoToolkitBrand)
	original := c.login
	c.login = portableTestProof(t)
	if err := c.a.DB.Create(&LoginSession{SessionHash: textHash(c.login), CSRFHash: textHash("fixture-csrf"), EmployeeID: "user", Active: true, ExpiresAt: now().Add(time.Hour)}).Error; err != nil {
		t.Fatal(err)
	}
	c.poll(t, portableTestProof(t), false)
	id := c.queue(t, "logins")
	c.send(t, "POST", startPath, c.login, "", c.input(id, "logins"), 200)
	proof := portableTestProof(t)
	c.poll(t, proof, true)
	if err := c.a.DB.Model(&LoginSession{}).Where("session_hash = ?", textHash(c.login)).Update("revoked", true).Error; err != nil {
		t.Fatal(err)
	}
	c.poll(t, proof, false)
	c.send(t, "POST", "/automation/review-session-grants/redeem", "", "", map[string]any{"code_verifier": proof}, 401)
	if err := c.a.DB.Model(&LoginSession{}).Where("session_hash = ?", textHash(original)).Update("revoked", true).Error; err != nil {
		t.Fatal(err)
	}
	c.send(t, "POST", c.path, "", c.token, map[string]any{"code_challenge": reviewProofDigest(proof)}, 401)
}
