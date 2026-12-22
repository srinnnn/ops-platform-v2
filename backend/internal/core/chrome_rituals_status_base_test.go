//go:build baseplatform

package core

import (
	"testing"
	"time"
)

func ritualsStatusRequest(in reviewStart, proof string) map[string]any {
	return map[string]any{"chrome_rituals_status": true, "code_challenge": reviewProofDigest(proof), "task_id": in.TaskID, "execution_id": in.ExecutionID}
}

func (c chromeBapeClient) assertRitualsClosed(t *testing.T, in reviewStart, proof string) {
	t.Helper()
	status := ritualsStatusRequest(in, proof)
	c.send(t, "POST", c.path, "", c.token, status, 409)
	mrUpdate(t, c.a, &Execution{}, "id = ?", in.ExecutionID, map[string]any{"lease_expires_at": now().Add(-time.Minute)})
	mrUpdate(t, c.a, &reviewSessionGrant{}, "execution_id = ?", in.ExecutionID, map[string]any{"expires_at": now().Add(-time.Minute)})
	c.send(t, "POST", c.path, "", c.token, map[string]any{"enabled": false}, 200)
	counts := func() string {
		var counts []int64
		for _, table := range []any{&IdempotencyRecord{}, &ResourceEvent{}, &Execution{}, &reviewSessionGrant{}, &AccountLock{}, &Resource{}, &AuditEvent{}} {
			var n int64
			if err := c.a.DB.Model(table).Count(&n).Error; err != nil {
				t.Fatal(err)
			}
			counts = append(counts, n)
		}
		return digest(counts)
	}
	before := counts()
	want := map[string]any{chromeRitualsScope: true, "brand_id": in.BrandID, "application_id": in.ApplicationID, "task_id": in.TaskID, "execution_id": in.ExecutionID,
		"binding_id": in.BindingID, "resource_generation": in.Generation, "closure_state": "RECEIVED", "lease_current": false, "status": "EXECUTION_COMPLETED", "error_code": nil}
	for range 2 {
		got := c.send(t, "POST", c.path, "", c.token, status, 200)
		if digest(got) != digest(want) {
			t.Fatal("wrong terminal receipt", got)
		}
	}
	// A previous build may still need the original receipt after a service upgrade.
	for _, version := range []string{"0.2.6", "0.2.7"} {
		c.fixtureBrowserVersion(t, version)
		if digest(c.send(t, "POST", c.path, "", c.token, status, 200)) != digest(want) {
			t.Fatal("legacy registration lost its terminal receipt", version)
		}
	}
	c.fixtureBrowserVersion(t, c.binding.RuntimeVersion)
	if counts() != before || checkChromeCapability(c.a.DB, c.binding.ResourceID, chromeRitualsScope) == nil {
		t.Fatal("read updated status or renewed presence")
	}
	for key, value := range map[string]any{"chrome_bape_status": true, chromeRitualsScope: true, "enabled": false, "extra": true, "code_challenge": "bad"} {
		bad := copyMap(status)
		bad[key] = value
		c.send(t, "POST", c.path, "", c.token, bad, 422)
	}
	for key, value := range map[string]any{"task_id": newID(), "execution_id": newID(), "code_challenge": reviewProofDigest(portableTestProof(t))} {
		bad := copyMap(status)
		bad[key] = value
		c.send(t, "POST", c.path, "", c.token, bad, 403)
	}
	c.send(t, "POST", c.path+"?extra=1", "", c.token, status, 422)
	account := digest([]string{c.brand, c.shop})
	mrUpdate(t, c.a, &AccountLock{}, "account_ref = ?", account, map[string]any{"execution_id": in.ExecutionID})
	c.send(t, "POST", c.path, "", c.token, status, 409)
	mrUpdate(t, c.a, &AccountLock{}, "account_ref = ?", account, map[string]any{"execution_id": ""})
	mrUpdate(t, c.a, &Execution{}, "id = ?", in.ExecutionID, map[string]any{"closure_state": ""})
	c.send(t, "POST", c.path, "", c.token, status, 409)
	mrUpdate(t, c.a, &Execution{}, "id = ?", in.ExecutionID, map[string]any{"closure_state": "RECEIVED"})
	mrUpdate(t, c.a, &ResourceEvent{}, "execution_id = ?", in.ExecutionID, map[string]any{"content_hash": textHash("damaged-event")})
	c.send(t, "POST", c.path, "", c.token, status, 409)
	c.checkAccount(t, "")
}

