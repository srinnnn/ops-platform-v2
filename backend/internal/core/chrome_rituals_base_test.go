//go:build baseplatform

package core

import (
	"encoding/json"
	"testing"
	"time"
)

func (c chromeBapeClient) createRituals(t *testing.T) reviewStart {
	t.Helper()
	tid := newID()
	c.send(t, "POST", c.workspacePath(), "", c.workspace, c.source(tid), 201)
	c.prepareOriginal(t, tid)
	env := c.envelope(tid)
	c.reserveRituals(t, tid, env)
	in := reviewStart{BrandID: c.brand, ApplicationID: c.app, TaskID: tid, BindingID: c.binding.ID, Generation: c.binding.Generation, ChromeRitualsPrice: true}
	c.mutateDispatch(t, in, func(task map[string]any) {
		task["brand"] = "Rituals"
		task["summary_version"] = reviewCollectionVersion
		task["_execution_submission"] = map[string]any{"attempted": true, "key": tid, "due_at": nil}
	}, 200)
	in.ExecutionID = mapString(c.send(t, "POST", "/automation/my-review-executions", c.login, "", env, 202), "execution_id")
	return in
}

func TestChromeRitualsScopedStartAndClosure(t *testing.T) {
	c := newChromeClient(t, newP4RegisteredFixture(t, "rituals"), false)
	proof := portableTestProof(t)
	path := devicesPath + "?client=chrome&brand_id=" + c.brand + "&application_id=" + c.app
	devices := func() []any { return c.send(t, "GET", path, c.login, "", nil, 200)["items"].([]any) }
	if err := setReviewPresence(c.a.DB, c.binding.ResourceID, true, false, false, true); err != nil {
		t.Fatal(err)
	}
	if len(devices()) != 0 {
		t.Fatal("BAPE presence alone gave Rituals access")
	}
	in := c.createRituals(t)
	c.send(t, "POST", startPath, c.login, "", in, 409)
	for _, other := range []string{chromeBapeScope, "chrome_rapido_coupon", "pickup_only"} {
		c.send(t, "POST", c.path, "", c.token, map[string]any{chromeRitualsScope: true, other: true, "code_challenge": reviewProofDigest(proof)}, 422)
	}
	c.poll(t, proof, "")
	if checkChromePresence(c.a.DB, c.binding.ResourceID) != nil {
		t.Fatal("BAPE presence lost")
	}
	list := devices()
	if len(list) != 1 || list[0].(map[string]any)["client"] != "chrome" || list[0].(map[string]any)["ready_brand_ids"].([]any)[0] != c.brand {
		t.Fatal("missing Rituals presence")
	}
	start := startPath + "/" + in.ExecutionID
	if res := c.send(t, "GET", start, c.login, "", nil, 200); res["start_status"] != "MANUAL" || res[chromeRitualsScope] != true {
		t.Fatal(res)
	}
	for _, edit := range []func(*reviewStart){
		func(r *reviewStart) { r.ChromeBapePrice = true },
		func(r *reviewStart) { r.ChromeRitualsPrice = false },
		func(r *reviewStart) { r.ScheduledReviews = true; r.DueAt = now().Add(time.Hour).Format(time.RFC3339) },
		func(r *reviewStart) { r.Generation++ },
	} {
		bad := in
		edit(&bad)
		c.send(t, "POST", startPath, c.login, "", bad, 403)
	}
	for range 2 {
		c.send(t, "POST", startPath, c.login, "", in, 200)
	}
	if res := c.send(t, "GET", start, c.login, "", nil, 200); res["start_status"] != "AUTO" || res[chromeRitualsScope] != true {
		t.Fatal(res)
	}
	c.send(t, "GET", start+"?binding_id="+newID()+"&resource_generation=1", c.login, "", nil, 409)
	c.send(t, "GET", start+"?binding_id="+in.BindingID+"&resource_generation=1", c.login, "", nil, 200)
	c.send(t, "POST", "/automation/my-review-session-grants", c.login, "", map[string]any{"brand_id": c.brand, "application_id": c.app, "task_id": in.TaskID, "code_challenge": reviewProofDigest(proof)}, 409)
	c.mutateDispatch(t, in, func(raw map[string]any) { raw["pdf_confirmation_sha256"] = textHash("other") }, 409)
	token, rid, assignment := c.claim(t, in, proof)
	c.checkAccount(t, in.ExecutionID)
	c.finishWithServiceReceipt(t, in.TaskID, in.ExecutionID, rid, token, assignment, func(receipt map[string]any, service string) {
		closure := "/service-review-closures/" + in.TaskID
		c.send(t, "POST", closure, "", service, receipt, 409)
		event := chromeBapeEvent(assignment, "EXECUTION_COMPLETED", 4)
		event["result_ref"] = in.TaskID
		c.send(t, "POST", "/automation/executions/"+in.ExecutionID+"/events", "", token, event, 409)
		c.checkAccount(t, in.ExecutionID)
		var row serviceTaskWorkspace
		if err := c.a.DB.Take(&row, "task_id = ?", in.TaskID).Error; err != nil {
			t.Fatal(err)
		}
		var payload, summary map[string]any
		if json.Unmarshal([]byte(row.Payload), &payload) != nil || json.Unmarshal([]byte(row.Summary), &summary) != nil {
			t.Fatal("invalid workspace")
		}
		raw := payload["task"].(map[string]any)
		raw["execution_id"], summary["execution_id"] = in.ExecutionID, in.ExecutionID
		summary["state"] = "COMPLETED"
		summary["collection"] = map[string]any{"state": "COMPLETE", "complete": true}
		lease := map[string]any{"execution_id": in.ExecutionID, "resource_id": rid, "resource_generation": 1, "lease_id": assignment["lease_id"], "fencing_token": assignment["fencing_token"]}
		b := chromeBinding{in.TaskID, "user", in.ExecutionID, c.brand, c.app, in.BindingID, in.Generation, rid, 1, mapString(lease, "lease_id"), int64(lease["fencing_token"].(float64))}
		raw["_rituals_index"] = map[string]any{"binding": digest(lease), "browser": b, "sha256": textHash("index"), "stop_sha256": receipt["proof_sha256"]}
		raw["capture_sha256"], summary["capture_sha256"] = textHash("capture"), textHash("capture")
		result := summary["review_result"].(map[string]any)
		result["complete"], result["outcome"], result["result_sha256"], result["capture_sha256"] = true, "FAIL", receipt["result_sha256"], raw["capture_sha256"]
		raw["review_result"] = result
		raw["result_receipt"] = map[string]any{"result_id": in.TaskID, "result_sha256": receipt["result_sha256"]}
		archive := summary["file_archive"].(map[string]any)
		archive["state"] = "VERIFIED"
		archive["output"] = map[string]any{"state": "VERIFIED", "files": []any{map[string]any{"file_id": receipt["output_file_id"], "sha256": receipt["output_sha256"]}}}
		payload["archive"].(map[string]any)["output"] = archive["output"]
		c.send(t, "PUT", c.workspacePath()+"/"+in.TaskID, "", c.workspace, replaceWorkspaceRequest{ExpectedRevision: row.Revision, Payload: mustJSON(payload), Summary: mustJSON(summary)}, 200)
		c.mutateDispatch(t, in, func(raw map[string]any) {
			raw["_rituals_index"].(map[string]any)["browser"].(map[string]any)["binding_id"] = newID()
		}, 409)
		bad := copyMap(receipt)
		bad["proof_sha256"] = textHash("other")
		c.send(t, "POST", closure, "", service, bad, 409)
	})
	c.checkAccount(t, "")
	c.assertRitualsClosed(t, in, proof)
}

