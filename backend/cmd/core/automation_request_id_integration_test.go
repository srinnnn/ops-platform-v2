package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/srinnnn/ops-core/internal/core"
	"gorm.io/gorm"
)

type unknownRequest struct {
	path, actor, execution, account string
	body                            map[string]any
}

func seedUnknownRequests(t *testing.T, a *core.App, h http.Handler, copies int) ([]unknownRequest, *atomic.Int32) {
	t.Helper()
	for _, value := range []any{
		&core.Brand{ID: "synthetic-brand", Name: "Synthetic", Status: "ACTIVE", Epoch: 1, Revision: 1},
		&core.Application{ID: "daily", ModuleID: "P1", Name: "Synthetic", Active: true, Actions: []string{"execute"}, Revision: 1},
		&core.BrandApplication{BrandID: "synthetic-brand", ApplicationID: "daily", Active: true, Revision: 1},
	} {
		if err := a.DB.Create(value).Error; err != nil {
			t.Fatal(err)
		}
	}
	var requests []unknownRequest
	postReadIDs := map[string]*atomic.Bool{}
	for n := 0; n < copies; n++ {
		for _, mode := range []string{"claim-before-idem", "claim-after-idem", "renew"} {
			suffix := fmt.Sprintf("%s-%d", mode, n)
			rid := "resource-" + suffix
			eid := "execution-" + suffix
			account := "account-" + suffix
			a.Identity.(*core.SyntheticIdentity).Principals[rid] = core.Principal{Kind: "resource", Subject: rid, ResourceID: rid, ResourceGeneration: 1}
			now := time.Now().UTC().Truncate(time.Microsecond)
			res := core.Resource{ID: rid, OwnerSubject: "synthetic-service", Kind: "SERVER_WORKER", Generation: 1, RuntimeVersion: "1.0.0", Capabilities: []string{"report"}, State: "READY", Revision: 2, LastHeartbeat: &now}
			ex := core.Execution{ID: eid, SourceApplication: "ops-p1-data", EmployeeID: "admin", BrandID: "synthetic-brand", AccountRef: account, Kind: "SERVER_WORKER", State: "QUEUED", Revision: 1, CreatedAt: now, ExpiresAt: now.Add(time.Hour), Envelope: map[string]any{"task_id": "task-" + suffix, "application_id": "daily", "required_worker_version": "1.0.0", "required_runtime_capabilities": []any{"report"}}}
			if err := a.DB.Create(&res).Error; err != nil {
				t.Fatal(err)
			}
			if err := a.DB.Create(&ex).Error; err != nil {
				t.Fatal(err)
			}
			body := map[string]any{"resource_generation": 1, "expected_revision": 2, "idempotency_key": "claim-" + suffix}
			path := "/api/core/v1/automation/resources/" + rid + "/claims"
			w := integrationCall(h, "POST", path, rid, "", body)
			if w.Code != 200 {
				t.Fatalf("seed actual claim: %d %s", w.Code, w.Body.String())
			}
			if err := a.DB.First(&ex, "id = ?", eid).Error; err != nil {
				t.Fatal(err)
			}
			if mode == "claim-after-idem" {
				postReadIDs[eid] = &atomic.Bool{}
			} else {
				if err := a.DB.Model(&core.Execution{}).Where("id = ?", eid).Update("lease_expires_at", now.Add(-time.Minute)).Error; err != nil {
					t.Fatal(err)
				}
			}
			if mode == "renew" {
				path = "/api/core/v1/automation/executions/" + eid + "/lease-renewals"
				body = map[string]any{"resource_id": rid, "resource_generation": 1, "lease_id": ex.LeaseID, "fencing_token": ex.Fence, "expected_revision": ex.Revision, "idempotency_key": "renew-" + suffix}
			}
			requests = append(requests, unknownRequest{path, rid, eid, account, body})
		}
	}
	var injected atomic.Int32
	// Only the post-idem ID read sees expiry. The earlier active-execution read
	// must remain valid, proving the second armClaim callsite is exercised.
	if err := a.DB.Callback().Query().After("gorm:query").Register("synthetic:post-idem-expiry", func(tx *gorm.DB) {
		if ex, ok := tx.Statement.Dest.(*core.Execution); ok && postReadIDs[ex.ID] != nil && !strings.Contains(tx.Statement.SQL.String(), "closure_state") && postReadIDs[ex.ID].CompareAndSwap(false, true) {
			past := time.Now().UTC().Add(-time.Minute)
			ex.LeaseExpiresAt = &past
			injected.Add(1)
		}
	}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = a.DB.Callback().Query().Remove("synthetic:post-idem-expiry") })
	return requests, &injected
}

