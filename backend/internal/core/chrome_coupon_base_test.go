//go:build baseplatform

package core

import (
	"encoding/json"
	"testing"
	"time"
)

func couponStart(t *testing.T, c chromeExportClient, operation string, submitted bool) reviewStart {
	t.Helper()
	tid := newID()
	source := c.source(tid)
	env := c.envelope(tid)
	var payload, summary map[string]any
	if json.Unmarshal(source.Payload, &payload) != nil || json.Unmarshal(source.Summary, &summary) != nil {
		t.Fatal("invalid synthetic task")
	}
	raw := payload["task"].(map[string]any)
	raw["operation"], raw["brand"], raw["summary_version"] = operation, "COUPON", reviewCollectionVersion
	raw["parameters"] = map[string]any{"coupon_ids": []string{"123", "124"}}
	raw["collector_identity_config"] = map[string]any{"merchant_subject": "Synthetic merchant",
		"expected_shop": map[string]any{"internal_scope": c.shop, "code": "Synthetic", "native_id": "1", "name": "Synthetic shop"}}
	if submitted {
		raw["dispatch_issued_at"] = env["issued_at"]
		raw["_execution_submission"] = map[string]any{"attempted": true, "key": tid, "due_at": nil}
	}
	summary["operation"], summary["identity"].(map[string]any)["operation"] = operation, operation
	source.Payload, source.Summary = mustJSON(payload), mustJSON(summary)
	c.send(t, "POST", c.workspacePath(), "", c.workspace, source, 201)
	c.prepareOriginalSource(t, tid, source)
	receipt := c.send(t, "POST", "/automation/my-review-executions", c.login, "", env, 202)
	return reviewStart{BindingID: c.binding.ID, Generation: c.binding.Generation, BrandID: c.brand, ApplicationID: c.app,
		TaskID: tid, ExecutionID: mapString(receipt, "execution_id"), ChromeCoupon: true}
}

