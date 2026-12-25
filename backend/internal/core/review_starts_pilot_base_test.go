//go:build baseplatform

package core

import (
	"context"
	"testing"
	"time"
)

func (c startClient) pilotPoll(t *testing.T, proof string, want bool) map[string]any {
	t.Helper()
	out := c.send(t, "POST", c.path, "", c.token, map[string]any{"code_challenge": reviewProofDigest(proof), "pilot_auto": true, "export_ready": true}, 200)
	if out["available"] != want {
		t.Fatalf("pilot poll %v", out)
	}
	return out
}

func pilotStartFixture(t *testing.T, tool string) (p4RegisteredFixture, startClient) {
	t.Helper()
	f := newP4RegisteredFixture(t, tool)
	if err := MigrateEmployeeDeviceBindings(f.a.DB); err != nil {
		t.Fatal(err)
	}
	f.a.Config.EmployeeDeviceBindings = true
	if err := f.a.DB.Create(&IdentityMapping{ID: newID(), SubjectKey: newID(), EmployeeID: "user", Revision: 1}).Error; err != nil {
		t.Fatal(err)
	}
	c := releasedReviewFixture{a: f.a, login: f.login, brand: f.brand}.bindClient(t)
	c.pilotPoll(t, portableTestProof(t), false)
	return f, c
}

func TestReviewStartRegisteredPilot(t *testing.T) {
	for _, tool := range []string{"export", "coupon", "workbook"} {
		for _, mode := range []string{"immediate", "scheduled"} {
			t.Run(tool+"/"+mode, func(t *testing.T) {
				f, c := pilotStartFixture(t, tool)
				other := c.bindClient(t)
				other.pilotPoll(t, portableTestProof(t), false)
				const task = "pilot-start"
				f.send(t, "POST", f.workspacePath(), "", f.workspace, f.source(task), 201)
				f.prepareOriginal(t, task)
				var eid string
				if mode == "scheduled" {
					if !f.a.ReviewSchedulesAvailable() {
						t.Fatal("schedules not available")
					}
					eid = f.send(t, "POST", "/automation/my-review-schedules", f.login, "", map[string]any{"due_at": now().Add(time.Minute), "envelope": f.envelope(task)}, 201)["execution_id"].(string)
				} else {
					eid = f.send(t, "POST", "/automation/my-review-executions", f.login, "", f.envelope(task), 202)["execution_id"].(string)
				}
				in := reviewStart{BindingID: c.device.ID, Generation: 1, BrandID: f.brand, ApplicationID: f.app, TaskID: task, ExecutionID: eid}
				bad := in
				bad.Generation++
				f.send(t, "POST", startPath, f.login, "", bad, 403)
				bad = in
				bad.BrandID = "11111111111111111111111111111111"
				f.send(t, "POST", startPath, f.login, "", bad, 403)
				for range 2 {
					out := f.send(t, "POST", startPath, f.login, "", in, 200)
					if out["execution_id"] != eid || out["binding_id"] != c.device.ID || out["application_id"] != f.app {
						t.Fatal(out)
					}
				}
				bad = in
				bad.BindingID = other.device.ID
				f.send(t, "POST", startPath, f.login, "", bad, 409)
				if mode == "scheduled" {
					c.pilotPoll(t, portableTestProof(t), false)
					mrUpdate(t, f.a, &reviewSchedule{}, "execution_id = ?", eid, map[string]any{"due_at": now().Add(-time.Second)})
					if err := f.a.DispatchReviewSchedules(context.Background()); err != nil {
						t.Fatal(err)
					}
				}
				other.pilotPoll(t, portableTestProof(t), false)
				proof := portableTestProof(t)
				for range 2 {
					out := c.pilotPoll(t, proof, true)
					if out["execution_id"] != eid || out["task_id"] != task || out["application_id"] != f.app || out["brand_id"] != f.brand {
						t.Fatal(out)
					}
				}
				c.pilotPoll(t, portableTestProof(t), false)
				body := map[string]any{"code_verifier": proof}
				grant := f.send(t, "POST", "/automation/review-session-grants/redeem", "", "", body, 200)
				path := "/automation/resources/" + grant["resource_id"].(string)
				token := grant["device_bearer"].(string)
				hb := f.send(t, "POST", path+"/heartbeats", "", token, map[string]any{"resource_generation": 1, "expected_revision": 1, "event_id": newID(), "runtime_version": "1.0.0", "observed_at": now().Format(time.RFC3339Nano)}, 200)
				assignment := f.send(t, "POST", path+"/claims", "", token, map[string]any{"resource_generation": 1, "expected_revision": hb["revision"], "idempotency_key": newID()}, 200)["assignment"].(map[string]any)
				if assignment["execution_id"] != eid || assignment["task_id"] != task || assignment["target_account_ref"] != digest([]string{f.brand, f.shop}) {
					t.Fatal("wrong assignment")
				}
				var held AccountLock
				if err := f.a.DB.Take(&held, "execution_id = ?", eid).Error; err != nil || held.Fence < 1 || float64(held.Fence) != assignment["fencing_token"] {
					t.Fatal("wrong fence", err)
				}
				c.pilotPoll(t, portableTestProof(t), false)
				mrUpdate(t, f.a, &employeeDeviceBinding{}, "id = ?", c.device.ID, map[string]any{"revoked": true})
				f.send(t, "GET", path, "", token, nil, 401)
			})
		}
	}
}

