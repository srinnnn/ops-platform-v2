//go:build baseplatform

package core

import (
	"testing"
	"time"
)

func TestBoundComputerMultipleCollectors(t *testing.T) {
	t.Setenv("OPS_P4_AAPE_BRAND_ID", syntheticaapeBrand)
	t.Setenv("OPS_P4_AAPE_SHOP_ID", "98123")
	t.Setenv("OPS_P4_NESPRESSO_BRAND_ID", syntheticnespressoBrand)
	t.Setenv("OPS_P4_NESPRESSO_SHOP_ID", "98123")
	fixtures := registeredFixtures(t, "aape", "nespresso", "biore")
	f := fixtures[0]
	id, path, bearer := f.bindComputer(t)
	scopes := []string{}
	for _, g := range fixtures {
		scopes = append(scopes, boundReviewCapability(g.brand, g.app))
	}
	poll := func(s []string) map[string]any {
		return map[string]any{"code_challenge": reviewProofDigest(portableTestProof(t)), "pilot_auto": true, "pilot_scopes": s}
	}
	for _, bad := range [][]string{nil, {}, {"bad"}, {scopes[0], scopes[0]}, append(scopes, textHash("extra"))} {
		f.send(t, "POST", path, "", bearer, poll(bad), 422)
	}
	mixed := poll(scopes)
	mixed["pilot_scope"] = scopes[0]
	f.send(t, "POST", path, "", bearer, mixed, 422)
	disabled := poll(scopes)
	disabled["pilot_auto"] = false
	f.send(t, "POST", path, "", bearer, disabled, 422)
	if f.send(t, "POST", path, "", bearer, poll(scopes), 200)["available"] != false {
		t.Fatal("offered before approval")
	}
	for _, g := range fixtures {
		list := "/me/device-bindings?brand_id=" + g.brand + "&application_id=" + g.app
		if len(g.send(t, "GET", list, g.login, "", nil, 200)["items"].([]any)) != 1 {
			t.Fatal("missing computer", g.tool)
		}
		var task, eid string
		if g.tool == "biore" {
			task, eid = g.queueBiore(t)
		} else {
			task = newID()
			g.send(t, "POST", g.workspacePath(), "", g.workspace, g.source(task), 201)
			g.prepareOriginal(t, task)
			eid = g.send(t, "POST", "/automation/my-review-executions", g.login, "", g.envelope(task), 202)["execution_id"].(string)
		}
		g.send(t, "POST", "/automation/my-review-starts", g.login, "", reviewStart{BindingID: id, Generation: 1, BrandID: g.brand, ApplicationID: g.app, TaskID: task, ExecutionID: eid}, 200)
	}
	// A device declaration cannot restore a grant after login expiry.
	setLogin := func(login string) {
		t.Helper()
		result := f.a.DB.Model(&reviewSessionGrant{}).Where("application_id = ?", f.app).Update("login_hash", textHash(login))
		if result.Error != nil || result.RowsAffected != 1 {
			t.Fatal("missing grant", result.Error)
		}
	}
	setLogin("expired")
	if f.send(t, "POST", path, "", bearer, poll(scopes[:1]), 200)["available"] != false {
		t.Fatal("expired grant offered")
	}
	setLogin(f.login)
	// Narrowing the snapshot must exclude the earlier approvals.
	if f.send(t, "POST", path, "", bearer, poll([]string{textHash("unrelated")}), 200)["available"] != false {
		t.Fatal("unlisted grant offered")
	}
	for i := len(fixtures) - 1; i >= 0; i-- {
		g := fixtures[i]
		got := f.send(t, "POST", path, "", bearer, poll(scopes[i:i+1]), 200)
		if got["available"] != true || got["brand_id"] != g.brand || got["application_id"] != g.app {
			t.Fatal("wrong offer", g.tool, got)
		}
		// While this challenge can still be redeemed, no other store may be offered.
		if f.send(t, "POST", path, "", bearer, poll(scopes), 200)["available"] != false {
			t.Fatal("device already has an outstanding offer")
		}
		if i > 0 {
			// Simulate the expiry of this unredeemed challenge before narrowing the scope.
			updated := f.a.DB.Model(&reviewSessionGrant{}).Where("execution_id = ? AND credential_hash IS NULL", got["execution_id"]).Update("redeem_by", now().Add(-time.Second))
			if updated.Error != nil || updated.RowsAffected != 1 {
				t.Fatal("missing challenge", updated.Error)
			}
		}
	}
}
