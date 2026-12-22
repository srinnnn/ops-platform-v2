package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/srinnnn/ops-core/internal/core"
	"github.com/srinnnn/ops-core/internal/logging"
)

func commandLogConfig(t *testing.T) logging.Config {
	t.Helper()
	root := t.TempDir()
	return logging.Config{LocalOnly: true, Root: filepath.Join(root, "active"), Env: "sit", ProjectName: "synthetic", AppName: "corefixture", ArchiveDir: filepath.Join(root, "archives"), Timezone: "UTC", MaxBytes: 65536, IncludeEvent: true, IncludeRequestID: true}
}

func TestLoggingStartupFailurePreservesSafeCodes(t *testing.T) {
	for _, code := range []string{"LOGGING_WRITE_FAILED", "LOGGING_SYNC_FAILED", "LOGGING_CLOSE_FAILED", "LOGGING_ROTATION_FAILED"} {
		if got := stderrCode(loggingStartupFailure(errors.New(code))); got != code {
			t.Fatalf("expected %q, got %q", code, got)
		}
	}
	if got := stderrCode(loggingStartupFailure(errors.New("synthetic-private-path"))); got != "LOGGING_STARTUP_FAILED" {
		t.Fatalf("unexpected startup code %q", got)
	}
}

func TestHTTPApplicationLogsPreserveResponseAndOmitSensitiveInput(t *testing.T) {
	c := commandLogConfig(t)
	l, err := logging.New(c)
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	var stderr bytes.Buffer
	s := &serviceLogs{logger: l, stderr: &stderr}
	for _, status := range []int{200, 403, 503} {
		r := httptest.NewRequest("POST", "http://example.invalid/path/synthetic-secret?code=synthetic-secret", strings.NewReader("synthetic-secret"))
		r.Header.Set("Authorization", "Bearer synthetic-secret")
		r.Header.Set("Cookie", "synthetic-secret")
		r.Header.Set("X-Request-ID", "synthetic-secret")
		w := httptest.NewRecorder()
		s.handler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("X-Request-ID", strings.Repeat("a", 32))
			w.WriteHeader(status)
			_, _ = w.Write([]byte("response-unchanged"))
		})).ServeHTTP(w, r)
		if w.Code != status || w.Body.String() != "response-unchanged" {
			t.Fatal(w)
		}
	}
	_, _ = s.Write([]byte("panic with Cookie and synthetic-secret driver password"))
	for _, level := range []string{"info", "warn", "error"} {
		raw, err := os.ReadFile(filepath.Join(c.Directory(), level+".log"))
		if err != nil {
			t.Fatal(err)
		}
		if bytes.Contains(raw, []byte("synthetic-secret")) || bytes.Contains(raw, []byte("Bearer")) || bytes.Contains(raw, []byte("Cookie")) {
			t.Fatal("request content entered logs")
		}
		for _, line := range bytes.Split(bytes.TrimSpace(raw), []byte("\n")) {
			var obj map[string]any
			if json.Unmarshal(line, &obj) != nil {
				t.Fatal("invalid JSON")
			}
		}
	}
	if stderr.Len() != 0 {
		t.Fatal("unexpected logging failure")
	}
}

func TestLoggingFailurePreservesCommittedResponseAndRequestsShutdown(t *testing.T) {
	c := commandLogConfig(t)
	l, err := logging.New(c)
	if err != nil {
		t.Fatal(err)
	}
	if l.Close() != nil {
		t.Fatal("close")
	}
	var stderr bytes.Buffer
	stops := 0
	s := &serviceLogs{logger: l, stderr: &stderr, failed: func() { stops++ }}
	for range 2 {
		w := httptest.NewRecorder()
		s.handler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(201); _, _ = w.Write([]byte("committed")) })).ServeHTTP(w, httptest.NewRequest("POST", "/", nil))
		if w.Code != 201 || w.Body.String() != "committed" {
			t.Fatal("changed business outcome")
		}
	}
	if stops != 1 || !s.unavailable.Load() || stderr.String() != "APPLICATION_LOGGING_FAILED\n" {
		t.Fatal(stops, stderr.String())
	}
}

