//go:build baseplatform

package core

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

func (c chromeBapeClient) saveCouponResult(t *testing.T, in reviewStart, proof map[string]any, service string) {
	t.Helper()
	var row serviceTaskWorkspace
	if err := c.a.DB.Take(&row, "task_id = ?", in.TaskID).Error; err != nil {
		t.Fatal(err)
	}
	var payload, summary map[string]any
	if json.Unmarshal([]byte(row.Payload), &payload) != nil || json.Unmarshal([]byte(row.Summary), &summary) != nil {
		t.Fatal("invalid coupon workspace")
	}
	initial := archiveTestRequest(t, c.a, "PUT", "/service-file-uploads/initial-"+in.TaskID, service, strings.NewReader("initial"), map[string]string{
		"Content-Type": "application/octet-stream", "Content-Disposition": "attachment; filename=rapido-review.json",
		"X-File-Role": "result", "X-File-SHA256": textHash("initial"), "X-File-Size": "7",
	}, 201)
	payload["archive"].(map[string]any)["output"] = map[string]any{"state": "VERIFIED", "files": []any{initial}}
	latest := map[string]any{"revision": 1, "state": "VERIFIED", "files": []any{map[string]any{"file_id": proof["output_file_id"], "sha256": proof["output_sha256"]}}}
	archive := summary["file_archive"].(map[string]any)
	archive["state"], archive["output"] = "VERIFIED", latest
	raw := payload["task"].(map[string]any)
	raw["_chrome_coupon_binding"] = chromeBinding{in.TaskID, c.binding.EmployeeID, in.ExecutionID, in.BrandID, in.ApplicationID, in.BindingID, in.Generation, mapString(proof, "resource_id"), 1, mapString(proof, "lease_id"), mapInt(proof, "fencing_token")}
	raw["review_started"], raw["_chrome_coupon_stop"] = true, proof["proof_sha256"]
	raw["coupon_checks"] = map[string]string{"123": "passed", "124": "problem"}
	raw["coupon_review_revision"], raw["coupon_review_archives"] = 1, []any{latest}
	raw["execution_id"], summary["execution_id"] = in.ExecutionID, in.ExecutionID
	raw["capture_sha256"], summary["capture_sha256"] = textHash("initial"), textHash("initial")
	summary[chromeCouponScope], summary["state"] = true, "COMPLETED"
	summary["collection"] = map[string]any{"state": "COMPLETE", "complete": true}
	result := summary["review_result"].(map[string]any)
	result["complete"], result["outcome"], result["result_sha256"], result["capture_sha256"] = true, "FAIL", proof["result_sha256"], raw["capture_sha256"]
	raw["review_result"] = result
	c.send(t, "PUT", c.workspacePath()+"/"+in.TaskID, "", c.workspace, replaceWorkspaceRequest{ExpectedRevision: row.Revision, Payload: mustJSON(payload), Summary: mustJSON(summary)}, 200)
}

func (c chromeBapeClient) claimCoupon(t *testing.T) (reviewStart, map[string]any, string, string, map[string]any) {
	t.Helper()
	proof := portableTestProof(t)
	poll := map[string]any{chromeCouponScope: true, "code_challenge": reviewProofDigest(proof)}
	c.send(t, "POST", c.path, "", c.token, poll, 200)
	in := couponStart(t, c, "coupon", true)
	c.send(t, "POST", startPath, c.login, "", in, 200)
	c.send(t, "POST", c.path, "", c.token, poll, 200)
	status := map[string]any{"chrome_rapido_coupon_status": true, "code_challenge": reviewProofDigest(proof), "task_id": in.TaskID, "execution_id": in.ExecutionID}
	c.send(t, "POST", c.path, "", c.token, status, 409)
	grant := c.send(t, "POST", "/automation/review-session-grants/redeem", "", "", map[string]any{"code_verifier": proof}, 200)
	token, rid := mapString(grant, "device_bearer"), mapString(grant, "resource_id")
	path := "/automation/resources/" + rid
	hb := c.send(t, "POST", path+"/heartbeats", "", token, map[string]any{"resource_generation": 1, "expected_revision": 1, "event_id": newID(), "runtime_version": "1.0.0", "observed_at": now().Format(time.RFC3339Nano)}, 200)
	claim := c.send(t, "POST", path+"/claims", "", token, map[string]any{"resource_generation": 1, "expected_revision": hb["revision"], "idempotency_key": newID()}, 200)
	return in, status, token, rid, claim["assignment"].(map[string]any)
}

func TestChromeCouponTerminalAfterLostReply(t *testing.T) {
	c := newChromeClient(t, newP4RegisteredFixture(t, "rapido"), true)
	in, status, token, rid, assignment := c.claimCoupon(t)
	read := func(want int) { c.send(t, "POST", c.path, "", c.token, status, want) }
	c.finishWithServiceReceipt(t, in.TaskID, in.ExecutionID, rid, token, assignment, func(receipt map[string]any, service string) {
		c.saveCouponResult(t, in, receipt, service)
		read(409)
		c.checkAccount(t, in.ExecutionID)
	})
	c.assertChromeTerminal(t, in, status, "chrome_rapido_coupon_status", chromeCouponScope, "EXECUTION_COMPLETED", nil)
	mixed := copyMap(status)
	mixed["chrome_bape_status"] = true
	c.send(t, "POST", c.path, "", c.token, mixed, 422)
	delete(mixed, "chrome_rapido_coupon_status")
	c.send(t, "POST", c.path, "", c.token, mixed, 403)
	c.checkChromeStatusConflicts(t, in, status)
	mrUpdate(t, c.a, &Grant{}, "brand_id = ?", c.brand, map[string]any{"status": "REVOKED"})
	read(403)
}
