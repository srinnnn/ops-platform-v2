//go:build baseplatform

package core

import (
	"bytes"
	"encoding/json"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"
)

type platformTest struct {
	p4RegisteredFixture
	t *testing.T
}

func platformFixture(t *testing.T, actions ...string) platformTest {
	t.Helper()
	f := newP4RegisteredFixture(t, "rapido")
	if len(actions) > 0 {
		seed := testApp(t)
		// Use the management fixture for setup only. Actual calls below go
		// to the enrolled service with a non-synthetic session identity.
		admin, err := NewApp(seed.Config, f.a.DB, &MemoryVault{}, seed.Identity)
		if err != nil {
			t.Fatal(err)
		}
		mgWrite(t, admin, "POST", "/applications", map[string]any{"application_id": rapidoPromotionApp, "module_id": "P3", "name": "Synthetic promotions", "actions": []string{"view", "execute"}}, 201)
		mgWrite(t, admin, "PUT", "/brands/"+f.brand+"/applications/"+rapidoPromotionApp, map[string]any{"module_id": "P3", "enabled": true, "expected_revision": 0, "reason": "fixture"}, 200)
		mgWrite(t, admin, "PUT", "/employees/user/brands/"+f.brand+"/modules/P3", map[string]any{"active": true, "expected_revision": 0, "expected_brand_epoch": 1, "reason": "fixture"}, 200)
		var owner Employee
		if err := f.a.DB.Take(&owner, "id = ?", "user").Error; err != nil {
			t.Fatal(err)
		}
		mgWrite(t, admin, "POST", "/employees/user/grants", map[string]any{"brand_id": f.brand, "module_id": "P3", "application_id": rapidoPromotionApp, "actions": actions, "expected_revision": owner.Revision, "reason": "fixture"}, 201)
	}
	return platformTest{f, t}
}

func (p platformTest) path(op string) string {
	return strings.TrimSuffix(p.workspacePath(), "tasks") + "rapido-promotions/" + op
}

func (p platformTest) request(op string, status int, fields ...any) map[string]any {
	p.t.Helper()
	body := map[string]any{"employee_id": "user"}
	for i := 0; i < len(fields); i += 2 {
		body[fields[i].(string)] = fields[i+1]
	}
	return p.send(p.t, "POST", p.path(op), "", p.workspace, body, status)
}

func (p platformTest) claim(task any) any {
	p.t.Helper()
	return p.request("claim", 200, "task_id", task)["task"].(map[string]any)["claim_id"]
}

func (p platformTest) catalog(module string) {
	p.t.Helper()
	id := p.request("catalog", 200, "module", module)["task_id"]
	claim := p.claim(id)
	result := map[string]any{"activities": []any{map[string]any{"rule_id": "57", "name": "summer", "kind": "AMOUNT_OFF"}}}
	p.request("complete", 200, "task_id", id, "claim_id", claim, "payload", result)
	if p.request("stored", 200, "module", module)["result"] == nil {
		p.t.Fatal("lost directory")
	}
}

func (p platformTest) preview(hash string) {
	p.t.Helper()
	ticket := p.request("open", 200, "rule_id", "57")["ticket"]
	payload := map[string]any{"record": map[string]any{"rule_id": "57", "coverage": "RAPIDO", "name": "summer", "kind": "AMOUNT_OFF"}}
	p.request("preview", 200, "rule_id", "57", "ticket", ticket, "standard_sha256", hash, "payload", payload)
}

func TestRapidoPlatformServiceAndEmployeeBoundaries(t *testing.T) {
	p := platformFixture(t, "view")
	p.send(t, "POST", p.path("stored"), p.login, "", nil, 401)
	p.send(t, "POST", p.path("stored"), "", p.workload, nil, 401)
	p.request("stored", 404, "employee_id", "admin", "module", "P4")
	p.request("stored", 422, "module", "P4", "brand_id", "other")
	p.request("stored", 422, "module", "P3", "shop_id", "other")
	p.request("current", 200, "rule_id", "57")
	p.request("stored", 200, "module", "P3")
	p.request("catalog", 403, "module", "P3")
	p.request("open", 403, "rule_id", "57")
	p.request("confirm", 403, "rule_id", "57")
	p.catalog("P4")
	id := p.request("capture", 200, "rule_id", "57")["task_id"]
	p.request("claim", 404, "employee_id", "admin", "task_id", id)
	claim := p.claim(id)
	p.request("claim", 409, "task_id", id)
	p.request("fail", 409, "task_id", id, "claim_id", newID(), "reason", "LOGIN")
	if err := p.a.DB.Model(&Grant{}).Where("employee_id = ? AND application_id = ?", "user", p.app).Update("status", "REVOKED").Error; err != nil {
		t.Fatal(err)
	}
	p.request("task", 403, "task_id", id)
	p.request("complete", 403, "task_id", id, "claim_id", claim, "payload", map[string]any{"rule_id": "57", "task_id": id})
	p.request("reports", 403, "rule_id", "57")
	p.request("current", 200, "rule_id", "57")
}

