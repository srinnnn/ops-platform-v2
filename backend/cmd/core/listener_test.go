package main

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"testing"
	"time"

	"github.com/srinnnn/ops-core/internal/core"
)

func TestRunContainerListenerFlag(t *testing.T) {
	// No credentials or reachable database: accepted arguments must reach the
	// existing production logging gate before attempting any dependency access.
	body, err := json.Marshal(core.Config{Mode: "production", DatabaseDriver: "mysql", DatabaseDSN: "fixture@tcp(example.invalid:3306)/listener_test"})
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "config.json")
	if err := os.WriteFile(path, body, 0600); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name, code string
		args       []string
	}{
		{"default", "LOGGING_CONFIGURATION_REQUIRED", nil},
		{"without-opt-in", "APPROVED_LOOPBACK_LISTENER_REQUIRED", []string{"-listen", "0.0.0.0:8000"}},
		{"container-cmd", "LOGGING_CONFIGURATION_REQUIRED", []string{"-listen", "0.0.0.0:8000", "-allow-non-loopback"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if err := run(append([]string{"-config", path}, tc.args...)); err == nil || err.Error() != tc.code {
				t.Fatal(err)
			}
		})
	}
}

func TestListenerPolicy(t *testing.T) {
	for _, tc := range []struct {
		name, address, mode, want, code string
		allow, local                    bool
	}{
		{name: "default", address: "127.0.0.1:8000", mode: "test", want: "127.0.0.1:8000"},
		{name: "localhost", address: "localhost:0", mode: "test", want: "127.0.0.1:0"},
		{name: "ipv6-loopback", address: "[::1]:8000", mode: "local", want: "[::1]:8000"},
		{name: "mapped-loopback", address: "[::ffff:127.0.0.1]:8000", want: "127.0.0.1:8000"},
		{name: "default-rejects-wildcard", address: "0.0.0.0:8000", mode: "production", code: "APPROVED_LOOPBACK_LISTENER_REQUIRED"},
		{name: "default-rejects-ipv6", address: "[::]:8000", mode: "production", code: "APPROVED_LOOPBACK_LISTENER_REQUIRED"},
		{name: "default-rejects-pod", address: "10.2.3.4:8000", mode: "production", code: "APPROVED_LOOPBACK_LISTENER_REQUIRED"},
		{name: "pod-ipv4", address: "0.0.0.0:8000", mode: "production", allow: true, want: "0.0.0.0:8000"},
		{name: "pod-ipv6", address: "[::]:8000", mode: "production", allow: true, want: "[::]:8000"},
		{name: "single-node", address: "10.2.3.4:8080", mode: "local", allow: true, want: "10.2.3.4:8080"},
		{name: "test-mode", address: "0.0.0.0:8000", mode: "test", allow: true, code: "NON_LOOPBACK_REQUIRES_RUNTIME_CONFIGURATION"},
		{name: "local-adapter", address: "0.0.0.0:8000", mode: "local", allow: true, local: true, code: "NON_LOOPBACK_REQUIRES_RUNTIME_CONFIGURATION"},
		{name: "production-local-adapter", address: "0.0.0.0:8000", mode: "production", allow: true, local: true, code: "NON_LOOPBACK_REQUIRES_RUNTIME_CONFIGURATION"},
		{name: "unknown-mode", address: "0.0.0.0:8000", mode: "sit", allow: true, code: "NON_LOOPBACK_REQUIRES_RUNTIME_CONFIGURATION"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := validatedListenAddress(core.Config{Mode: tc.mode, EnableLocal: tc.local}, tc.address, tc.allow)
			if tc.code != "" {
				if err == nil || err.Error() != tc.code || got != "" {
					t.Fatalf("got %q %v", got, err)
				}
			} else if err != nil || got != tc.want {
				t.Fatalf("got %q %v", got, err)
			}
		})
	}
}

func TestListenerRejectsInvalidAddressesBeforeDependencies(t *testing.T) {
	for _, address := range []string{"", ":8000", "*:8000", "example.invalid:8000", "localhost.invalid:8000", "127.0.0.1", "127.0.0.1:", "127.0.0.1:http", "127.0.0.1:-1", "127.0.0.1:+80", "127.0.0.1:65536", "127.0.0.1:80\n", "http://127.0.0.1:8000", "[::1%lo]:8000", "224.0.0.1:8000", "169.254.1.1:8000", "255.255.255.255:8000", "[ff02::1]:8000", "0.0.0.0:0"} {
		t.Run(address, func(t *testing.T) {
			err := serveContext(core.Config{Mode: "production"}, address, true, context.Background())
			if err == nil || err.Error() != "LISTEN_ADDRESS_INVALID" {
				t.Fatal(err)
			}
		})
	}
	// A permitted bind still must pass the existing production startup gates.
	if err := serveContext(core.Config{Mode: "production"}, "0.0.0.0:8000", true, context.Background()); err == nil || err.Error() != "LOGGING_CONFIGURATION_REQUIRED" {
		t.Fatal(err)
	}
	if err := serveContext(core.Config{Mode: "test"}, "0.0.0.0:8000", true, context.Background()); err == nil || err.Error() != "NON_LOOPBACK_REQUIRES_RUNTIME_CONFIGURATION" {
		t.Fatal(err)
	}
}