func TestReviewStartPilotAuthorizationAfterApproval(t *testing.T) {
	for _, tool := range []string{"export", "coupon", "workbook"} {
		for _, change := range []string{"grant", "configuration", "shop", "binding"} {
			t.Run(tool+"/"+change, func(t *testing.T) {
				f, c := pilotStartFixture(t, tool)
				const task = "recheck"
				f.send(t, "POST", f.workspacePath(), "", f.workspace, f.source(task), 201)
				f.prepareOriginal(t, task)
				eid := f.send(t, "POST", "/automation/my-review-executions", f.login, "", f.envelope(task), 202)["execution_id"].(string)
				in := reviewStart{BindingID: c.device.ID, Generation: 1, BrandID: f.brand, ApplicationID: f.app, TaskID: task, ExecutionID: eid}
				f.send(t, "POST", startPath, f.login, "", in, 200)
				f.send(t, "POST", "/automation/my-review-session-grants", f.login, "", map[string]any{"brand_id": f.brand, "application_id": f.app, "task_id": task, "code_challenge": reviewProofDigest(portableTestProof(t))}, 409)
				proof := portableTestProof(t)
				c.pilotPoll(t, proof, true)

				switch change {
				case "grant":
					mrUpdate(t, f.a, &Grant{}, "brand_id = ?", f.brand, map[string]any{"status": "REVOKED"})
				case "configuration":
					f.a.Config.SharedWorkload.ReviewPilots = nil
				case "shop":
					var ex Execution
					if err := f.a.DB.Take(&ex, "id = ?", eid).Error; err != nil {
						t.Fatal(err)
					}
					ex.AccountRef = digest([]string{f.brand, "other"})
					ex.Envelope["target_account_ref"] = ex.AccountRef
					if err := f.a.DB.Save(&ex).Error; err != nil {
						t.Fatal(err)
					}
				case "binding":
					mrUpdate(t, f.a, &serviceTaskBinding{}, "execution_id = ?", eid, map[string]any{"employee_id": "admin"})
				}
				c.pilotPoll(t, proof, false)
				// The base platform rejects an inadmissible execution before redemption.
				denied := f.send(t, "POST", "/automation/review-session-grants/redeem", "", "", map[string]any{"code_verifier": proof}, 503)
				if mapString(denied["error"].(map[string]any), "code") != "BUSINESS_FUNCTION_NOT_RELEASED" {
					t.Fatal(denied)
				}
				var g reviewSessionGrant
				if err := f.a.DB.Take(&g, "execution_id = ?", eid).Error; err != nil || g.CredentialHash != nil {
					t.Fatal("unexpected issued credential", err)
				}
			})
		}
	}
}