func TestCoreHealthAndRefusalAreLoggedWithoutChangingEnvelope(t *testing.T) {
	c := commandLogConfig(t)
	l, err := logging.New(c)
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	cfg := core.Config{Mode: "test", DatabaseDriver: "sqlite", DatabaseDSN: filepath.Join(t.TempDir(), "core.db"), Logging: &c}
	db, err := core.OpenDB(cfg, &core.MemoryVault{})
	if err != nil {
		t.Fatal(err)
	}
	pool, _ := db.DB()
	defer pool.Close()
	if err = core.Migrate(db); err != nil {
		t.Fatal(err)
	}
	a, err := core.NewApp(cfg, db, &core.MemoryVault{}, &core.SyntheticIdentity{Principals: map[string]core.Principal{"service": {Kind: "service", Subject: "synthetic-service"}}})
	if err != nil {
		t.Fatal(err)
	}
	var stderr bytes.Buffer
	s := &serviceLogs{logger: l, stderr: &stderr}
	seenIDs := map[string]bool{}
	for _, tc := range []struct {
		path        string
		status      int
		actor, code string
		closeDB     bool
	}{
		{path: "/health/live", status: 200},
		{path: "/health/ready", status: 200},
		{path: "/customize_health", status: 200},
		{path: "/api/core/v1/employees", status: 401, code: "UNAUTHENTICATED"},
		{path: "/api/core/v1/employees", status: 403, actor: "service", code: "PERMISSION_DENIED"},
		{path: "/health/ready", status: 503, code: "DEPENDENCY_UNAVAILABLE", closeDB: true},
		{path: "/customize_health", status: 503, code: "DEPENDENCY_UNAVAILABLE"},
	} {
		path, status := tc.path, tc.status
		if tc.closeDB {
			if err := pool.Close(); err != nil {
				t.Fatal(err)
			}
		}
		w := httptest.NewRecorder()
		r := httptest.NewRequest("GET", path, nil)
		forged := strings.Repeat("b", 32)
		r.Header.Set("X-Request-ID", forged)
		r.Header.Set("X-Synthetic-Identity", tc.actor)
		s.handler(a).ServeHTTP(w, r)
		if w.Code != status {
			t.Fatal(path, w.Code)
		}
		id := w.Result().Header.Get("X-Request-ID")
		if len(id) != 32 || id == forged || seenIDs[id] {
			t.Fatalf("invalid, client-controlled or reused request ID: %q", id)
		}
		seenIDs[id] = true
		level := "info"
		if status >= 500 {
			level = "error"
		} else if status >= 400 {
			level = "warn"
		}
		raw, err := os.ReadFile(filepath.Join(c.Directory(), level+".log"))
		if err != nil {
			t.Fatal(err)
		}
		lines := bytes.Split(bytes.TrimSpace(raw), []byte("\n"))
		var entry struct {
			RequestID string `json:"request_id"`
		}
		if err := json.Unmarshal(lines[len(lines)-1], &entry); err != nil || entry.RequestID != id {
			t.Fatalf("log/header request IDs differ: %q / %q (%v)", entry.RequestID, id, err)
		}
		if status >= 400 {
			var out map[string]any
			if json.Unmarshal(w.Body.Bytes(), &out) != nil {
				t.Fatal("envelope")
			}
			e := out["error"].(map[string]any)
			if e["request_id"] != id {
				t.Fatalf("envelope/header request IDs differ: %v / %q", e["request_id"], id)
			}
			if e["code"] != tc.code || e["outcome"] != "NOT_APPLIED" || e["retryable"] != false {
				t.Fatal(out)
			}
		}
	}
	for _, f := range []string{"info.log", "warn.log"} {
		b, err := os.ReadFile(filepath.Join(c.Directory(), f))
		if err != nil || len(b) == 0 {
			t.Fatal(f, err)
		}
	}
}

func TestProductionServeRequiresLoggingBeforeAnyDatabaseAccess(t *testing.T) {
	if err := serve(core.Config{Mode: "production"}, "127.0.0.1:0", false); err == nil || stderrCode(err) != "LOGGING_CONFIGURATION_REQUIRED" {
		t.Fatal(err)
	}
	if err := serve(core.Config{Mode: "test"}, "0.0.0.0:8000", false); err == nil || err.Error() != "APPROVED_LOOPBACK_LISTENER_REQUIRED" {
		t.Fatal(err)
	}
	c := commandLogConfig(t)
	if err := serve(core.Config{Mode: "production", Logging: &c}, "127.0.0.1:0", false); err == nil || stderrCode(err) != "LOGGING_CONFIGURATION_INVALID" {
		t.Fatal(err)
	}
	if _, err := os.Stat(c.Directory()); !os.IsNotExist(err) {
		t.Fatal("local logs created before production config refusal")
	}
}