func TestChromeRitualsUnclaimedRequiresNoTraces(t *testing.T) {
	for _, redeemed := range []bool{false, true} {
		c := newChromeClient(t, newP4RegisteredFixture(t, "rituals"), false)
		proof := portableTestProof(t)
		c.poll(t, proof, "")
		in := c.createRituals(t)
		c.send(t, "POST", startPath, c.login, "", in, 200)
		c.poll(t, proof, in.ExecutionID)
		status := ritualsStatusRequest(in, proof)
		var rid string
		if redeemed {
			grant := c.send(t, "POST", "/automation/review-session-grants/redeem", "", "", map[string]any{"code_verifier": proof}, 200)
			rid = mapString(grant, "resource_id")
		}
		c.send(t, "POST", c.path, "", c.token, status, 409)
		mrUpdate(t, c.a, &Execution{}, "id = ?", in.ExecutionID, map[string]any{"expires_at": now().Add(-time.Minute)})
		got := c.send(t, "POST", c.path, "", c.token, status, 410)
		if got["available"] != false || got["unclaimed"] != true || got["execution_id"] != in.ExecutionID || got["task_id"] != in.TaskID || got["binding_id"] != in.BindingID || got["resource_generation"] != float64(1) || got["brand_id"] != c.brand || got["application_id"] != c.app || mapString(got, "review_resource_id") != rid || got["error"].(map[string]any)["outcome"] != "NOT_APPLIED" {
			t.Fatal("unattributable expiry", got)
		}
		mrUpdate(t, c.a, &Execution{}, "id = ?", in.ExecutionID, map[string]any{"fence": 1})
		c.send(t, "POST", c.path, "", c.token, status, 409)
	}
}

func TestChromeRitualsIndependentPollWithBape(t *testing.T) {
	fixtures := newP4RegisteredFixtures(t, "bape", "rituals")
	b := newChromeClient(t, fixtures["bape"], false)
	r := b
	r.p4RegisteredFixture = fixtures["rituals"]
	bProof, rProof := portableTestProof(t), portableTestProof(t)
	b.poll(t, bProof, "")
	r.poll(t, rProof, "")
	if checkChromePresence(b.a.DB, b.binding.ResourceID) != nil || checkChromeCapability(r.a.DB, r.binding.ResourceID, chromeRitualsScope) != nil {
		t.Fatal("collector readiness was overwritten")
	}
	bOrder := b.create(t, "price_review", time.Time{})
	rOrder := r.createRituals(t)
	b.send(t, "POST", startPath, b.login, "", bOrder, 200)
	r.send(t, "POST", startPath, r.login, "", rOrder, 200)
	r.poll(t, rProof, rOrder.ExecutionID)
	b.poll(t, bProof, bOrder.ExecutionID)
	b.send(t, "POST", b.path, "", b.token, bapeStatusRequest(rOrder, rProof), 403)
	r.send(t, "POST", r.path, "", r.token, ritualsStatusRequest(bOrder, bProof), 403)
	b.claim(t, bOrder, bProof)
	r.claim(t, rOrder, rProof)
	b.checkAccount(t, bOrder.ExecutionID)
	r.checkAccount(t, rOrder.ExecutionID)
	another := r.createRituals(t)
	r.send(t, "POST", startPath, r.login, "", another, 200)
	r.poll(t, portableTestProof(t), "")
	r.send(t, "POST", r.path, "", r.token, map[string]any{"enabled": false}, 200)
	if checkChromePresence(b.a.DB, b.binding.ResourceID) == nil || checkChromeCapability(r.a.DB, r.binding.ResourceID, chromeRitualsScope) == nil {
		t.Fatal("disabled device remained ready")
	}
}
