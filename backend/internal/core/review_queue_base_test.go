//go:build baseplatform

package core

import (
	"fmt"
	"strings"
	"testing"
	"time"
)

func queuePair(t *testing.T) (startClient, startClient) {
	t.Helper()
	primary := startFixture(t, "11111111111111111111111111111111")
	cfg := &primary.a.Config
	h := ReviewPilotScope{BrandID: "22222222222222222222222222222222", ApplicationID: "p4-paired-review"}
	cfg.ReleasedReviewScopes = append(cfg.ReleasedReviewScopes, h)
	cfg.PortableReviewClosureScopes = append(cfg.PortableReviewClosureScopes, h)
	cfg.SharedWorkload.ReviewPilots = append(cfg.SharedWorkload.ReviewPilots, h)
	cfg.SharedWorkload.WorkspaceScopes = append(cfg.SharedWorkload.WorkspaceScopes, TaskWorkspaceScope{ModuleID: "P4", ApplicationID: h.ApplicationID, BrandID: h.BrandID, VerifierRef: "workspace-ref"})
	primary.a.taskWorkspaceGrants[taskWorkspaceScopeKey{"P4", h.ApplicationID, h.BrandID}] = primary.a.taskWorkspaceGrants[taskWorkspaceScopeKey{"P4", h.ApplicationID, primary.brand}]
	hc := primary
	hc.brand = h.BrandID
	return primary, hc
}

func (c startClient) enqueueReview(t *testing.T, task string) string {
	t.Helper()
	id := c.queue(t, task)
	c.send(t, "POST", startPath, c.login, "", c.input(id, task), 200)
	return id
}

func TestReviewQueueBlockedShop(t *testing.T) {
	primary, hc := queuePair(t)
	primary.poll(t, portableTestProof(t), false)
	first := primary.enqueueReview(t, "older")
	primary.enqueueReview(t, "later")
	var ex Execution
	if err := primary.a.DB.Take(&ex, "id = ?", first).Error; err != nil {
		t.Fatal(err)
	}
	past := now().Add(-time.Hour)
	stuck := Execution{ID: newID(), AccountRef: ex.AccountRef, State: "RUNNING", ExpiresAt: past, LeaseExpiresAt: &past, Fence: 8}
	if err := primary.a.DB.Create(&stuck).Error; err != nil {
		t.Fatal(err)
	}
	held := AccountLock{AccountRef: ex.AccountRef, ExecutionID: stuck.ID, Fence: 8}
	if err := primary.a.DB.Create(&held).Error; err != nil {
		t.Fatal(err)
	}
	next := hc.enqueueReview(t, "other-shop")
	proof := portableTestProof(t)
	for range 2 {
		if got := primary.poll(t, proof, true)["execution_id"]; got != next {
			t.Fatalf("blocked shop took precedence: %v", got)
		}
	}
	primary.poll(t, portableTestProof(t), false)
	var after AccountLock
	if err := primary.a.DB.Take(&after, "account_ref = ?", ex.AccountRef).Error; err != nil || after != held {
		t.Fatal(err, after)
	}
}

func TestReviewQueueHandoff(t *testing.T) {
	primary, hc := queuePair(t)
	other := primary.bindClient(t)
	primary.poll(t, portableTestProof(t), false)
	other.poll(t, portableTestProof(t), false)
	first := primary.enqueueReview(t, "older")
	primary.enqueueReview(t, "later")
	other.enqueueReview(t, "same-shop")
	hc.device = other.device
	next := hc.enqueueReview(t, "other-shop")
	if err := primary.a.DB.Model(&Execution{}).Where("id = ?", first).Update("created_at", now().Add(-time.Minute)).Error; err != nil {
		t.Fatal(err)
	}
	if err := primary.a.DB.Model(&reviewSessionGrant{}).Where("execution_id = ?", first).Update("expires_at", now().Add(time.Hour)).Error; err != nil {
		t.Fatal(err)
	}
	proof := portableTestProof(t)
	if got := primary.poll(t, proof, true)["execution_id"]; got != first {
		t.Fatalf("not FIFO: %v", got)
	}
	primary.poll(t, portableTestProof(t), false)
	if got := other.poll(t, portableTestProof(t), true)["execution_id"]; got != next {
		t.Fatalf("same shop handed off twice: %v", got)
	}
}