// Run only in a disposable Linux container without host-published ports. The
// SQLite fixture verifies the real Core HTTP handlers, not production startup.
func TestContainerListenerTCP(t *testing.T) {
	if os.Getenv("OPS_CORE_TEST_CONTAINER_LISTENER") != "1" {
		t.Skip("requires isolated container network")
	}
	if _, err := os.Stat("/.dockerenv"); err != nil {
		t.Fatal("container required")
	}
	addrs, err := net.InterfaceAddrs()
	if err != nil {
		t.Fatal(err)
	}
	var ip string
	for _, addr := range addrs {
		if n, ok := addr.(*net.IPNet); ok && n.IP.To4() != nil && !n.IP.IsLoopback() {
			ip = n.IP.String()
			break
		}
	}
	if ip == "" {
		t.Fatal("container IPv4 interface required")
	}
	cfg := core.Config{Mode: "test", DatabaseDriver: "sqlite", DatabaseDSN: filepath.Join(t.TempDir(), "listener.db")}
	vault := &core.MemoryVault{}
	db, err := core.OpenDB(cfg, vault)
	if err != nil {
		t.Fatal(err)
	}
	pool, _ := db.DB()
	defer pool.Close()
	if err := core.Migrate(db); err != nil {
		t.Fatal(err)
	}
	app, err := core.NewApp(cfg, db, vault, nil)
	if err != nil {
		t.Fatal(err)
	}
	client := &http.Client{Transport: &http.Transport{Proxy: nil}, Timeout: time.Second}
	defer client.CloseIdleConnections()
	for _, host := range []string{"127.0.0.1", "0.0.0.0"} {
		t.Run(host, func(t *testing.T) {
			probe, err := net.Listen("tcp4", "0.0.0.0:0")
			if err != nil {
				t.Fatal(err)
			}
			port := strconv.Itoa(probe.Addr().(*net.TCPAddr).Port)
			probe.Close()
			bind, err := validatedListenAddress(core.Config{Mode: "production"}, net.JoinHostPort(host, port), true)
			if err != nil {
				t.Fatal(err)
			}
			listener, err := net.Listen("tcp", bind)
			if err != nil {
				t.Fatal(err)
			}
			logs := &serviceLogs{stderr: os.Stderr}
			server := &http.Server{Handler: logs.handler(app), ReadHeaderTimeout: time.Second}
			done := make(chan error, 1)
			go func() { done <- server.Serve(listener) }()
			defer func() {
				server.Close()
				if err := <-done; err != http.ErrServerClosed {
					t.Error(err)
				}
			}()
			base := "http://" + net.JoinHostPort(ip, port)
			if host == "127.0.0.1" {
				resp, err := client.Get(base + "/health/live")
				if err == nil {
					resp.Body.Close()
					t.Fatal("loopback reachable via container IP")
				}
				return
			}
			for _, path := range []string{"/health/live", "/health/ready", "/api/core/v1/me", "/api/core/v1/admin/brands"} {
				req, _ := http.NewRequest("GET", base+path, nil)
				req.Header.Set("X-Employee-ID", "synthetic-admin")
				req.Header.Set("X-Forwarded-For", "127.0.0.1")
				resp, err := client.Do(req)
				if err != nil {
					t.Fatal(err)
				}
				resp.Body.Close()
				want := http.StatusUnauthorized
				if path == "/health/live" || path == "/health/ready" {
					want = http.StatusOK
				}
				if resp.StatusCode != want {
					t.Fatalf("%s: got %d want %d", path, resp.StatusCode, want)
				}
			}
			ctx, cancel := context.WithTimeout(context.Background(), time.Second)
			defer cancel()
			if err := server.Shutdown(ctx); err != nil {
				t.Fatal(err)
			}
			if conn, err := net.DialTimeout("tcp", net.JoinHostPort(ip, port), time.Second); err == nil {
				conn.Close()
				t.Fatal("listener remains open after shutdown")
			}
		})
	}
}
