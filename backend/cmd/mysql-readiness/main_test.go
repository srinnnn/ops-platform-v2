package main

import (
	"bytes"
	"encoding/json"
	"github.com/srinnnn/ops-core/internal/core"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func target() core.Config {
	return core.Config{Mode: "test", DatabaseDriver: "mysql", DatabaseDSN: "fixture@tcp(127.0.0.1:1)/ops_core_test_fixture?tls=true", DatabaseSecretRef: "synthetic-os-ref"}
}
func TestTargetGuardRejectsUnsafeConfiguration(t *testing.T) {
	if err := validateTarget(target()); err != nil {
		t.Fatal(err)
	}
	for i, dsn := range []string{"fixture:synthetic-password@tcp(127.0.0.1:1)/ops_core_test_fixture?tls=true", "fixture@tcp(example.invalid:1)/ops_core_test_fixture?tls=true", "fixture@tcp(127.0.0.1:1)/ops_core_db?tls=true", "fixture@tcp(127.0.0.1:1)/ops_core_test_fixture?tls=true&multiStatements=true", "fixture@tcp(127.0.0.1:1)/ops_core_test_fixture?tls=true&allowAllFiles=true", "fixture@tcp(127.0.0.1:1)/ops_core_test_fixture?tls=skip-verify", "fixture@unix(/tmp/mysql.sock)/ops_core_test_fixture?tls=true", "fixture@tcp(127.0.0.1:1)/ops_core_test_fixture?tls=true&password=synthetic-query-secret"} {
		t.Run(string(rune('a'+i)), func(t *testing.T) {
			c := target()
			c.DatabaseDSN = dsn
			if validateTarget(c) == nil {
				t.Fatal("unsafe target accepted")
			}
		})
	}
	for _, mode := range []string{"production", "invalid"} {
		c := target()
		c.Mode = mode
		if validateTarget(c) == nil {
			t.Fatal("unsafe mode")
		}
	}
	c := target()
	c.DatabaseDriver = "sqlite"
	if validateTarget(c) == nil {
		t.Fatal("wrong engine")
	}
	c = target()
	c.DatabaseSecretRef = ""
	if validateTarget(c) == nil {
		t.Fatal("missing secret ref")
	}
	c = target()
	c.HA = &core.HAConfig{}
	if validateTarget(c) == nil {
		t.Fatal("HA live config")
	}
}
func TestOfflineReadinessNeverConnectsAndSanitizesReport(t *testing.T) {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	c := target()
	c.DatabaseDSN = strings.Replace(c.DatabaseDSN, "127.0.0.1:1", l.Addr().String(), 1)
	raw, _ := json.Marshal(c)
	p := filepath.Join(t.TempDir(), "nonsecret.json")
	if os.WriteFile(p, raw, 0600) != nil {
		t.Fatal("fixture")
	}
	var out bytes.Buffer
	if code := run([]string{"-config", p}, &out); code != 0 {
		t.Fatal(code, out.String())
	}
	var report map[string]any
	if json.Unmarshal(out.Bytes(), &report) != nil {
		t.Fatal("invalid report")
	}
	if report["configuration"] != "VALIDATED_OFFLINE" || report["integration"] != "NOT_RUN" || report["connection"] != "NOT_RUN" || report["migration"] != "NOT_RUN" {
		t.Fatal(report)
	}
	if strings.Contains(out.String(), c.DatabaseDSN) || strings.Contains(out.String(), p) || strings.Contains(out.String(), c.DatabaseSecretRef) {
		t.Fatal("configuration leaked")
	}
	if err = l.(*net.TCPListener).SetDeadline(time.Now().Add(30 * time.Millisecond)); err != nil {
		t.Fatal(err)
	}
	conn, err := l.Accept()
	if err == nil {
		conn.Close()
		t.Fatal("offline command dialed database")
	}
}
func TestReadinessMissingInvalidOrExecuteArgumentsFailClosed(t *testing.T) {
	for _, args := range [][]string{nil, {"-config", "not-a-real-config"}, {"-execute"}, {"-config", "not-a-real-config", "extra"}} {
		var out bytes.Buffer
		if run(args, &out) != 2 {
			t.Fatal("invalid input accepted")
		}
		if strings.Contains(out.String(), "not-a-real-config") {
			t.Fatal("path exposed")
		}
	}
}
