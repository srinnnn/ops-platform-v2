//go:build baseplatform

package core

import (
	"bytes"
	"encoding/json"
	"net/http/httptest"
	"sync"
	"testing"
	"time"
)

type queuePGPost struct {
	path, token string
	body        map[string]any
}

// Hold both target grants until PostgreSQL observes two waiting backends.
// A goroutine start barrier alone can accidentally test serialized requests.
func queuePGRace(t *testing.T, a *App, ids [2]string, posts [2]queuePGPost) [2]map[string]any {
	t.Helper()
	gate := a.DB.Begin()
	if gate.Error != nil {
		t.Fatal(gate.Error)
	}
	defer gate.Rollback()
	var locked []string
	if err := lock(gate).Model(&reviewSessionGrant{}).Where("execution_id IN ?", ids[:]).Order("execution_id").Pluck("execution_id", &locked).Error; err != nil || len(locked) != 2 {
		t.Fatal("grant barrier", err, len(locked))
	}
	var wg sync.WaitGroup
	var responses [2]*httptest.ResponseRecorder
	for i, post := range posts {
		req := httptest.NewRequest("POST", "/api/core/v1"+post.path, bytes.NewReader(mustJSON(post.body))).WithContext(t.Context())
		req.Header.Set("Authorization", "Bearer "+post.token)
		responses[i] = httptest.NewRecorder()
		wg.Go(func() { a.ServeHTTP(responses[i], req) })
	}
	var waiting int
	var err error
	for end := time.Now().Add(5 * time.Second); time.Now().Before(end); {
		err = a.DB.Raw("SELECT count(DISTINCT pid) FROM pg_locks WHERE NOT granted AND pid IN (SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND application_name = current_setting('application_name'))").Scan(&waiting).Error
		if err != nil || waiting == 2 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	unlocked := gate.Rollback().Error
	wg.Wait()
	if err != nil || unlocked != nil || waiting != 2 {
		t.Fatalf("requests did not overlap: %d waiting, %v, %v; responses %d/%d", waiting, err, unlocked, responses[0].Code, responses[1].Code)
	}
	t.Logf("PostgreSQL confirmed %d simultaneous waiters", waiting)
	var out [2]map[string]any
	for i, r := range responses {
		if r.Code != 200 || json.Unmarshal(r.Body.Bytes(), &out[i]) != nil {
			t.Fatalf("request %d HTTP %d", i, r.Code)
		}
	}
	return out
}

func TestDispatchQueuePostgres(t *testing.T) {
	primary, hc := queuePair(t)
	dispatchPGFixture(t, primary.a, "queue")
	pool, err := primary.a.DB.DB()
	if err != nil {
		t.Fatal(err)
	}
	pool.SetMaxOpenConns(5)
	clients := [2]startClient{primary, primary.bindClient(t)}
	var ids, proofs [2]string
	var polls [2]queuePGPost
	for i, c := range clients {
		c.poll(t, portableTestProof(t), false)
		ids[i] = c.enqueueReview(t, []string{"first", "second"}[i])
		proofs[i] = portableTestProof(t)
		polls[i] = queuePGPost{c.path, c.token, map[string]any{"code_challenge": reviewProofDigest(proofs[i])}}
	}
	offered := queuePGRace(t, primary.a, ids, polls)
	winner := 0
	if offered[1]["available"] == true {
		winner = 1
	}
	loser := 1 - winner
	if offered[winner]["available"] != true || offered[winner]["execution_id"] != ids[winner] || offered[loser]["available"] != false {
		t.Fatal("same shop must have exactly one offer")
	}
	if retry := clients[winner].poll(t, proofs[winner], true); retry["execution_id"] != ids[winner] {
		t.Fatal("poll replay changed execution")
	}
	blocked := ids[loser]
	hc.device = clients[loser].device
	ids[loser] = hc.enqueueReview(t, "other-brand")
	if next := clients[loser].poll(t, proofs[loser], true); next["execution_id"] != ids[loser] {
		t.Fatal("occupied PRIMARY blocked PARTNER")
	}
	var claims [2]queuePGPost
	for i, c := range clients {
		grant := c.send(t, "POST", recoveryRedeem, "", "", recoveryBody(proofs[i]), 200)
		claims[i] = queuePGClaim(t, c, grant)
	}
	results := queuePGRace(t, primary.a, ids, claims)
	for i, c := range clients {
		assignment, ok := results[i]["assignment"].(map[string]any)
		if !ok || assignment["execution_id"] != ids[i] {
			t.Fatal("cross-brand claim mismatch")
		}
		post := claims[i]
		if replay := c.send(t, "POST", post.path, "", post.token, post.body, 200); digest(replay["assignment"]) != digest(assignment) {
			t.Fatal("claim replay changed assignment")
		}
		ex := dispatchRead(t, c, ids[i])
		if ex.State != "CLAIMED" || ex.Fence != 1 || ex.LeaseID == "" {
			t.Fatal("invalid lease")
		}
		r := lifecycleRun{startClient: c, id: ids[i]}
		r.assertOwnership(t, ids[i], "BUSY")
		c.poll(t, portableTestProof(t), false)
	}
	if ex := dispatchRead(t, primary, blocked); ex.State != "QUEUED" || ex.Fence != 0 || ex.LeaseID != "" || ex.ResourceID != "" {
		t.Fatal("blocked PRIMARY was claimed")
	}
}

func queuePGClaim(t *testing.T, c startClient, grant map[string]any) queuePGPost {
	t.Helper()
	token := grant["device_bearer"].(string)
	path := "/automation/resources/" + grant["resource_id"].(string)
	hb := c.send(t, "POST", path+"/heartbeats", "", token, map[string]any{"resource_generation": 1, "expected_revision": 1, "event_id": newID(), "runtime_version": "1.0.0", "observed_at": now().Format(time.RFC3339Nano)}, 200)
	return queuePGPost{path + "/claims", token, map[string]any{"resource_generation": 1, "expected_revision": hb["revision"], "idempotency_key": newID()}}
}

// The older browser-approved path can have two redeemed credentials for
// different executions of one shop. The account fence must serialize these
// claims independently of the newer device offer check.
func TestDispatchQueuePostgresSameShopClaims(t *testing.T) {
	c := startFixture(t, "11111111111111111111111111111111")
	dispatchPGFixture(t, c.a, "queue")
	pool, err := c.a.DB.DB()
	if err != nil {
		t.Fatal(err)
	}
	pool.SetMaxOpenConns(5)
	var ids [2]string
	var claims [2]queuePGPost
	for i, task := range []string{"left", "right"} {
		ids[i] = c.queue(t, task)
		proof := portableTestProof(t)
		c.send(t, "POST", "/automation/my-review-session-grants", c.login, "", map[string]any{"brand_id": c.brand, "application_id": "p4-paired-review", "task_id": task, "code_challenge": reviewProofDigest(proof)}, 200)
		grant := c.send(t, "POST", recoveryRedeem, "", "", recoveryBody(proof), 200)
		claims[i] = queuePGClaim(t, c, grant)
	}
	results := queuePGRace(t, c.a, ids, claims)
	assigned := 0
	for i, response := range results {
		ex := dispatchRead(t, c, ids[i])
		if response["assignment"] == nil {
			if ex.State != "QUEUED" || ex.Fence != 0 || ex.LeaseID != "" || ex.ResourceID != "" {
				t.Fatal("unassigned execution mutated")
			}
			continue
		}
		assigned++
		item, ok := response["assignment"].(map[string]any)
		if !ok || item["execution_id"] != ex.ID || ex.State != "CLAIMED" || ex.Fence != 1 || ex.LeaseID == "" || item["lease_id"] != ex.LeaseID {
			t.Fatal("wrong account lease")
		}
		run := lifecycleRun{startClient: c, id: ex.ID}
		run.assertOwnership(t, ex.ID, "BUSY")
	}
	if assigned != 1 {
		t.Fatal("expected one lease, got", assigned)
	}
}
