package core

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func processTestVault() *MemoryVault {
	return &MemoryVault{Values: map[string]string{"ha-sign": base64.StdEncoding.EncodeToString([]byte(strings.Repeat("S", 32))), "ha-encrypt": base64.StdEncoding.EncodeToString([]byte(strings.Repeat("E", 32)))}}
}

type processIdentity struct{}

func (*processIdentity) Synthetic() bool { return true }
func (*processIdentity) Authenticate(a *App, r *http.Request) (Principal, error) {
	if r.Header.Get("X-Synthetic-Identity") == "admin" {
		return Principal{Subject: "admin", Kind: "employee", EmployeeID: "admin"}, nil
	}
	return (&SessionIdentity{}).Authenticate(a, r)
}

// Only this test binary can host fixture nodes. The shipped service never
// exposes these fixture routes or grants synthetic identities in production.
func TestHAProcessNode(t *testing.T) {
	path := os.Getenv("OPS_CORE_SYNTHETIC_NODE_CONFIG")
	if path == "" {
		t.Skip("subprocess fixture only")
	}
	c, err := LoadConfig(path)
	if err != nil || c.Mode != "test" || c.DatabaseDriver != "sqlite" {
		t.Fatal("fixture configuration invalid")
	}
	db, err := OpenDB(c, processTestVault())
	if err != nil {
		t.Fatal(err)
	}
	defer func() { s, _ := db.DB(); s.Close() }()
	a, err := NewApp(c, db, processTestVault(), &processIdentity{})
	if err != nil {
		t.Fatal(err)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{ReadHeaderTimeout: time.Second * 3}
	mux := http.NewServeMux()
	mux.HandleFunc("POST /__fixture/stop", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(202)
		go srv.Shutdown(context.Background())
	})
	mux.HandleFunc("POST /__fixture/session", func(w http.ResponseWriter, r *http.Request) {
		token := newID()
		ref := "session-" + newID()
		if err := a.Vault.Put(ref, `{"subject":"synthetic-user","access_token":"synthetic-access"}`); err != nil {
			t.Error(err)
			w.WriteHeader(500)
			return
		}
		if err := db.Create(&LoginSession{SessionHash: textHash(token), EmployeeID: "admin", TokenRef: ref, ExpiresAt: now().Add(time.Minute), Active: true}).Error; err != nil {
			t.Error(err)
			w.WriteHeader(500)
			return
		}
		json.NewEncoder(w).Encode(map[string]string{"cookie": token})
	})
	mux.HandleFunc("GET /__fixture/session-check", func(w http.ResponseWriter, r *http.Request) {
		session, err := a.readLoginSession(r)
		if err != nil {
			w.WriteHeader(401)
			return
		}
		raw, err := a.Vault.Get(session.TokenRef)
		if err != nil || !strings.Contains(raw, "synthetic-access") {
			w.WriteHeader(503)
			return
		}
		w.WriteHeader(204)
	})
	mux.HandleFunc("POST /__fixture/revoke", func(w http.ResponseWriter, r *http.Request) {
		cookie, err := r.Cookie(sessionCookie)
		if err != nil {
			w.WriteHeader(400)
			return
		}
		if err := db.Model(&LoginSession{}).Where("session_hash = ?", textHash(cookie.Value)).Update("revoked", true).Error; err != nil {
			w.WriteHeader(500)
			return
		}
		w.WriteHeader(204)
	})
	mux.HandleFunc("POST /__fixture/disconnect", func(w http.ResponseWriter, r *http.Request) { s, _ := db.DB(); s.Close(); w.WriteHeader(204) })
	mux.Handle("/", a)
	srv.Handler = mux
	fmt.Println("HA_FIXTURE_ADDRESS=http://" + ln.Addr().String())
	if err = srv.Serve(ln); err != nil && err != http.ErrServerClosed {
		t.Fatal(err)
	}
}