func TestChromeCouponApprovalRequiresExactOriginal(t *testing.T) {
	c := newChromeClient(t, newP4RegisteredFixture(t, "coupon"), false)
	path := devicesPath + "?client=chrome&brand_id=" + c.brand + "&application_id=" + c.app
	devices := func() []any { return c.send(t, "GET", path, c.login, "", nil, 200)["items"].([]any) }
	if len(devices()) != 0 {
		t.Fatal("heartbeat is not consent")
	}
	verifier := portableTestProof(t)
	poll := map[string]any{chromeCouponScope: true, "code_challenge": reviewProofDigest(verifier)}
	c.send(t, "POST", c.path, "", c.token, poll, 200)
	if len(devices()) != 1 || checkChromePresence(c.a.DB, c.binding.ResourceID, chromeExportScope) == nil {
		t.Fatal("coupon presence leaked into another capability")
	}
	wrong := couponStart(t, c, "price", true)
	c.send(t, "POST", startPath, c.login, "", wrong, 403)
	c.send(t, "GET", startPath+"/"+wrong.ExecutionID, c.login, "", nil, 404)
	legacy := couponStart(t, c, "coupon", false)
	c.send(t, "POST", startPath, c.login, "", legacy, 403)
	status := c.send(t, "GET", startPath+"/"+legacy.ExecutionID, c.login, "", nil, 200)
	if status["start_status"] != "MANUAL" || status[chromeCouponScope] != nil {
		t.Fatal("legacy order was upgraded")
	}
	in := couponStart(t, c, "coupon", true)
	for _, change := range []func(*reviewStart){
		func(s *reviewStart) { s.Generation++ },
		func(s *reviewStart) { s.BindingID = newID() },
		func(s *reviewStart) { s.ChromeExportPrice = true },
		func(s *reviewStart) { s.ChromeCoupon = false },
		func(s *reviewStart) { s.DueAt = now().Add(time.Minute).Format(time.RFC3339Nano) },
		func(s *reviewStart) { s.ScheduledReviews = true },
		func(s *reviewStart) { s.ApplicationID = "p4-export-price-verification" },
		func(s *reviewStart) { s.BrandID = "33333333333333333333333333333333" },
	} {
		bad := in
		change(&bad)
		c.send(t, "POST", startPath, c.login, "", bad, 403)
	}
	if got := c.send(t, "POST", c.path, "", c.token, poll, 200); got["available"] != false {
		t.Fatal("invalid approval created work")
	}
	if got := c.send(t, "GET", startPath+"/"+in.ExecutionID, c.login, "", nil, 200); got["start_status"] != "MANUAL" || got[chromeCouponScope] != true {
		t.Fatal("missing approval option")
	}
	c.send(t, "POST", startPath, c.login, "", in, 200)
	c.send(t, "POST", "/automation/my-review-session-grants", c.login, "", map[string]any{
		"task_id": in.TaskID, "application_id": c.app, "brand_id": c.brand, "code_challenge": reviewProofDigest(verifier)}, 409)
	if got := c.send(t, "GET", startPath+"/"+in.ExecutionID, c.login, "", nil, 200); got["start_status"] != "AUTO" {
		t.Fatal("missing auto start")
	}
	query := startPath + "/" + in.ExecutionID + "?binding_id=" + in.BindingID + "&resource_generation="
	c.send(t, "GET", query+"2", c.login, "", nil, 409)
	if got := c.send(t, "GET", query+"1", c.login, "", nil, 200); got[chromeCouponScope] != true || got[chromeExportScope] != nil {
		t.Fatal("wrong brand in approval")
	}
	c.mutateDispatch(t, in, func(task map[string]any) { task["capture_sha256"] = textHash("manual") }, 409)
	c.mutateDispatch(t, in, func(task map[string]any) { task["parameters"] = map[string]any{"coupon_ids": []string{"other"}} }, 409)
	poll[chromeExportScope], poll["pickup_only"] = true, chromeExportScope
	c.send(t, "POST", c.path, "", c.token, poll, 403)
	poll["pickup_only"] = chromeCouponScope
	for range 2 {
		got := c.send(t, "POST", c.path, "", c.token, poll, 200)
		if got[chromeCouponScope] != true || got[chromeExportScope] != nil || got["task_id"] != in.TaskID || got["execution_id"] != in.ExecutionID {
			t.Fatal("coupon poll crossed scopes or lost original assignment")
		}
	}
	c.send(t, "POST", c.path, "", c.token, map[string]any{"enabled": false}, 200)
	redemption := map[string]any{"code_verifier": verifier}
	const redeem = "/automation/review-session-grants/redeem"
	c.send(t, "POST", redeem, "", "", redemption, 409)
	if len(devices()) != 0 {
		t.Fatal("disabled browser still offered")
	}
	c.send(t, "POST", c.path, "", c.token, poll, 200)
	grant := c.send(t, "POST", redeem, "", "", redemption, 200)
	mrUpdate(t, c.a, &Grant{}, "brand_id = ?", c.brand, map[string]any{"status": "REVOKED"})
	c.send(t, "POST", c.path, "", c.token, poll, 403)
	c.send(t, "GET", path, c.login, "", nil, 403)
	c.send(t, "GET", "/automation/resources/"+mapString(grant, "resource_id"), "", mapString(grant, "device_bearer"), nil, 403)
	// Revocation also removes the execution from the base-platform redemption allowlist.
	denied := c.send(t, "POST", redeem, "", "", redemption, 503)
	if mapString(denied["error"].(map[string]any), "code") != "BUSINESS_FUNCTION_NOT_RELEASED" {
		t.Fatal("revoked grant reached the redeemer")
	}
}

func TestChromeCouponUnclaimedRequiresOriginalDevice(t *testing.T) {
	c := newChromeClient(t, newP4RegisteredFixture(t, "coupon"), false)
	poll := map[string]any{chromeCouponScope: true, "code_challenge": reviewProofDigest(portableTestProof(t))}
	c.send(t, "POST", c.path, "", c.token, poll, 200)
	in := couponStart(t, c, "coupon", true)
	c.send(t, "POST", startPath, c.login, "", in, 200)
	c.send(t, "POST", c.path, "", c.token, poll, 200)
	mrUpdate(t, c.a, &Execution{}, "id = ?", in.ExecutionID, map[string]any{"state": "CANCELLED"})
	if got := c.send(t, "POST", c.path, "", c.token, poll, 410); got["unclaimed"] != true || got["execution_id"] != in.ExecutionID || got["binding_id"] != in.BindingID {
		t.Fatal("missing unclaimed receipt")
	}
	mrUpdate(t, c.a, &employeeDeviceBinding{}, "id = ?", in.BindingID, map[string]any{"revoked": true})
	c.send(t, "POST", c.path, "", c.token, poll, 401)
}
