package core

import (
	"context"
	"encoding/json"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// This load balancer exists only in a test binary. It demonstrates selection
// before forwarding; it never retries a request after an upstream submission.
type syntheticBalancer struct {
	mu        sync.RWMutex
	nodes     []string
	preferred atomic.Int32
	client    *http.Client
	transport *http.Transport
	routed    [2]atomic.Int64
}

func newSyntheticBalancer(t *testing.T, nodes ...string) (*syntheticBalancer, *httptest.Server) {
	t.Helper()
	if len(nodes) != 2 {
		t.Fatal("exactly two synthetic nodes required")
	}
	for _, node := range nodes {
		u, err := url.Parse(node)
		if err != nil || u.Scheme != "http" || u.Hostname() != "127.0.0.1" || u.User != nil {
			t.Fatal("loopback fixture only")
		}
	}
	transport := &http.Transport{Proxy: nil, DisableKeepAlives: true, ResponseHeaderTimeout: time.Second}
	b := &syntheticBalancer{nodes: nodes, transport: transport, client: &http.Client{Transport: transport, Timeout: time.Second}}
	s := httptest.NewServer(b)
	t.Cleanup(func() { s.Close(); transport.CloseIdleConnections() })
	return b, s
}
func (b *syntheticBalancer) ready(ctx context.Context, node string) bool {
	probe, cancel := context.WithTimeout(ctx, 250*time.Millisecond)
	defer cancel()
	r, _ := http.NewRequestWithContext(probe, http.MethodGet, node+"/health/ready", nil)
	resp, err := b.client.Do(r)
	if err != nil {
		return false
	}
	defer resp.Body.Close()
	return resp.StatusCode == 200
}
func (b *syntheticBalancer) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	b.mu.RLock()
	nodes := append([]string(nil), b.nodes...)
	b.mu.RUnlock()
	if !strings.HasPrefix(r.URL.Path, "/api/core/v1/") && r.URL.Path != "/health/ready" && r.URL.Path != "/health/live" {
		http.NotFound(w, r)
		return
	}
	first := int(b.preferred.Load()) % 2
	for _, index := range []int{first, 1 - first} {
		if !b.ready(r.Context(), nodes[index]) {
			continue
		}
		u, _ := url.Parse(nodes[index])
		proxy := httputil.NewSingleHostReverseProxy(u)
		proxy.Transport = b.transport
		proxy.ErrorLog = log.New(io.Discard, "", 0)
		proxy.ErrorHandler = func(w http.ResponseWriter, _ *http.Request, _ error) {
			http.Error(w, "SYNTHETIC_UPSTREAM_UNAVAILABLE", 503)
		}
		b.routed[index].Add(1)
		proxy.ServeHTTP(w, r)
		return // UNKNOWN transport outcome must never fall through to another node.
	}
	http.Error(w, "SYNTHETIC_NO_READY_NODE", 503)
}