func TestRapidoPlatformHistoryAndCaptureFence(t *testing.T) {
	p := platformFixture(t, "view", "execute")
	p.catalog("P3")
	p.catalog("P4")
	first, second := textHash("one"), textHash("two")
	id := p.request("capture", 200, "rule_id", "57")["task_id"]
	lease := p.claim(id)
	p.preview(first)
	p.preview(second)
	p.request("confirm", 409, "rule_id", "57", "version", 1, "standard_sha256", first)
	original := p.request("confirm", 200, "rule_id", "57", "version", 1, "standard_sha256", second)["current"]
	duplicate := p.request("confirm", 200, "rule_id", "57", "version", 1, "standard_sha256", second)["current"]
	if !reflect.DeepEqual(original, duplicate) {
		t.Fatal("double confirmation created another version")
	}
	p.request("complete", 409, "task_id", id, "claim_id", lease, "payload", map[string]any{"rule_id": "57", "task_id": id})
	if p.request("current", 200, "rule_id", "58")["current"] != nil {
		t.Fatal("leaked another scope")
	}
	id = p.request("capture", 200, "rule_id", "57")["task_id"]
	lease = p.claim(id)
	if p.request("task", 200, "task_id", id)["standard"] != nil {
		t.Fatal("status leaked the standard")
	}
	if !reflect.DeepEqual(p.request("task", 200, "task_id", id, "claim_id", lease)["standard"], original) {
		t.Fatal("claim did not bind version")
	}
	report := map[string]any{"task_id": id, "rule_id": "57", "comparison": map[string]any{"record": map[string]any{"version": 1}}}
	p.request("complete", 200, "task_id", id, "claim_id", lease, "payload", report)
	p.request("complete", 409, "task_id", id, "claim_id", lease, "payload", report)
	next := p.request("capture", 200, "rule_id", "57")["task_id"]
	lease = p.claim(next)
	p.preview(first)
	p.request("confirm", 200, "rule_id", "57", "version", 2, "standard_sha256", first)
	p.request("complete", 409, "task_id", next, "claim_id", lease, "payload", report)
	p.request("task", 409, "task_id", next)
	p.request("confirm", 409, "rule_id", "57", "version", 1, "standard_sha256", second)
	history := p.request("history", 200, "rule_id", "57")["items"].([]any)
	if len(history) != 2 || history[0].(map[string]any)["version"] != float64(2) ||
		history[1].(map[string]any)["payload"] != nil ||
		!reflect.DeepEqual(original, p.request("current", 200, "rule_id", "57", "version", 1)["current"]) {
		t.Fatal("history changed")
	}
	reports := p.request("reports", 200, "rule_id", "57")["reports"].([]any)
	if len(reports) != 1 || !reflect.DeepEqual(reports[0], p.request("task", 200, "task_id", id)["result"]) {
		t.Fatal("report history changed")
	}
	var n int64
	if err := p.a.DB.Model(&AuditEvent{}).Where("actor_id = ? AND action = ?", "user", "p3.rapido.promotion.confirm").Count(&n).Error; err != nil || n != 2 {
		t.Fatal("missing or duplicate confirmation audit")
	}
	if err := p.a.DB.Model(&AuditEvent{}).Where("actor_id = ? AND action = ?", "user", "p4.rapido.promotion.complete").Count(&n).Error; err != nil || n != 2 {
		t.Fatal("unverified capture recorded")
	}
}

func TestRapidoPlatformClaimAndConfirmConcurrency(t *testing.T) {
	p := platformFixture(t, "view", "execute")
	parallel := func(op string, fields map[string]any) []int {
		fields["employee_id"] = "user"
		data := mustJSON(fields)
		done := make(chan int, 2)
		for range 2 {
			go func() {
				req := httptest.NewRequest("POST", "/api/core/v1"+p.path(op), bytes.NewReader(data))
				req.Header.Set("Authorization", "Bearer "+p.workspace)
				w := httptest.NewRecorder()
				p.a.ServeHTTP(w, req)
				done <- w.Code
			}()
		}
		return []int{<-done, <-done}
	}
	id := p.request("catalog", 200, "module", "P3")["task_id"]
	statuses := parallel("claim", map[string]any{"task_id": id})
	if !(statuses[0] == 200 && statuses[1] == 409 || statuses[0] == 409 && statuses[1] == 200) {
		t.Fatalf("expected one accepted, one conflict, got %v", statuses)
	}
	p.catalog("P3")
	p.request("task", 409, "task_id", id)
	hash := textHash("one")
	p.preview(hash)
	statuses = parallel("confirm", map[string]any{"rule_id": "57", "version": 1, "standard_sha256": hash})
	if statuses[0] != 200 || statuses[1] != 200 || len(p.request("history", 200, "rule_id", "57")["items"].([]any)) != 1 {
		t.Fatalf("double confirmation %v", statuses)
	}
}

func TestRapidoPlatformExpiredAndFailedTasks(t *testing.T) {
	p := platformFixture(t)
	p.request("current", 403, "rule_id", "57")
	id := p.request("catalog", 200, "module", "P4")["task_id"]
	claim := p.claim(id)
	p.request("fail", 200, "task_id", id, "claim_id", claim, "reason", "LOGIN")
	if p.request("task", 200, "task_id", id)["task"].(map[string]any)["reason"] != "LOGIN" {
		t.Fatal("missing failure")
	}
	id = p.request("catalog", 200, "module", "P4")["task_id"]
	var row serviceTaskWorkspace
	if err := p.a.DB.Take(&row, "task_id = ?", id).Error; err != nil {
		t.Fatal(err)
	}
	var task promotionReader
	if err := readPromotionRow(row, &task); err != nil {
		t.Fatal(err)
	}
	task.Deadline = now().Add(-time.Minute)
	store := promotionStore{db: p.a.DB, user: Principal{Kind: "employee", EmployeeID: "user"}}
	if err := store.save(row, task, json.RawMessage(row.Payload)); err != nil {
		t.Fatal(err)
	}
	p.request("claim", 409, "task_id", id)
	p.request("task", 409, "task_id", id)
}
