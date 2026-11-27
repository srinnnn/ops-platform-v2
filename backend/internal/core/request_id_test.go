package core

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
)

func requestIDCall(t *testing.T, a *App, method, path, actor, clientID string, body any, status int) (*httptest.ResponseRecorder, map[string]any) {
	t.Helper()
	raw, err := json.Marshal(body)
	if err != nil {
		t.Fatal(err)
	}
	r := httptest.NewRequest(method, "/api/core/v1"+path, bytes.NewReader(raw))
	r.Header.Set("X-Synthetic-Identity", actor)
	r.Header.Set("Idempotency-Key", newID())
	r.Header.Set("X-Request-ID", clientID)
	w := httptest.NewRecorder()
	a.ServeHTTP(w, r)
	if w.Code != status {
		t.Fatalf("status %d want %d: %s", w.Code, status, w.Body.String())
	}
	var result map[string]any
	if err = json.Unmarshal(w.Body.Bytes(), &result); err != nil {
		t.Fatal(err)
	}
	if id := w.Header().Get("X-Request-ID"); !validID(id) || id == clientID {
		t.Fatalf("server request ID missing or forged: %q", id)
	}
	return w, result
}

func TestRequestIDBrandAuditUsesServerRequest(t *testing.T) {
	a := testApp(t)
	const forged = "client-chosen-valid-id"
	w, created := requestIDCall(t, a, "POST", "/brands", "admin", forged, map[string]any{"display_name": "Request ID Synthetic", "aliases": []string{"RID Alias"}}, 201)
	bid := created["brand_id"].(string)
	first := w.Header().Get("X-Request-ID")
	var events []AuditEvent
	if err := a.DB.Where("brand_id = ?", bid).Find(&events).Error; err != nil {
		t.Fatal(err)
	}
	if len(events) != 2 {
		t.Fatal("create audit events", events)
	}
	for _, event := range events {
		if event.Details["request_id"] != first {
			t.Fatalf("audit request_id %v differs from server response %s", event.Details["request_id"], first)
		}
	}
	w, _ = requestIDCall(t, a, "PATCH", "/brands/"+bid, "admin", forged, map[string]any{"display_name": "Request ID Updated", "aliases": []string{"RID Updated"}, "expected_revision": 1, "reason": "synthetic"}, 200)
	second := w.Header().Get("X-Request-ID")
	if second == first {
		t.Fatal("different requests shared ID")
	}
	events = nil
	if err := a.DB.Where("brand_id = ? AND action IN ?", bid, []string{"BRAND_UPDATED", "BRAND_ALIAS_UPDATED"}).Find(&events).Error; err != nil {
		t.Fatal(err)
	}
	updated := 0
	for _, event := range events {
		if event.Details["revision"] == float64(2) {
			updated++
			if event.Details["request_id"] != second {
				t.Fatal("patch audit request_id mismatch", event)
			}
		}
	}
	if updated != 2 {
		t.Fatal("missing patch audit events", events)
	}
}

func TestRequestIDErrorEnvelopeMatchesResponse(t *testing.T) {
	a := testApp(t)
	seen := map[string]bool{}
	for _, test := range []struct {
		method, path, actor string
		body                any
		status              int
		code                string
	}{
		{"POST", "/brands", "admin", map[string]any{"display_name": " "}, 422, "VALIDATION_ERROR"},
		{"POST", "/brands", "user", map[string]any{"display_name": "denied"}, 403, "PERMISSION_DENIED"},
		{"GET", "/brands", "missing", nil, 401, "UNAUTHENTICATED"},
	} {
		w, body := requestIDCall(t, a, test.method, test.path, test.actor, "forged-error-id", test.body, test.status)
		id := w.Header().Get("X-Request-ID")
		envelope := body["error"].(map[string]any)
		if len(envelope) != 5 || envelope["request_id"] != id || envelope["code"] != test.code || envelope["message"] != test.code || envelope["retryable"] != false || envelope["outcome"] != "NOT_APPLIED" {
			t.Fatal("error envelope changed or ID mismatch", envelope, id)
		}
		if seen[id] {
			t.Fatal("request ID reused")
		}
		seen[id] = true
	}
}

func TestRequestIDMiddlewareCoversNonBrandAndDefaultRoutes(t *testing.T) {
	a := testApp(t)
	seen := map[string]bool{}
	for _, path := range []string{"/health/live", "/health/ready", "/unregistered"} {
		r := httptest.NewRequest("GET", path, nil)
		r.Header.Set("X-Request-ID", "forged-health-id")
		w := httptest.NewRecorder()
		a.ServeHTTP(w, r)
		id := w.Header().Get("X-Request-ID")
		if !validID(id) || id == "forged-health-id" || seen[id] {
			t.Fatal("invalid or reused server ID", id)
		}
		seen[id] = true
	}
}

