package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"net"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgproto3"
	"github.com/srinnnn/ops-core/internal/core"
)

// Exercise the same driver and startup path as SIT against a loopback-only
// PostgreSQL protocol fixture. The fixture rejects the initial startup packet.
func TestServePostgresRejectedStartup(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	c := core.Config{Mode: "test", DatabaseDriver: "postgres", DatabaseDSN: "postgres://fixture@" + ln.Addr().String() + "/fixture?sslmode=disable&connect_timeout=2", DatabaseSecretRef: "fixture-db"}
	fp, err := core.DatabaseFingerprint(c)
	if err != nil {
		t.Fatal(err)
	}
	c.HA = &core.HAConfig{DeploymentEnvironment: "sit", Replicas: 1, ClusterID: "fixture", ConfigVersion: "v1", SourceVersion: sourceCommit, SigningSecretRef: "fixture-sign", EncryptionSecretRef: "fixture-encrypt", SharedStorageID: "fixture-storage", ExpectedDatabaseFingerprint: fp}
	c.SecretProvider = &core.SecretProviderConfig{Type: "bee-env", Bindings: map[string]string{
		"fixture-sign": "OPS_CORE_SIGNING_KEY_V1", "fixture-encrypt": "OPS_CORE_ENCRYPTION_KEY_V1", "fixture-db": "OPS_CORE_DB_PASSWORD",
	}}
	t.Setenv("OPS_CORE_SIGNING_KEY_V1", base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{1}, 32)))
	t.Setenv("OPS_CORE_ENCRYPTION_KEY_V1", base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{2}, 32)))
	t.Setenv("OPS_CORE_DB_PASSWORD", "synthetic-db-password")
	done := make(chan error, 1)
	go func() {
		conn, err := ln.Accept()
		if err != nil {
			done <- err
			return
		}
		defer conn.Close()
		conn.SetDeadline(time.Now().Add(3 * time.Second))
		server := pgproto3.NewBackend(conn, conn)
		if _, err = server.ReceiveStartupMessage(); err == nil {
			server.Send(&pgproto3.ErrorResponse{Severity: "FATAL", Code: "28P01", Message: "synthetic-private-server-detail"})
			err = server.Flush()
		}
		done <- err
	}()
	err = serveContext(c, "127.0.0.1:0", false, context.Background())
	if err == nil || stderrCode(err) != "POSTGRES_SQLSTATE_28P01" {
		t.Fatalf("expected a redacted authentication diagnostic, got %v", err)
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}
