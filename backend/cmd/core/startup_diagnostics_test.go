package main

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/srinnnn/ops-core/internal/core"
)

func TestServeStartupStderr(t *testing.T) {
	root := t.TempDir()
	missing := filepath.Join(root, "synthetic-private-path")
	badJSON := filepath.Join(root, "bad.json")
	if err := os.WriteFile(badJSON, []byte("synthetic-secret"), 0600); err != nil {
		t.Fatal(err)
	}
	// SQLite cannot open a directory as a database; no external DB is contacted.
	config := core.Config{Mode: "test", DatabaseDriver: "sqlite", DatabaseDSN: root}
	data, err := json.Marshal(config)
	if err != nil {
		t.Fatal(err)
	}
	dbConfig := filepath.Join(root, "db.json")
	if err := os.WriteFile(dbConfig, data, 0600); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name string
		args []string
		want string
	}{
		{"missing-flag", nil, "CONFIGURATION_REQUIRED"},
		{"missing-file", []string{"-config", missing}, "CONFIGURATION_UNAVAILABLE"},
		{"bad-json", []string{"-config", badJSON}, "CONFIGURATION_INVALID"},
		{"listener", []string{"-config", dbConfig, "-listen", "synthetic-private-address"}, "LISTEN_ADDRESS_INVALID"},
		{"database", []string{"-config", dbConfig}, "DATABASE_UNAVAILABLE"},
		{"maintenance", []string{"-command", "migrate", "-config", missing}, "OPERATION_FAILED"},
		{"unknown-flag", []string{"-synthetic-secret"}, "OPERATION_FAILED"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			err := run(tc.args)
			if err == nil || stderrCode(err) != tc.want {
				t.Fatalf("expected failure with stderr code %s", tc.want)
			}
		})
	}
	if got := stderrCode(errors.New("driver: synthetic-password")); got != "OPERATION_FAILED" {
		t.Fatal("unsafe fallback for an unclassified error")
	}
}

func TestServeStartupPublicOriginStderr(t *testing.T) {
	config := filepath.Join(t.TempDir(), "bee.json")
	const fixture = `{"mode":"production","bee_public_origin_env":"OPS_CORE_PUBLIC_ORIGIN","secret_provider":{"type":"bee-env"},"ha":{"deployment_environment":"sit","replicas":1}}`
	if err := os.WriteFile(config, []byte(fixture), 0600); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ value, want string }{
		{"", "BEE_PUBLIC_ORIGIN_REQUIRED"},
		{"https://synthetic-secret@example.invalid", "BEE_PUBLIC_ORIGIN_INVALID"},
	} {
		t.Setenv("OPS_CORE_PUBLIC_ORIGIN", tc.value)
		err := run([]string{"-config", config})
		if err == nil || stderrCode(err) != tc.want {
			t.Fatalf("expected failure with stderr code %s", tc.want)
		}
	}
}
