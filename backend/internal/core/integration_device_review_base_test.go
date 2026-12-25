//go:build baseplatform

package core

import (
	"testing"
	"time"
)

func TestEmployeeDeviceAndReviewScopesKeepIdentityBoundary(t *testing.T) {
	d := employeeDeviceFixture(t)
	proof := portableTestProof(t)
	approved := d.approve(t, proof)
	identity := d.redeem(t, "", proof)
	review := newReleasedReviewFixture(t, "11111111111111111111111111111111")
	c := d.config
	c.SharedWorkload = review.a.Config.SharedWorkload
	c.PortableReviewSessions = true
	c.PortableReviewClosureScopes = review.a.Config.PortableReviewClosureScopes
	c.ReleasedReviewScopes = review.a.Config.ReleasedReviewScopes
	c.SharedNASRoot = review.a.Config.SharedNASRoot
	c.EnableLocal = false
	for k, v := range review.a.Vault.(*MemoryVault).Values {
		d.vault.Values[k] = v
	}
	if err := MigrateTaskBindings(d.app.DB); err != nil {
		t.Fatal(err)
	}
	if err := MigrateTaskWorkspaces(d.app.DB); err != nil {
		t.Fatal(err)
	}
	if err := MigrateReviewSessions(d.app.DB); err != nil {
		t.Fatal(err)
	}
	if err := MigrateWorkflowTemplates(d.app.DB); err != nil {
		t.Fatal(err)
	}
	if err := MigrateWorkflowTemplatePresets(d.app.DB); err != nil {
		t.Fatal(err)
	}
	if err := c.Validate(); err != nil {
		t.Fatal("combined feature configuration rejected", err)
	}
	if err := RenewHAContract(c, d.app.DB, d.vault); err != nil {
		t.Fatal("synthetic HA renewal", err)
	}
	a, err := NewApp(c, d.app.DB, d.vault, nil)
	if err != nil {
		t.Fatal(err)
	}
	d.app = a
	if got := d.redeem(t, approved["binding_id"].(string), proof); digest(got) != digest(identity) {
		t.Fatal("combined configuration changed device identity")
	}
	token, rid := identity["device_bearer"].(string), identity["resource_id"].(string)
	deviceResponse(t, d.send(t, "GET", "/api/core/v1/automation/resources/"+rid, nil, false, token, "", ""), 200)
	deviceResponse(t, d.send(t, "POST", "/api/core/v1/automation/resources/"+rid+"/heartbeats", map[string]any{"resource_generation": 1, "expected_revision": 1, "event_id": newID(), "runtime_version": "1.0.0", "observed_at": now().Format(time.RFC3339Nano)}, false, token, "", ""), 200)
	for _, path := range []string{"/api/core/v1/me/review-collections?brand_id=" + "11111111111111111111111111111111" + "&application_id=" + "p4-paired-review", "/api/core/v1/me/device-bindings/" + approved["binding_id"].(string)} {
		// Even an otherwise valid browser cookie cannot rescue a status-only bearer.
		deviceResponse(t, d.send(t, "GET", path, nil, true, token, "", ""), 401)
	}
	if r := d.send(t, "POST", "/api/core/v1/automation/resources/"+rid+"/claims", map[string]any{}, true, token, "", ""); r.Code < 400 {
		t.Fatal("status device acquired review work")
	}
}
