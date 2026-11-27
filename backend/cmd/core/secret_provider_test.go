package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/srinnnn/ops-core/internal/core"
)

func TestBEESecretProviderCLIAndServiceLifecycle(t *testing.T) {
	logs := commandLogConfig(t)
	c := core.Config{Mode: "test", DatabaseDriver: "sqlite", DatabaseDSN: filepath.Join(t.TempDir(), "core.db"), Logging: &logs}
	fp, err := core.DatabaseFingerprint(c)
	if err != nil {
		t.Fatal(err)
	}
	c.HA = &core.HAConfig{DeploymentEnvironment: "sit", Replicas: 1, ClusterID: "synthetic-cli", ConfigVersion: "v1", SourceVersion: sourceCommit, SigningSecretRef: "fixture-sign", EncryptionSecretRef: "fixture-encrypt", SharedStorageID: "synthetic-storage", ExpectedDatabaseFingerprint: fp}
	c.SecretProvider = &core.SecretProviderConfig{Type: "bee-env", Bindings: map[string]string{
		"fixture-sign": "OPS_CORE_SIGNING_KEY_V1", "fixture-encrypt": "OPS_CORE_ENCRYPTION_KEY_V1",
	}}
	path := filepath.Join(t.TempDir(), "config.json")
	raw, err := json.Marshal(c)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, raw, 0600); err != nil {
		t.Fatal(err)
	}
	for _, name := range c.SecretProvider.Bindings {
		t.Setenv(name, "")
	}
	if err := run([]string{"-command", "database-fingerprint", "-config", path}); err != nil {
		t.Fatal("nonsecret fingerprint required secret access", err)
	}
	if err := run([]string{"-command", "migrate", "-config", path}); err == nil || err.Error() != "SECRET_PROVIDER_UNAVAILABLE" {
		t.Fatal("maintenance did not fail closed before database access", err)
	}
	if _, err := os.Stat(c.DatabaseDSN); !os.IsNotExist(err) {
		t.Fatal("missing-key preflight created database")
	}
	if err := serveContext(c, "127.0.0.1:0", false, context.Background()); err == nil || stderrCode(err) != "SECRET_PROVIDER_UNAVAILABLE" {
		t.Fatal("serve did not use the same provider", err)
	}
	var values []string
	for _, name := range c.SecretProvider.Bindings {
		key := make([]byte, 32)
		if _, err := rand.Read(key); err != nil {
			t.Fatal(err)
		}
		value := base64.StdEncoding.EncodeToString(key)
		values = append(values, value)
		t.Setenv(name, value)
	}
	for _, command := range []string{"migrate", "register-ha-contract", "renew-ha-contract", "cleanup-auth"} {
		if err := run([]string{"-command", command, "-config", path}); err != nil {
			t.Fatal(command, err)
		}
	}
	probe, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := probe.Addr().String()
	_ = probe.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- serveContext(c, addr, false, ctx) }()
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
	if ready {
		resp, err := client.Get("http://" + addr + "/api/core/v1/me")
		if err != nil {
			cancel()
			t.Fatal(err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != 401 {
			cancel()
			t.Fatal("anonymous request admitted", resp.StatusCode)
		}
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
		t.Fatal("BEE-backed CLI service never became ready")
	}
	for _, level := range []string{"info", "warn", "error"} {
		b, err := os.ReadFile(filepath.Join(logs.Directory(), level+".log"))
		if err != nil {
			t.Fatal(err)
		}
		for _, value := range values {
			if bytes.Contains(b, []byte(value)) {
				t.Fatal("secret entered application logs")
			}
		}
	}
}