func TestChromeRitualsRevokedOrOffline(t *testing.T) {
	c := newChromeClient(t, newP4RegisteredFixture(t, "rituals"), false)
	proof := portableTestProof(t)
	c.poll(t, proof, "")
	in := c.createRituals(t)
	c.send(t, "POST", startPath, c.login, "", in, 200)
	c.poll(t, proof, in.ExecutionID)
	c.send(t, "POST", c.path, "", c.token, map[string]any{"enabled": false}, 200)
	c.send(t, "POST", "/automation/review-session-grants/redeem", "", "", map[string]any{"code_verifier": proof}, 409)
	if err := c.a.DB.Model(&Grant{}).Where("employee_id = ? AND application_id = ?", "user", c.app).Update("status", "REVOKED").Error; err != nil {
		t.Fatal(err)
	}
	c.send(t, "POST", c.path, "", c.token, map[string]any{chromeRitualsScope: true, "code_challenge": reviewProofDigest(proof)}, 403)
	revoked := c.send(t, "POST", "/automation/review-session-grants/redeem", "", "", map[string]any{"code_verifier": proof}, 503)
	if revoked["error"].(map[string]any)["code"] != "BUSINESS_FUNCTION_NOT_RELEASED" {
		t.Fatal("wrong admission failure")
	}
	var grant reviewSessionGrant
	if err := c.a.DB.Take(&grant, "execution_id = ?", in.ExecutionID).Error; err != nil || grant.CredentialHash != nil {
		t.Fatal("access survived revocation", err)
	}
}