func TestReviewStartWorkbookServerTaskRemainsServerOnly(t *testing.T) {
	f, c := pilotStartFixture(t, "workbook")
	const task = "server"
	f.send(t, "POST", f.workspacePath(), "", f.workspace, f.source(task), 201)
	f.prepareOriginal(t, task)
	result := workspaceExecutionHTTP(t, f, "POST", serviceExecutionPath(f, task), "create", map[string]any{"expected_revision": 2}, 202, false)
	eid := result["execution_id"].(string)
	f.send(t, "POST", startPath, f.login, "", reviewStart{BindingID: c.device.ID, Generation: 1, BrandID: f.brand, ApplicationID: f.app, TaskID: task, ExecutionID: eid}, 404)
	c.pilotPoll(t, portableTestProof(t), false)
	var n int64
	if err := f.a.DB.Model(&reviewSessionGrant{}).Where("execution_id = ?", eid).Count(&n).Error; err != nil || n != 0 {
		t.Fatal("server grant", n, err)
	}
	claim := workspaceExecutionHTTP(t, f, "POST", serviceClaimPath(f), "server-claim", map[string]any{}, 200, false)["execution"].(map[string]any)
	if claim["execution_id"] != eid || claim["dispatch_state"] != "RUNNING" {
		t.Fatal("server claim lost")
	}
}

func TestReviewStartPilotRequiresCurrentCapability(t *testing.T) {
	for _, tool := range []string{"export", "coupon", "workbook"} {
		t.Run(tool, func(t *testing.T) {
			f, c := pilotStartFixture(t, tool)
			check := func(want bool) {
				t.Helper()
				devices := f.send(t, "GET", devicesPath, f.login, "", nil, 200)["items"].([]any)
				if len(devices) != 1 {
					t.Fatal("device unavailable", devices)
				}
				item := devices[0].(map[string]any)
				value, ok := item["pilot_auto"]
				if item["binding_id"] != c.device.ID || ok != want || want && value != true {
					t.Fatal("wrong advertised capability", item)
				}
			}
			check(true)
			const task = "pilot-capability"
			f.send(t, "POST", f.workspacePath(), "", f.workspace, f.source(task), 201)
			f.prepareOriginal(t, task)
			eid := f.send(t, "POST", "/automation/my-review-executions", f.login, "", f.envelope(task), 202)["execution_id"].(string)
			in := reviewStart{BindingID: c.device.ID, Generation: 1, BrandID: f.brand, ApplicationID: f.app, TaskID: task, ExecutionID: eid}
			c.poll(t, portableTestProof(t), false)
			check(false)
			f.send(t, "POST", startPath, f.login, "", in, 409)
			c.pilotPoll(t, portableTestProof(t), false)
			f.send(t, "POST", startPath, f.login, "", in, 200)
			proof := portableTestProof(t)
			c.poll(t, proof, false)
			check(false)
			c.pilotPoll(t, proof, true)
			c.poll(t, proof, false)
			check(false)
			body := map[string]any{"code_verifier": proof}
			f.send(t, "POST", "/automation/review-session-grants/redeem", "", "", body, 409)
			c.pilotPoll(t, proof, true)
			check(true)
			f.send(t, "POST", "/automation/review-session-grants/redeem", "", "", body, 200)
		})
	}
}

func TestReviewStartCapableDeviceKeepsActivityReview(t *testing.T) {
	c := startFixture(t, "11111111111111111111111111111111")
	c.pilotPoll(t, portableTestProof(t), false)
	id := c.enqueueReview(t, "activity")
	if c.pilotPoll(t, portableTestProof(t), true)["execution_id"] != id {
		t.Fatal("lost activity offer")
	}
}