func queueComplete(t *testing.T, c startClient, id, task string) {
	t.Helper()
	r := dispatchClaim(t, c, id)
	c.poll(t, portableTestProof(t), false)
	r.report(t, 2, "UPLOAD_PENDING")
	r.report(t, 3, "VALIDATING")
	token := c.send(t, "POST", "/service-credentials", "", c.workload, c.scope(task), 200)["access_token"].(string)
	output := archiveTestRequest(t, c.a, "PUT", "/service-file-uploads/"+newID(), token, strings.NewReader("out"), map[string]string{"Content-Type": "application/octet-stream", "Content-Disposition": "attachment; filename=fixture.zip", "X-File-Role": "result", "X-File-SHA256": textHash("out"), "X-File-Size": "3"}, 201)
	ex := dispatchRead(t, c, id)
	proof := reviewClosureProof{BrandID: c.brand, ApplicationID: "p4-paired-review", ExecutionID: id, ResourceID: ex.ResourceID, Generation: 1, LeaseID: ex.LeaseID, Fence: ex.Fence, ResultID: newID(), ResultSHA256: textHash("result"), OutputFileID: output["file_id"].(string), OutputSHA256: output["sha256"].(string), ProofSHA256: textHash(task)}
	c.send(t, "POST", "/service-review-closures/"+task, "", token, proof, 200)
	r.event["result_ref"], r.event["progress"] = proof.ResultID, 100
	if r.report(t, 4, "EXECUTION_COMPLETED")["closure_state"] != "RECEIVED" {
		t.Fatal("missing closure")
	}
	r.assertOwnership(t, "", "READY")
}
func TestReviewQueueTenClaims(t *testing.T) {
	c := startFixture(t, "11111111111111111111111111111111")
	c.poll(t, portableTestProof(t), false)
	ids := make([]string, 10)
	for i := range ids {
		ids[i] = c.enqueueReview(t, fmt.Sprintf("batch-%02d", i))
	}
	for i, id := range ids {
		queueComplete(t, c, id, fmt.Sprintf("batch-%02d", i))
	}
	c.poll(t, portableTestProof(t), false)
	var account AccountLock
	if err := c.a.DB.Take(&account).Error; err != nil || account.Fence != 10 || account.ExecutionID != "" {
		t.Fatal(err, account)
	}
}

func TestReviewQueueRestart(t *testing.T) {
	c, id, old, _ := recoveredFixture(t, "11111111111111111111111111111111")
	c.enqueueReview(t, "next")
	proof := portableTestProof(t)
	if got := c.poll(t, proof, true)["execution_id"]; got != id {
		t.Fatal("lost original after restart", got)
	}
	c.send(t, "POST", recoveryRedeem, "", "", recoveryBody(old), 404)
	c.send(t, "POST", recoveryRedeem, "", "", recoveryBody(proof), 200)
	c.poll(t, portableTestProof(t), false)
}

func TestReviewQueueScheduledWithImmediate(t *testing.T) {
	c := startFixture(t, "22222222222222222222222222222222")
	c.poll(t, portableTestProof(t), false)
	due := now().Add(2 * time.Second)
	scheduled := c.prepareSchedule(t, "planned", due)["execution_id"].(string)
	c.send(t, "POST", startPath, c.login, "", c.input(scheduled, "planned"), 200)
	c.poll(t, portableTestProof(t), false)
	immediate := c.enqueueReview(t, "immediate")
	time.Sleep(time.Until(due) + time.Millisecond)
	if err := c.a.DispatchReviewSchedules(t.Context()); err != nil {
		t.Fatal(err)
	}
	queueComplete(t, c, immediate, "immediate")
	if got := c.poll(t, portableTestProof(t), true)["execution_id"]; got != scheduled {
		t.Fatal("scheduled task lost", got)
	}
}