type fixtureNode struct {
	url  string
	cmd  *exec.Cmd
	done chan error
}

func startFixtureNode(t *testing.T, path string) *fixtureNode {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(exe, "-test.run=^TestHAProcessNode$", "-test.v")
	cmd.Env = append(os.Environ(), "OPS_CORE_SYNTHETIC_NODE_CONFIG="+path)
	pipe, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	cmd.Stderr = cmd.Stdout
	if err = cmd.Start(); err != nil {
		t.Fatal(err)
	}
	n := &fixtureNode{cmd: cmd, done: make(chan error, 1)}
	address := make(chan string, 1)
	go func() {
		scan := bufio.NewScanner(pipe)
		for scan.Scan() {
			line := scan.Text()
			if strings.HasPrefix(line, "HA_FIXTURE_ADDRESS=") {
				address <- strings.TrimPrefix(line, "HA_FIXTURE_ADDRESS=")
			}
		}
		n.done <- cmd.Wait()
	}()
	select {
	case n.url = <-address:
	case err := <-n.done:
		t.Fatalf("node startup failed: %v", err)
	case <-time.After(15 * time.Second):
		cmd.Process.Kill()
		<-n.done
		t.Fatal("node startup timeout")
	}
	t.Cleanup(func() { n.stop() })
	return n
}
func (n *fixtureNode) stop() {
	if n.cmd == nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, "POST", n.url+"/__fixture/stop", nil)
	res, _ := http.DefaultClient.Do(req)
	if res != nil {
		res.Body.Close()
	}
	select {
	case <-n.done:
	case <-time.After(3 * time.Second):
		n.cmd.Process.Kill()
		<-n.done
	}
	n.cmd = nil
}
func processCall(t *testing.T, n *fixtureNode, method, path, key, cookie string, body any) (int, map[string]any) {
	t.Helper()
	raw, _ := json.Marshal(body)
	req, _ := http.NewRequest(method, n.url+path, bytes.NewReader(raw))
	req.Header.Set("Content-Type", "application/json")
	if cookie == "" {
		req.Header.Set("X-Synthetic-Identity", "admin")
	} else {
		req.AddCookie(&http.Cookie{Name: sessionCookie, Value: cookie})
	}
	if key != "" {
		req.Header.Set("Idempotency-Key", key)
	}
	client := &http.Client{Timeout: 10 * time.Second, Transport: &http.Transport{Proxy: nil}}
	defer client.CloseIdleConnections()
	res, err := client.Do(req)
	if err != nil {
		t.Fatal("fixture request failed", err)
	}
	defer res.Body.Close()
	out := map[string]any{}
	json.NewDecoder(res.Body).Decode(&out)
	return res.StatusCode, out
}
func TestHATwoIndependentProcesses(t *testing.T) {
	dir := t.TempDir()
	c := Config{Mode: "test", DatabaseDriver: "sqlite", DatabaseDSN: filepath.ToSlash(filepath.Join(dir, "shared.db")) + "?_txlock=immediate&_pragma=busy_timeout(10000)&_pragma=journal_mode(WAL)", EnableLocal: true, StorageRoot: filepath.ToSlash(filepath.Join(dir, "files")), PublicOrigin: "https://portal.example.test"}
	if err := c.Validate(); err != nil {
		t.Fatal(err)
	}
	db, err := OpenDB(c, processTestVault())
	if err != nil {
		t.Fatal(err)
	}
	defer func() { s, _ := db.DB(); s.Close() }()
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
	for _, id := range []string{"page-a", "page-b"} {
		if err = db.Create(&Application{ID: id, ModuleID: "P2", Name: "synthetic", Active: true, Revision: 1}).Error; err != nil {
			t.Fatal(err)
		}
	}
	fingerprint, _ := DatabaseFingerprint(c)
	c.HA = &HAConfig{Replicas: 2, ClusterID: "process-fixture", ConfigVersion: "v1", SourceVersion: RuntimeSourceVersion, SigningSecretRef: "ha-sign", EncryptionSecretRef: "ha-encrypt", SharedStorageID: "synthetic-shared", ExpectedDatabaseFingerprint: fingerprint}
	if err = InitializeHAContract(c, db, processTestVault()); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "config.json")
	b, _ := json.Marshal(c)
	if err = os.WriteFile(path, b, 0600); err != nil {
		t.Fatal(err)
	}
	parentTest := t
	n1, n2 := startFixtureNode(t, path), startFixtureNode(t, path)
	t.Logf("independent fixture PIDs node1=%d node2=%d", n1.cmd.Process.Pid, n2.cmd.Process.Pid)
	t.Run("configuration_mismatch_startup_refusal", func(t *testing.T) {
		for _, mode := range []string{"config", "database"} {
			bad := c
			h := *c.HA
			bad.HA = &h
			if mode == "config" {
				h.ConfigVersion = "wrong-version"
			} else {
				bad.DatabaseDSN = filepath.ToSlash(filepath.Join(dir, "wrong.db"))
			}
			badPath := filepath.Join(dir, "wrong-"+mode+".json")
			raw, _ := json.Marshal(bad)
			os.WriteFile(badPath, raw, 0600)
			exe, _ := os.Executable()
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			cmd := exec.CommandContext(ctx, exe, "-test.run=^TestHAProcessNode$")
			cmd.Env = append(os.Environ(), "OPS_CORE_SYNTHETIC_NODE_CONFIG="+badPath)
			err := cmd.Run()
			timedOut := ctx.Err() != nil
			cancel()
			if err == nil || timedOut {
				t.Fatal("unsafe node was not promptly refused", mode)
			}
		}
	})
	t.Run("cross_node_cursor_and_replay", func(t *testing.T) {
		base := "/api/core/v1/brands/" + bid + "/application-openings?limit=1"
		status, out := processCall(t, n1, "GET", base, "", "", nil)
		if status != 200 {
			t.Fatal(status)
		}
		next := base + "&cursor=" + out["next_cursor"].(string)
		results := make(chan int, 2)
		var wg sync.WaitGroup
		for _, n := range []*fixtureNode{n1, n2} {
			wg.Add(1)
			go func(n *fixtureNode) {
				defer wg.Done()
				s, _ := processCall(t, n, "GET", next, "", "", nil)
				results <- s
			}(n)
		}
		wg.Wait()
		close(results)
		got := map[int]int{}
		for s := range results {
			got[s]++
		}
		if got[200] != 1 || got[409] != 1 {
			t.Fatal("cursor winners", got)
		}
	})
	t.Run("shared_idempotency_revision_and_audit", func(t *testing.T) {
		body := map[string]any{"name": "synthetic-shared-brand"}
		key := newID()
		s, r1 := processCall(t, n1, "POST", "/api/core/v1/brands", key, "", body)
		if s != 201 {
			t.Fatal(s)
		}
		s, r2 := processCall(t, n2, "POST", "/api/core/v1/brands", key, "", body)
		if s != 201 || r1["brand_id"] != r2["brand_id"] {
			t.Fatal("idempotent replay", s)
		}
		s, _ = processCall(t, n2, "POST", "/api/core/v1/brands", key, "", map[string]any{"name": "changed"})
		if s != 409 {
			t.Fatal("same key different args", s)
		}
		concurrentKey := newID()
		concurrentBody := map[string]any{"name": "synthetic-concurrent-idempotency"}
		type outcome struct {
			status int
			id     any
		}
		outcomes := make(chan outcome, 2)
		var idemWG sync.WaitGroup
		for _, n := range []*fixtureNode{n1, n2} {
			idemWG.Add(1)
			go func(n *fixtureNode) {
				defer idemWG.Done()
				code, result := processCall(t, n, "POST", "/api/core/v1/brands", concurrentKey, "", concurrentBody)
				outcomes <- outcome{code, result["brand_id"]}
			}(n)
		}
		idemWG.Wait()
		close(outcomes)
		var winner any
		for result := range outcomes {
			if result.status != 201 || result.id == nil {
				t.Fatal("concurrent idem result", result.status)
			}
			if winner != nil && winner != result.id {
				t.Fatal("duplicate operation")
			}
			winner = result.id
		}
		body = map[string]any{"name": "synthetic-revised", "expected_revision": 1, "reason": "synthetic CAS"}
		result := make(chan int, 2)
		var wg sync.WaitGroup
		for _, n := range []*fixtureNode{n1, n2} {
			wg.Add(1)
			go func(n *fixtureNode) {
				defer wg.Done()
				s, _ := processCall(t, n, "PATCH", "/api/core/v1/employees/user", newID(), "", body)
				result <- s
			}(n)
		}
		wg.Wait()
		close(result)
		got := map[int]int{}
		for s := range result {
			got[s]++
		}
		if got[200] != 1 || got[409] != 1 {
			t.Fatal("revision winners", got)
		}
		s, out := processCall(t, n2, "GET", "/api/core/v1/audit-events", "", "", nil)
		found := false
		for _, item := range out["items"].([]any) {
			row := item.(map[string]any)
			if row["brand_id"] == r1["brand_id"] && row["action"] == "BRAND_CREATED" {
				found = true
			}
		}
		if s != 200 || !found {
			t.Fatal("shared audit", s)
		}
	})
	t.Run("session_node_exit_and_restart", func(t *testing.T) {
		s, out := processCall(t, n1, "POST", "/__fixture/session", "", "", nil)
		if s != 200 {
			t.Fatal(s)
		}
		cookie := out["cookie"].(string)
		s, _ = processCall(t, n2, "GET", "/__fixture/session-check", "", cookie, nil)
		if s != 204 {
			t.Fatal("shared encrypted session reference", s)
		}
		s, _ = processCall(t, n2, "GET", "/api/core/v1/me", "", cookie, nil)
		if s != 200 {
			t.Fatal("session not shared", s)
		}
		base := "/api/core/v1/employees/user/brands/" + bid + "/module-memberships?limit=1"
		s, page := processCall(t, n1, "GET", base, "", "", nil)
		if s != 200 {
			t.Fatal(s)
		}
		// Abrupt failure is confined to the child this test started, never a host service.
		n1.cmd.Process.Kill()
		<-n1.done
		n1.cmd = nil
		s, _ = processCall(t, n2, "GET", base+"&cursor="+page["next_cursor"].(string), "", "", nil)
		if s != 200 {
			t.Fatal("failover cursor", s)
		}
		s, _ = processCall(t, n2, "GET", "/api/core/v1/me", "", cookie, nil)
		if s != 200 {
			t.Fatal("failover session", s)
		}
		n1 = startFixtureNode(parentTest, path)
		s, _ = processCall(t, n1, "GET", "/api/core/v1/me", "", cookie, nil)
		if s != 200 {
			t.Fatal("restart session", s)
		}
		s, _ = processCall(t, n1, "POST", "/__fixture/revoke", "", cookie, nil)
		if s != 204 {
			t.Fatal(s)
		}
		for _, n := range []*fixtureNode{n1, n2} {
			s, _ = processCall(t, n, "GET", "/api/core/v1/me", "", cookie, nil)
			if s != 401 {
				t.Fatal("revocation", s)
			}
		}
	})
	t.Run("both_nodes_dependency_fail_closed", func(t *testing.T) {
		for _, n := range []*fixtureNode{n1, n2} {
			s, _ := processCall(t, n, "POST", "/__fixture/disconnect", "", "", nil)
			if s != 204 {
				t.Fatal(s)
			}
			s, _ = processCall(t, n, "GET", "/health/ready", "", "", nil)
			if s != 503 {
				t.Fatal("dependency hidden", s)
			}
		}
	})
}