func TestRunRejectsInvalidFlagsWithoutEchoingValues(t *testing.T) {
	if err := run([]string{"-invalid=synthetic-secret"}); err == nil || strings.Contains(err.Error(), "synthetic-secret") {
		t.Fatal("unsafe command error")
	}
}

func TestServeLoopbackLifecycleAndLogLockRelease(t *testing.T) {
	c := commandLogConfig(t)
	cfg := core.Config{Mode: "test", DatabaseDriver: "sqlite", DatabaseDSN: filepath.Join(t.TempDir(), "core.db"), Logging: &c}
	db, err := core.OpenDB(cfg, &core.MemoryVault{})
	if err != nil {
		t.Fatal(err)
	}
	if err = core.Migrate(db); err != nil {
		t.Fatal(err)
	}
	pool, _ := db.DB()
	_ = pool.Close()
	probe, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := probe.Addr().String()
	_ = probe.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- serveContext(cfg, addr, false, ctx) }()
	defer func() { cancel() }()
	client := &http.Client{Transport: &http.Transport{Proxy: nil}, Timeout: 300 * time.Millisecond}
	defer client.CloseIdleConnections()
	ready := false
	for i := 0; i < 100; i++ {
		resp, err := client.Get("http://" + addr + "/health/ready")
		if err == nil {
			_ = resp.Body.Close()
			if resp.StatusCode == 200 {
				ready = true
				break
			}
		}
		select {
		case err := <-done:
			t.Fatal("serve exited before ready", err)
		default:
		}
		time.Sleep(20 * time.Millisecond)
	}
	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(12 * time.Second):
		t.Fatal("serve did not stop")
	}
	if !ready {
		t.Fatal("loopback readiness never reached")
	}
	l, err := logging.New(c)
	if err != nil {
		t.Fatal("log lock not released", err)
	}
	_ = l.Close()
	b, err := os.ReadFile(filepath.Join(c.Directory(), "info.log"))
	if err != nil {
		t.Fatal(err)
	}
	for _, event := range []string{`"event":"started"`, `"event":"stopped"`, `"event":"request_completed"`} {
		if !bytes.Contains(b, []byte(event)) {
			t.Fatal("missing lifecycle event", event)
		}
	}
}

func TestServeBindFailureDoesNotLogStarted(t *testing.T) {
	c := commandLogConfig(t)
	cfg := core.Config{Mode: "test", DatabaseDriver: "sqlite", DatabaseDSN: filepath.Join(t.TempDir(), "core.db"), Logging: &c}
	db, err := core.OpenDB(cfg, &core.MemoryVault{})
	if err != nil {
		t.Fatal(err)
	}
	if err = core.Migrate(db); err != nil {
		t.Fatal(err)
	}
	pool, _ := db.DB()
	_ = pool.Close()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	if err = serveContext(cfg, listener.Addr().String(), false, context.Background()); err == nil || stderrCode(err) != "LISTEN_FAILED" {
		t.Fatal(err)
	}
	b, err := os.ReadFile(filepath.Join(c.Directory(), "info.log"))
	if err != nil || bytes.Contains(b, []byte(`"event":"started"`)) {
		t.Fatal("logged started before bind", err)
	}
	b, err = os.ReadFile(filepath.Join(c.Directory(), "error.log"))
	if err != nil || !bytes.Contains(b, []byte(`"event":"startup_failed"`)) {
		t.Fatal("missing safe startup failure", err)
	}
}

type partialHTTPWriter struct{ *httptest.ResponseRecorder }

func (w partialHTTPWriter) Write(p []byte) (int, error) {
	n, _ := w.ResponseRecorder.Write(p[:2])
	return n, io.ErrShortWrite
}