func TestReviewQueueParallelActiveDevices(t *testing.T) {
	primary, hc := queuePair(t)
	hc = hc.bindClient(t)
	primary.poll(t, portableTestProof(t), false)
	hc.poll(t, portableTestProof(t), false)
	first := primary.enqueueReview(t, "first")
	other := hc.enqueueReview(t, "other")
	run := dispatchClaim(t, primary, first)
	// The first device must not launch another shop while the first claim is live.
	onPRIMARY := hc
	onPRIMARY.device = primary.device
	onPRIMARY.enqueueReview(t, "same-device")
	primary.poll(t, portableTestProof(t), false)
	parallel := dispatchClaim(t, hc, other)
	run.assertOwnership(t, first, "BUSY")
	parallel.assertOwnership(t, other, "BUSY")
}

func TestReviewQueueRecoverBeforeOtherShop(t *testing.T) {
	primary, hc := queuePair(t)
	primary.poll(t, portableTestProof(t), false)
	id := primary.enqueueReview(t, "interrupted")
	proof := portableTestProof(t)
	primary.poll(t, proof, true)
	original := primary.send(t, "POST", recoveryRedeem, "", "", recoveryBody(proof), 200)
	earlier := hc.enqueueReview(t, "other-shop")
	if err := primary.a.DB.Model(&Execution{}).Where("id = ?", earlier).Update("created_at", now().Add(-time.Minute)).Error; err != nil {
		t.Fatal(err)
	}
	if err := primary.a.DB.Model(&reviewSessionGrant{}).Where("execution_id = ?", id).Update("redeem_by", now().Add(-time.Second)).Error; err != nil {
		t.Fatal(err)
	}
	primary.poll(t, proof, false)
	fresh := portableTestProof(t)
	for range 2 {
		if got := primary.poll(t, fresh, true)["execution_id"]; got != id {
			t.Fatalf("old bearer is still live; switched shop to %v", got)
		}
	}
	primary.send(t, "GET", "/automation/resources/"+original["resource_id"].(string), "", original["device_bearer"].(string), nil, 401)
	primary.send(t, "POST", recoveryRedeem, "", "", recoveryBody(proof), 404)
	primary.send(t, "POST", recoveryRedeem, "", "", recoveryBody(fresh), 200)
	primary.poll(t, portableTestProof(t), false)
}

func TestReviewQueueConflictingLegacyBearers(t *testing.T) {
	c, id, _, _ := recoveredFixture(t, "11111111111111111111111111111111")
	next := c.enqueueReview(t, "second")
	// Model an older client which had redeemed a second task before claiming either.
	var g reviewSessionGrant
	if err := c.a.DB.Take(&g, "execution_id = ?", next).Error; err != nil {
		t.Fatal(err)
	}
	hash := textHash(portableTestProof(t))
	if err := c.a.DB.Model(&g).Updates(map[string]any{"credential_hash": hash, "redeem_by": now().Add(-time.Second)}).Error; err != nil {
		t.Fatal(err)
	}
	if err := c.a.DB.Create(&Resource{ID: g.ResourceID, OwnerSubject: "user", EmployeeID: "user", Kind: "EMPLOYEE_AGENT", Generation: 1, State: "REGISTERED", Revision: 1}).Error; err != nil {
		t.Fatal(err)
	}
	c.poll(t, portableTestProof(t), false)
	var n int64
	if err := c.a.DB.Model(&reviewSessionGrant{}).Where("credential_hash IS NOT NULL").Count(&n).Error; err != nil || n != 2 {
		t.Fatal(n, err)
	}
	if err := c.a.DB.Model(&reviewSessionGrant{}).Where("execution_id = ?", next).Update("expires_at", now().Add(-time.Second)).Error; err != nil {
		t.Fatal(err)
	}
	if got := c.poll(t, portableTestProof(t), true)["execution_id"]; got != id {
		t.Fatal(got)
	}
}