func TestTwoReplicaLoopbackLoadBalancerFailover(t *testing.T) {
	dir := t.TempDir()
	c := Config{Mode: "test", DatabaseDriver: "sqlite", DatabaseDSN: filepath.ToSlash(filepath.Join(dir, "shared.db")) + "?_txlock=immediate&_pragma=busy_timeout(10000)&_pragma=journal_mode(WAL)", EnableLocal: true, StorageRoot: filepath.Join(dir, "files"), PublicOrigin: "https://portal.example.test"}
	if err := c.Validate(); err != nil {
		t.Fatal(err)
	}
	db, err := OpenDB(c, processTestVault())
	if err != nil {
		t.Fatal(err)
	}
	pool, _ := db.DB()
	defer pool.Close()
	if err = Migrate(db); err != nil {
		t.Fatal(err)
	}
	if err = db.Create(&[]Employee{{ID: "admin", Name: "synthetic", Status: "ACTIVE", Superadmin: true, Revision: 1}, {ID: "user", Name: "synthetic", Status: "ACTIVE", Revision: 1}}).Error; err != nil {
		t.Fatal(err)
	}
	a, err := NewApp(c, db, processTestVault(), &SyntheticIdentity{Principals: map[string]Principal{"admin": {Subject: "admin", Kind: "employee", EmployeeID: "admin"}}})
	if err != nil {
		t.Fatal(err)
	}
	bid := mgSeed(t, a)
	fingerprint, _ := DatabaseFingerprint(c)
	c.HA = &HAConfig{Replicas: 2, ClusterID: "lb-fixture", ConfigVersion: "v1", SourceVersion: RuntimeSourceVersion, SigningSecretRef: "ha-sign", EncryptionSecretRef: "ha-encrypt", SharedStorageID: "synthetic-shared", ExpectedDatabaseFingerprint: fingerprint}
	if err = InitializeHAContract(c, db, processTestVault()); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "config.json")
	raw, _ := json.Marshal(c)
	if err = os.WriteFile(path, raw, 0600); err != nil {
		t.Fatal(err)
	}
	n1, n2 := startFixtureNode(t, path), startFixtureNode(t, path)
	t.Logf("LB fixture independent PIDs node1=%d node2=%d", n1.cmd.Process.Pid, n2.cmd.Process.Pid)
	b, server := newSyntheticBalancer(t, n1.url, n2.url)
	via := &fixtureNode{url: server.URL}
	status, _ := processCall(t, via, "GET", "/__fixture/session", "", "", nil)
	if status != 404 {
		t.Fatal("private fixture route exposed through balancer")
	}
	key := newID()
	body := map[string]any{"name": "synthetic-lb-brand"}
	status, created := processCall(t, via, "POST", "/api/core/v1/brands", key, "", body)
	if status != 201 {
		t.Fatal("create", status)
	}
	brand := created["brand_id"]
	status, session := processCall(t, n1, "POST", "/__fixture/session", "", "", nil)
	if status != 200 {
		t.Fatal("fixture session", status)
	}
	cookie, ok := session["cookie"].(string)
	if !ok || cookie == "" {
		t.Fatal("missing synthetic session")
	}
	status, _ = processCall(t, via, "GET", "/api/core/v1/me", "", cookie, nil)
	if status != 200 {
		t.Fatal("node1 session", status)
	}
	base := "/api/core/v1/employees/user/brands/" + bid + "/module-memberships?limit=1"
	status, page := processCall(t, via, "GET", base, "", "", nil)
	if status != 200 {
		t.Fatal("node1 cursor", status)
	}
	cursor, ok := page["next_cursor"].(string)
	if !ok || cursor == "" {
		t.Fatal("missing cursor")
	}
	b.preferred.Store(1)
	status, _ = processCall(t, via, "GET", "/api/core/v1/me", "", cookie, nil)
	if status != 200 {
		t.Fatal("node2 session", status)
	}
	status, other := processCall(t, via, "POST", "/api/core/v1/brands", key, "", body)
	if status != 201 || other["brand_id"] != brand {
		t.Fatal("cross-node idempotency", status)
	}
	if b.routed[0].Load() == 0 || b.routed[1].Load() == 0 {
		t.Fatal("both Core processes not exercised")
	}
	// Simulate abrupt loss of this test's own node; health-based selection happens
	// before forwarding the next request, never by replaying an unknown request.
	if err = n1.cmd.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	<-n1.done
	n1.cmd = nil
	b.preferred.Store(0)
	status, _ = processCall(t, via, "GET", "/api/core/v1/me", "", cookie, nil)
	if status != 200 {
		t.Fatal("failover session", status)
	}
	status, after := processCall(t, via, "POST", "/api/core/v1/brands", key, "", body)
	if status != 201 || after["brand_id"] != brand {
		t.Fatal("failover idempotency", status)
	}
	status, _ = processCall(t, via, "POST", "/api/core/v1/brands", key, "", map[string]any{"name": "different"})
	if status != 409 {
		t.Fatal("changed payload accepted", status)
	}
	next := base + "&cursor=" + url.QueryEscape(cursor)
	status, _ = processCall(t, via, "GET", next, "", "", nil)
	if status != 200 {
		t.Fatal("failover unconsumed cursor", status)
	}
	status, _ = processCall(t, via, "GET", next, "", "", nil)
	if status != 409 {
		t.Fatal("cursor resurrected", status)
	}
	var count int64
	if err = db.Model(&Brand{}).Where("id = ?", brand).Count(&count).Error; err != nil || count != 1 {
		t.Fatal("duplicate/lost committed brand")
	}
	if err = db.Model(&AuditEvent{}).Where("brand_id = ? AND action = ?", brand, "BRAND_CREATED").Count(&count).Error; err != nil || count != 1 {
		t.Fatal("duplicate/lost audit")
	}
	// New process, same source/config/schema/DB/key: committed consumption survives.
	n1 = startFixtureNode(t, path)
	b.mu.Lock()
	b.nodes[0] = n1.url
	b.mu.Unlock()
	t.Logf("LB fixture restarted PID node1=%d", n1.cmd.Process.Pid)
	status, _ = processCall(t, via, "GET", next, "", "", nil)
	if status != 409 {
		t.Fatal("restart revived cursor", status)
	}
	status, _ = processCall(t, via, "GET", "/api/core/v1/me", "", cookie, nil)
	if status != 200 {
		t.Fatal("restart session", status)
	}
	status, _ = processCall(t, n2, "POST", "/__fixture/revoke", "", cookie, nil)
	if status != 204 {
		t.Fatal("revoke", status)
	}
	for _, index := range []int32{0, 1} {
		b.preferred.Store(index)
		status, _ = processCall(t, via, "GET", "/api/core/v1/me", "", cookie, nil)
		if status != 401 {
			t.Fatal("revocation not shared", status)
		}
	}
}

func TestSyntheticBalancerNeverRetriesForwardedWrites(t *testing.T) {
	var first, second atomic.Int64
	backend := func(effect *atomic.Int64, drop bool) *httptest.Server {
		return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/health/ready" {
				w.WriteHeader(200)
				return
			}
			effect.Add(1)
			if drop {
				conn, _, err := w.(http.Hijacker).Hijack()
				if err != nil {
					t.Error(err)
					return
				}
				_ = conn.Close()
				return
			}
			w.WriteHeader(201)
		}))
	}
	n1, n2 := backend(&first, true), backend(&second, false)
	defer n1.Close()
	defer n2.Close()
	_, lb := newSyntheticBalancer(t, n1.URL, n2.URL)
	status, _ := processCall(t, &fixtureNode{url: lb.URL}, "POST", "/api/core/v1/synthetic-effect", "", "", map[string]any{"synthetic": true})
	if status != 503 || first.Load() != 1 || second.Load() != 0 {
		t.Fatal("unknown write was replayed", status, first.Load(), second.Load())
	}
}