func TestHTTPObservationResponseBoundaries(t *testing.T) {
	cases := []struct {
		name          string
		handle        http.HandlerFunc
		short         bool
		level, event  string
		status, bytes int
	}{
		{"empty", func(http.ResponseWriter, *http.Request) {}, false, "info", "request_completed", 200, 0},
		{"flush", func(w http.ResponseWriter, _ *http.Request) {
			w.(http.Flusher).Flush()
			w.WriteHeader(503)
			_, _ = w.Write([]byte("abc"))
		}, false, "info", "request_completed", 200, 3},
		{"short", func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(206)
			n, err := w.Write([]byte("abcd"))
			if n != 2 || err != io.ErrShortWrite {
				t.Fatal(n, err)
			}
		}, true, "warn", "operation_failed", 206, 2},
		{"canceled", func(http.ResponseWriter, *http.Request) {}, false, "warn", "operation_failed", 0, 0},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			c := commandLogConfig(t)
			l, err := logging.New(c)
			if err != nil {
				t.Fatal(err)
			}
			defer l.Close()
			r := httptest.NewRequest("GET", "/private?q=secret", nil)
			if tc.name == "canceled" {
				ctx, cancel := context.WithCancel(r.Context())
				cancel()
				r = r.WithContext(ctx)
			}
			rec := httptest.NewRecorder()
			var writer http.ResponseWriter = rec
			if tc.short {
				writer = partialHTTPWriter{rec}
			}
			(&serviceLogs{logger: l}).handler(tc.handle).ServeHTTP(writer, r)
			raw, err := os.ReadFile(filepath.Join(c.Directory(), tc.level+".log"))
			if err != nil {
				t.Fatal(err)
			}
			var row struct {
				Event    string
				Method   string
				Status   int  `json:"status_code"`
				Bytes    *int `json:"response_bytes"`
				Duration *int `json:"duration_ms"`
			}
			if err := json.Unmarshal(raw, &row); err != nil {
				t.Fatal(err)
			}
			if row.Event != tc.event || row.Method != "GET" || row.Status != tc.status || row.Bytes == nil || *row.Bytes != tc.bytes || row.Duration == nil || *row.Duration < 0 {
				t.Fatal(string(raw))
			}
			if tc.name == "flush" && (!rec.Flushed || rec.Code != 200 || rec.Body.String() != "abc") {
				t.Fatal(rec)
			}
		})
	}
}
func TestHTTPObservationRouteAndPanic(t *testing.T) {
	a, s, c := integrationApp(t)
	a.Mux.HandleFunc("GET /fixture/{key}", func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(204) })
	for _, tc := range []struct{ method, path, level, want string }{
		{"GET", "/fixture/employee-secret?q=credential-secret", "info", "/fixture/{key}"},
		{"GET", "/missing-employee-secret", "warn", ""},
		{"SECRET-METHOD", "/fixture/employee-secret", "warn", ""},
	} {
		s.handler(a).ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(tc.method, tc.path, nil))
		data, err := os.ReadFile(filepath.Join(c.Directory(), tc.level+".log"))
		if err != nil {
			t.Fatal(err)
		}
		lines := bytes.Split(bytes.TrimSpace(data), []byte("\n"))
		var row struct {
			Route  string `json:"route_template"`
			Method string
			ID     string `json:"request_id"`
		}
		if json.Unmarshal(lines[len(lines)-1], &row) != nil || row.Route != tc.want || len(row.ID) != 32 || bytes.Contains(data, []byte("secret")) || bytes.Contains(data, []byte("SECRET-METHOD")) {
			t.Fatal(string(data))
		}
		if tc.method == "SECRET-METHOD" && row.Method != "OTHER" {
			t.Fatal(row.Method)
		}
	}
	info := filepath.Join(c.Directory(), "info.log")
	before, _ := os.ReadFile(info)
	func() {
		defer func() {
			if recover() != "synthetic-panic" {
				t.Fatal("panic changed")
			}
		}()
		s.handler(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { panic("synthetic-panic") })).ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("GET", "/", nil))
	}()
	after, _ := os.ReadFile(info)
	if !bytes.Equal(before, after) {
		t.Fatal("panic logged as success")
	}
}
func TestHTTPObservationInformationalResponse(t *testing.T) {
	c := commandLogConfig(t)
	l, err := logging.New(c)
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	server := httptest.NewServer((&serviceLogs{logger: l}).handler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusEarlyHints)
		w.WriteHeader(http.StatusAccepted)
		_, _ = w.Write([]byte("done"))
	})))
	defer server.Close()
	res, err := server.Client().Get(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	body, err := io.ReadAll(res.Body)
	if res.StatusCode != 202 || err != nil || string(body) != "done" {
		t.Fatal(res.StatusCode, err)
	}
	raw, err := os.ReadFile(filepath.Join(c.Directory(), "info.log"))
	if err != nil {
		t.Fatal(err)
	}
	var row struct {
		Status int `json:"status_code"`
		Bytes  int `json:"response_bytes"`
	}
	if json.Unmarshal(raw, &row) != nil || row.Status != 202 || row.Bytes != 4 {
		t.Fatal(string(raw))
	}
}
func TestHTTPObservationContentLengthFailure(t *testing.T) {
	app, logs, config := integrationApp(t)
	outcomes := make(chan int, 1)
	logs.observeHTTP = func(status int, _ time.Duration, _ time.Time) { outcomes <- status }
	app.Mux.HandleFunc("GET /api/core/v1/test/content-length", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Length", "0")
		n, err := w.Write([]byte("x"))
		if n != 0 || err != http.ErrContentLength {
			t.Errorf("Write returned (%d, %v)", n, err)
		}
	})
	server := httptest.NewServer(logs.handler(app))
	defer server.Close()
	response, err := server.Client().Get(server.URL + "/api/core/v1/test/content-length")
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	body, err := io.ReadAll(response.Body)
	if err != nil || len(body) != 0 || response.StatusCode != http.StatusOK {
		t.Fatalf("wire status=%d bytes=%d err=%v", response.StatusCode, len(body), err)
	}
	select {
	case status := <-outcomes:
		if status != response.StatusCode {
			t.Fatalf("incomplete HTTP 200 counted as %d", status)
		}
	default:
		t.Fatal("no observation for short response")
	}
	data, err := os.ReadFile(filepath.Join(config.Directory(), "warn.log"))
	if err != nil {
		t.Fatal(err)
	}
	var row struct {
		Event  string
		Status int  `json:"status_code"`
		Bytes  *int `json:"response_bytes"`
	}
	if err := json.Unmarshal(data, &row); err != nil {
		t.Fatal(err)
	}
	if row.Status != response.StatusCode || row.Event != "operation_failed" || row.Bytes == nil || *row.Bytes != len(body) {
		t.Fatalf("HTTP %d, log %s", response.StatusCode, data)
	}
}
func TestSelfMetricsScopeAndInterruptedHTTP(t *testing.T) {
	for _, tc := range []struct {
		path             string
		code             int
		canceled, panics bool
		outcomes         []int
	}{
		{path: "/api/core/v1/ok", outcomes: []int{200}},
		{path: "/api/core/v1/unknown", code: 404, outcomes: []int{404}},
		{path: "/api/core/v1/cancel", canceled: true, outcomes: []int{0}},
		{path: "/api/core/v1/cancel-after-write", code: 200, canceled: true, outcomes: []int{200}},
		{path: "/api/core/v1/panic", panics: true, outcomes: []int{0}},
		{path: "/api/core/v1/panic-after-write", code: 200, panics: true, outcomes: []int{200}},
		{path: "/health/live?next=/api/core/v1/query"},
		{path: "/customize_health"},
		{path: "/assets/logo.svg"},
		{path: "/api/core/v10/task"},
	} {
		t.Run(tc.path, func(t *testing.T) {
			start := time.Now()
			var outcomes []int
			logs := serviceLogs{observeHTTP: func(status int, elapsed time.Duration, completed time.Time) {
				if elapsed < 0 || completed.Before(start) || completed.After(time.Now()) {
					t.Fatal("invalid observation time")
				}
				outcomes = append(outcomes, status)
			}}
			r := httptest.NewRequest("GET", tc.path, nil)
			ctx, cancel := context.WithCancel(r.Context())
			defer cancel()
			handler := logs.handler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if tc.code != 0 {
					w.WriteHeader(tc.code)
				}
				if tc.canceled {
					cancel()
				}
				if tc.panics {
					panic("test-panic")
				}
			}))
			var caught any
			func() {
				defer func() { caught = recover() }()
				handler.ServeHTTP(httptest.NewRecorder(), r.WithContext(ctx))
			}()
			if (tc.panics && caught != "test-panic") || (!tc.panics && caught != nil) {
				t.Fatalf("unexpected panic %v", caught)
			}
			if !slices.Equal(outcomes, tc.outcomes) {
				t.Fatalf("outcomes %v, want %v", outcomes, tc.outcomes)
			}
		})
	}
}
func TestSelfMetricsUnmatchedCoreRoute(t *testing.T) {
	app, logs, _ := integrationApp(t)
	var outcomes []int
	logs.observeHTTP = func(status int, _ time.Duration, _ time.Time) { outcomes = append(outcomes, status) }
	w := httptest.NewRecorder()
	logs.handler(app).ServeHTTP(w, httptest.NewRequest("GET", "/api/core/v1/no-such-test-route", nil))
	if w.Code != http.StatusNotFound || !slices.Equal(outcomes, []int{http.StatusNotFound}) {
		t.Fatalf("response %d, outcomes %v", w.Code, outcomes)
	}
}