func TestRequestIDContextCannotBeOverriddenByResponseHeaders(t *testing.T) {
	a := testApp(t)
	var before, after string
	a.Mux.HandleFunc("GET /request-id-fixture", func(w http.ResponseWriter, r *http.Request) {
		before = serverRequestID(r)
		a.respond(w, Result{Headers: map[string]string{"X-Request-ID": "forged-result-id"}, Body: map[string]any{"ok": true}})
		after = serverRequestID(r)
	})
	r := httptest.NewRequest("GET", "/request-id-fixture", nil)
	r.Header.Set("X-Request-ID", "forged-input-id")
	w := httptest.NewRecorder()
	a.ServeHTTP(w, r)
	if !validID(before) || before != after || before != w.Header().Get("X-Request-ID") || before == "forged-input-id" || before == "forged-result-id" {
		t.Fatal("request-scoped ID was replaced", before, after, w.Header())
	}
}

func TestRequestIDEarlyHAErrorAndDirectErrorHelper(t *testing.T) {
	a := testApp(t)
	a.haCheck = func(context.Context) error { return unknown("DEPENDENCY_UNAVAILABLE") }
	r := httptest.NewRequest("GET", "/health/ready", nil)
	r.Header.Set("X-Request-ID", "forged-ha-id")
	w := httptest.NewRecorder()
	a.ServeHTTP(w, r)
	assert := func(w *httptest.ResponseRecorder) {
		t.Helper()
		var body struct {
			Error struct {
				RequestID string `json:"request_id"`
				Outcome   string `json:"outcome"`
			}
		}
		if e := json.Unmarshal(w.Body.Bytes(), &body); e != nil {
			t.Fatal(e)
		}
		if w.Code != 503 || !validID(body.Error.RequestID) || body.Error.RequestID != w.Header().Get("X-Request-ID") || body.Error.Outcome != "UNKNOWN" {
			t.Fatal(w.Code, w.Body.String(), w.Header())
		}
	}
	assert(w)
	if w.Header().Get("X-Request-ID") == "forged-ha-id" {
		t.Fatal("client controls early HA error ID")
	}
	w = httptest.NewRecorder()
	w.Header().Set("X-Request-ID", "untrusted-existing-response-id")
	a.error(w, unknown("DEPENDENCY_UNAVAILABLE"))
	assert(w)
	if w.Header().Get("X-Request-ID") == "untrusted-existing-response-id" {
		t.Fatal("direct helper trusted preexisting response ID")
	}
}

func TestRequestIDConcurrentBrandRequestsStayIsolated(t *testing.T) {
	a := testApp(t)
	type outcome struct {
		id     string
		status int
		body   []byte
	}
	results := make(chan outcome, 4)
	start := make(chan struct{})
	var wg sync.WaitGroup
	for _, name := range []string{"Concurrent ID A", "Concurrent ID B", "Concurrent ID C", "Concurrent ID D"} {
		wg.Add(1)
		go func(name string) {
			defer wg.Done()
			<-start
			raw, _ := json.Marshal(map[string]any{"display_name": name})
			r := httptest.NewRequest("POST", "/api/core/v1/brands", bytes.NewReader(raw))
			r.Header.Set("X-Synthetic-Identity", "admin")
			r.Header.Set("Idempotency-Key", newID())
			r.Header.Set("X-Request-ID", "same-forged-client-id")
			w := httptest.NewRecorder()
			a.ServeHTTP(w, r)
			results <- outcome{w.Header().Get("X-Request-ID"), w.Code, w.Body.Bytes()}
		}(name)
	}
	close(start)
	wg.Wait()
	close(results)
	seen := map[string]bool{}
	for result := range results {
		if result.status != 201 || !validID(result.id) || result.id == "same-forged-client-id" || seen[result.id] {
			t.Fatal(result.status, result.id, string(result.body))
		}
		seen[result.id] = true
		var body struct {
			BrandID string `json:"brand_id"`
		}
		if e := json.Unmarshal(result.body, &body); e != nil {
			t.Fatal(e)
		}
		var event AuditEvent
		if e := a.DB.Where("brand_id = ? AND action = ?", body.BrandID, "BRAND_CREATED").First(&event).Error; e != nil {
			t.Fatal(e)
		}
		if event.Details["request_id"] != result.id {
			t.Fatal("concurrent request/audit crossed", result.id, event)
		}
	}
}
