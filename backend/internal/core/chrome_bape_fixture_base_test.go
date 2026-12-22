//go:build baseplatform

package core

import (
	"encoding/base64"
	"encoding/json"
	"strings"
	"testing"
	"time"
)

type chromeBapeClient struct {
	p4RegisteredFixture
	binding     employeeDeviceBinding
	path, token string
}

// Enrollment and token exchange have their own tests. These fixtures start with
// a redeemed binding, then exercise the real HTTP and database paths.
func newChromeClient(t *testing.T, f p4RegisteredFixture, durable bool) chromeBapeClient {
	t.Helper()
	id, path, token := f.bindComputer(t)
	db := f.a.DB
	var b employeeDeviceBinding
	if err := db.Take(&b, "id = ?", id).Error; err != nil {
		t.Fatal(err)
	}
	if durable {
		f.a.Config.HA = &HAConfig{SigningSecretRef: "test-sign", EncryptionSecretRef: "test-enc"}
		vault := f.a.Vault.(*MemoryVault)
		for ref, c := range map[string]string{"test-sign": "a", "test-enc": "b"} {
			vault.Values[ref] = base64.StdEncoding.EncodeToString([]byte(strings.Repeat(c, 32)))
		}
		b.ExpiresAt = b.ApprovedAt.Add(scheduledDeviceTTL)
		pin := textHash(deviceRefreshPrefix + id + "." + portableTestProof(t))
		b.CredentialHash = &pin
		if err := db.Save(&b).Error; err != nil {
			t.Fatal(err)
		}
		var err error
		token, err = f.a.deviceAccess(b, now().Add(deviceAccessTTL).Unix())
		if err != nil {
			t.Fatal(err)
		}
	}
	consent := scheduledConsent(b)
	if !durable {
		consent.Owner = chromeDeviceOwner
	}
	if err := db.Create(&consent).Error; err != nil {
		t.Fatal(err)
	}
	return chromeBapeClient{f, b, path, token}
}

func (c chromeBapeClient) create(t *testing.T, operation string, due time.Time) reviewStart {
	t.Helper()
	return c.createAt(t, operation, due, time.Time{})
}

func (c chromeBapeClient) createAt(t *testing.T, operation string, due, issued time.Time) reviewStart {
	t.Helper()
	tid := newID()
	source := c.source(tid)
	var payload, summary map[string]any
	if json.Unmarshal(source.Payload, &payload) != nil || json.Unmarshal(source.Summary, &summary) != nil {
		t.Fatal("invalid fixture")
	}
	env := c.envelope(tid)
	if !issued.IsZero() {
		env["issued_at"] = issued.Format(time.RFC3339Nano)
	}
	raw := payload["task"].(map[string]any)
	raw["operation"] = operation
	raw["brand"] = "BAPE"
	raw["export_confirmed"], summary["export_confirmed"] = true, true
	raw["summary_version"] = reviewCollectionVersion
	raw["dispatch_issued_at"] = env["issued_at"]
	submission := map[string]any{"attempted": true, "key": tid, "due_at": nil}
	if !due.IsZero() {
		submission["due_at"] = due.Format(time.RFC3339Nano)
	}
	raw["_execution_submission"] = submission
	summary["operation"] = operation
	summary["identity"].(map[string]any)["operation"] = operation
	source.Payload, source.Summary = mustJSON(payload), mustJSON(summary)
	c.send(t, "POST", c.workspacePath(), "", c.workspace, source, 201)
	c.prepareOriginalSource(t, tid, source)
	in := reviewStart{BindingID: c.binding.ID, Generation: c.binding.Generation, BrandID: c.brand, ApplicationID: c.app, TaskID: tid, ChromeBapePrice: c.app == bapeToolkitApp}
	if due.IsZero() {
		in.ExecutionID = mapString(c.send(t, "POST", "/automation/my-review-executions", c.login, "", env, 202), "execution_id")
	} else {
		env["expires_at"] = due.Add(2 * time.Hour).Format(time.RFC3339Nano)
		in.DueAt = due.Format(time.RFC3339Nano)
		in.ScheduledReviews = true
		in.ExecutionID = mapString(c.send(t, "POST", "/automation/my-review-schedules", c.login, "", map[string]any{"due_at": in.DueAt, "envelope": env}, 201), "execution_id")
	}
	return in
}

func (c chromeBapeClient) poll(t *testing.T, proof, want string) {
	t.Helper()
	capability := chromeBapeScope
	if c.app == ritualsPriceAuditApp {
		capability = chromeRitualsScope
	}
	got := c.send(t, "POST", c.path, "", c.token, map[string]any{capability: true, "code_challenge": reviewProofDigest(proof)}, 200)
	if want != "" && (got[capability] != true || (got[chromeBapeScope] == true) == (got[chromeRitualsScope] == true)) {
		t.Fatal("wrong Chrome offer scope")
	}
	if got["available"] != (want != "") || mapString(got, "execution_id") != want {
		t.Fatal("unexpected offer", got)
	}
}