func assertUnknownRequest(t *testing.T, a *core.App, w *httptest.ResponseRecorder, tc unknownRequest, id string) {
	t.Helper()
	var body struct {
		Error struct {
			Code, Message, Outcome string
			Retryable              bool
		} `json:"error"`
	}
	// Inspect the exact public field spelling and five-field error shape.
	var raw struct {
		Error map[string]any `json:"error"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(w.Body.Bytes(), &raw); err != nil {
		t.Fatal(err)
	}
	if w.Code != 503 || body.Error.Code != "OUTCOME_UNKNOWN" || body.Error.Message != "OUTCOME_UNKNOWN" || body.Error.Outcome != "UNKNOWN" || body.Error.Retryable || raw.Error["request_id"] != id || len(raw.Error) != 5 {
		t.Fatalf("UNKNOWN envelope: %s", w.Body.String())
	}
	var events []core.AuditEvent
	if err := a.DB.Where("action = ? AND actor_id = ?", "automation.expiry", tc.actor).Find(&events).Error; err != nil {
		t.Fatal(err)
	}
	if len(events) != 1 || events[0].Details["execution_id"] != tc.execution || events[0].Details["request_id"] != id || events[0].Status != "partial" {
		t.Fatalf("audit correlation: %+v expected %s", events, id)
	}
	var ex core.Execution
	var res core.Resource
	var lock core.AccountLock
	if err := a.DB.First(&ex, "id = ?", tc.execution).Error; err != nil {
		t.Fatal(err)
	}
	if err := a.DB.First(&res, "id = ?", tc.actor).Error; err != nil {
		t.Fatal(err)
	}
	if err := a.DB.First(&lock, "account_ref = ?", tc.account).Error; err != nil {
		t.Fatal(err)
	}
	if ex.State != "OUTCOME_UNKNOWN" || ex.ErrorCode != "LEASE_EXPIRED" || res.State != "QUARANTINED" || lock.ExecutionID != ex.ID || lock.Fence != ex.Fence {
		t.Fatal("UNKNOWN safety state or lock changed")
	}
}

func TestAutomationUnknownRequestIDIntegration(t *testing.T) {
	a, s, lc := integrationApp(t)
	h := s.handler(a)
	requests, injected := seedUnknownRequests(t, a, h, 1)
	seen := map[string]bool{}
	for _, tc := range requests {
		t.Run(tc.execution, func(t *testing.T) {
			w := integrationCall(h, "POST", tc.path, tc.actor, "", tc.body)
			id := assertIntegratedID(t, lc, w, 503)
			if seen[id] {
				t.Fatal("request ID reused")
			}
			seen[id] = true
			assertUnknownRequest(t, a, w, tc, id)
		})
	}
	if injected.Load() != 1 {
		t.Fatalf("post-idem expiry path count=%d", injected.Load())
	}
}

func TestAutomationUnknownConcurrentRequestIDIntegration(t *testing.T) {
	a, s, lc := integrationApp(t)
	h := s.handler(a)
	requests, injected := seedUnknownRequests(t, a, h, 2)
	type response struct {
		tc unknownRequest
		w  *httptest.ResponseRecorder
	}
	results := make(chan response, len(requests))
	start := make(chan struct{})
	var wg sync.WaitGroup
	for _, tc := range requests {
		wg.Add(1)
		go func(tc unknownRequest) {
			defer wg.Done()
			<-start
			results <- response{tc, integrationCall(h, "POST", tc.path, tc.actor, "", tc.body)}
		}(tc)
	}
	close(start)
	wg.Wait()
	close(results)
	seen := map[string]bool{}
	for result := range results {
		id := assertIntegratedID(t, lc, result.w, 503)
		if seen[id] {
			t.Fatal("concurrent request ID reused")
		}
		seen[id] = true
		assertUnknownRequest(t, a, result.w, result.tc, id)
	}
	if len(seen) != 6 || injected.Load() != 2 {
		t.Fatalf("requests=%d post-idem expiry=%d", len(seen), injected.Load())
	}
}
