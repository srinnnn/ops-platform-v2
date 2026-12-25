//go:build baseplatform

package core

import (
	"testing"
	"time"
)

func TestReviewStartDetail(t *testing.T) {
	c := startFixture(t, "11111111111111111111111111111111")
	c.poll(t, portableTestProof(t), false)
	task := "start-detail"
	id := c.queue(t, task)
	summary := map[string]any{"task_id": task, "employee_id": "user", "brand_id": c.brand, "application_id": "p4-paired-review", "shop_id": releasedReviewShop(c.brand), "execution_contract": releasedReviewContract, "state": "QUEUED", "execution_id": id, "start_status": "MANUAL"}
	if err := c.a.DB.Model(&serviceTaskWorkspace{}).Where("task_id = ?", task).Update("summary", string(mustJSON(summary))).Error; err != nil {
		t.Fatal(err)
	}
	check := func(state string, status any) {
		t.Helper()
		out := c.send(t, "GET", "/me/review-collections/"+task+"?brand_id="+c.brand+"&application_id="+"p4-paired-review", c.login, "", nil, 200)
		if out["start_status"] != status || out["state"] != state {
			t.Fatalf("want %v %v got %v", state, status, out)
		}
	}
	check("QUEUED", "MANUAL")
	c.send(t, "POST", startPath, c.login, "", c.input(id, task), 200)
	check("QUEUED", "AUTO")
	account := AccountLock{AccountRef: c.envelope(task)["target_account_ref"].(string), ExecutionID: newID(), Fence: 1}
	if err := c.a.DB.Save(&account).Error; err != nil {
		t.Fatal(err)
	}
	check("QUEUED", "STORE_BUSY")
	if err := c.a.DB.Model(&c.device).Update("revoked", true).Error; err != nil {
		t.Fatal(err)
	}
	check("QUEUED", "UNAVAILABLE")
	if err := c.a.DB.Model(&reviewSessionGrant{}).Where("execution_id = ?", id).Update("expires_at", now().Add(-time.Minute)).Error; err != nil {
		t.Fatal(err)
	}
	check("QUEUED", "EXPIRED")
	c.send(t, "POST", "/automation/my-review-session-grants", c.login, "", map[string]any{"brand_id": c.brand, "application_id": "p4-paired-review", "task_id": task, "code_challenge": reviewProofDigest(portableTestProof(t))}, 409)
	if err := c.a.DB.Model(&Execution{}).Where("id = ?", id).Updates(map[string]any{"state": "CLAIMED", "resource_id": newID()}).Error; err != nil {
		t.Fatal(err)
	}
	check("CLAIMED", nil)
}

func TestReviewStartManualChallengeDetail(t *testing.T) {
	c := startFixture(t, "22222222222222222222222222222222")
	task := "manual-detail"
	id := c.queue(t, task)
	var binding serviceTaskBinding
	if err := c.a.DB.Take(&binding, "execution_id = ?", id).Error; err != nil {
		t.Fatal(err)
	}
	var ex Execution
	if err := c.a.DB.Take(&ex, "id = ?", id).Error; err != nil {
		t.Fatal(err)
	}
	c.send(t, "POST", "/automation/my-review-session-grants", c.login, "", map[string]any{"brand_id": c.brand, "application_id": "p4-paired-review", "task_id": task, "code_challenge": reviewProofDigest(portableTestProof(t))}, 200)
	if got := c.a.reviewStartStatus(c.a.DB, binding, ex); got != "AUTHORIZED" {
		t.Fatal(got)
	}
	if err := c.a.DB.Model(&reviewSessionGrant{}).Where("execution_id = ?", id).Update("redeem_by", now().Add(-time.Minute)).Error; err != nil {
		t.Fatal(err)
	}
	if got := c.a.reviewStartStatus(c.a.DB, binding, ex); got != "MANUAL" {
		t.Fatal(got)
	}
}