func (c chromeBapeClient) claim(t *testing.T, in reviewStart, proof string) (string, string, map[string]any) {
	t.Helper()
	for range 2 {
		c.poll(t, proof, in.ExecutionID)
	}
	grant := c.send(t, "POST", "/automation/review-session-grants/redeem", "", "", map[string]any{"code_verifier": proof}, 200)
	token, rid := mapString(grant, "device_bearer"), mapString(grant, "resource_id")
	if rid == c.binding.ResourceID || mapString(grant, "task_id") != in.TaskID {
		t.Fatal("incorrect grant")
	}
	path := "/automation/resources/" + rid
	hb := c.send(t, "POST", path+"/heartbeats", "", token, map[string]any{"resource_generation": 1, "expected_revision": 1, "event_id": newID(), "runtime_version": "1.0.0", "observed_at": now().Format(time.RFC3339Nano)}, 200)
	claim := c.send(t, "POST", path+"/claims", "", token, map[string]any{"resource_generation": 1, "expected_revision": hb["revision"], "idempotency_key": newID()}, 200)
	assignment := claim["assignment"].(map[string]any)
	if assignment["task_id"] != in.TaskID || assignment["execution_id"] != in.ExecutionID {
		t.Fatal("wrong assignment")
	}
	lease := map[string]any{"resource_id": rid, "resource_generation": 1, "lease_id": assignment["lease_id"], "fencing_token": assignment["fencing_token"]}
	base := "/automation/executions/" + in.ExecutionID
	check := copyMap(lease)
	check["brand_id"], check["application_id"], check["task_id"] = in.BrandID, in.ApplicationID, in.TaskID
	got := c.send(t, "POST", base+"/lease-checks", "", token, check, 200)
	if got[in.chromeScope()] != true || (got[chromeBapeScope] == true) == (got[chromeRitualsScope] == true) || got["binding_id"] != in.BindingID || got["binding_generation"] != float64(1) {
		t.Fatal("missing original enrollment")
	}
	lease["expected_revision"] = claim["execution_revision"]
	lease["idempotency_key"] = newID()
	renewal := c.send(t, "POST", base+"/lease-renewals", "", token, lease, 200)
	if renewal["lease_id"] != assignment["lease_id"] || renewal["fencing_token"] != assignment["fencing_token"] || renewal["revision"] != claim["execution_revision"].(float64)+1 {
		t.Fatal("renewal scope changed")
	}
	return token, rid, assignment
}

func (c chromeBapeClient) checkAccount(t *testing.T, expected string) {
	t.Helper()
	var held AccountLock
	if err := c.a.DB.Take(&held, "account_ref = ?", digest([]string{c.brand, c.shop})).Error; err != nil || held.ExecutionID != expected {
		t.Fatalf("store held by %s, want %s: %v", held.ExecutionID, expected, err)
	}
}

func chromeBapeEvent(assignment map[string]any, status string, revision int) map[string]any {
	event := copyMap(assignment)
	event["message_type"] = "EXECUTION_REPORT"
	event["progress"] = 100
	event["error_code"] = nil
	event["result_ref"] = nil
	event["status"], event["event_revision"], event["event_id"] = status, revision, newID()
	return event
}
func (c chromeBapeClient) mutateDispatch(t *testing.T, in reviewStart, edit func(map[string]any), status int) {
	t.Helper()
	var row serviceTaskWorkspace
	if err := c.a.DB.Take(&row, "task_id = ?", in.TaskID).Error; err != nil {
		t.Fatal(err)
	}
	var payload map[string]any
	if json.Unmarshal([]byte(row.Payload), &payload) != nil {
		t.Fatal("missing workspace")
	}
	edit(payload["task"].(map[string]any))
	c.send(t, "PUT", c.workspacePath()+"/"+in.TaskID, "", c.workspace, replaceWorkspaceRequest{ExpectedRevision: row.Revision, Payload: mustJSON(payload), Summary: json.RawMessage(row.Summary)}, status)
}
func (f p4RegisteredFixture) bindComputer(t *testing.T) (string, string, string) {
	t.Helper()
	db := f.a.DB
	if err := MigrateEmployeeDeviceBindings(db); err != nil {
		t.Fatal(err)
	}
	f.a.Config.EmployeeDeviceBindings = true
	at := now()
	id, rid := newID(), newID()
	bearer := employeeDeviceBearerPrefix + id + "." + portableTestProof(t)
	pin := textHash(bearer)
	binding := employeeDeviceBinding{ID: id, EmployeeID: "user", ResourceID: rid, LoginHash: textHash(f.login), Generation: 1, Challenge: reviewProofDigest(portableTestProof(t)), DeviceName: "合成员工机", RuntimeVersion: "1.0.0", CredentialHash: &pin, RedeemedAt: &at, ApprovedAt: at, ExpiresAt: at.Add(30 * time.Minute), Revision: 2}
	for _, obj := range []any{&IdentityMapping{ID: newID(), EmployeeID: "user", SubjectKey: textHash("bound-device-user"), Revision: 1}, &binding, &Resource{ID: rid, EmployeeID: "user", OwnerSubject: "user", Kind: "EMPLOYEE_AGENT", RuntimeVersion: "1.0.0", Generation: 1, Revision: 1, State: "READY", Capabilities: []string{"device.heartbeat", "device.status"}, LastHeartbeat: &at}} {
		if err := db.Create(obj).Error; err != nil {
			t.Fatal(err)
		}
	}
	path := "/automation/resources/" + rid + "/review-starts"
	return id, path, bearer
}
