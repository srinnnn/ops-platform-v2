package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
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
