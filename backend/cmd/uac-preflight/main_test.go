package main

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestOfflineCLIAndRedactedConfigurationFailures(t *testing.T) {
	for _, mode := range []string{"valid", "unknown_secret", "oversize", "trailing", "invalid", "execute_without_approval", "execute_with_arbitrary_reference"} {
		t.Run(mode, func(t *testing.T) {
			raw := `{"issuer":"https://identity.example.invalid","discovery_url":"https://identity.example.invalid/.well-known/openid-configuration","timeout_seconds":1,"proxy_mode":"direct"}`
			switch mode {
			case "execute_with_arbitrary_reference":
				raw = strings.TrimSuffix(raw, "}") + `,"approval_ref":"arbitrary"}`
			case "unknown_secret":
				raw = strings.TrimSuffix(raw, "}") + `,"client_secret":"synthetic-private"}`
			case "oversize":
				raw += strings.Repeat(" ", 8192)
			case "trailing":
				raw += ` {}`
			case "invalid":
				raw = `synthetic-private`
			}
			p := filepath.Join(t.TempDir(), "config.json")
			if os.WriteFile(p, []byte(raw), 0600) != nil {
				t.Fatal("fixture")
			}
			args := []string{"--config", p}
			if strings.HasPrefix(mode, "execute_") {
				args = append(args, "--execute")
			}
			var out bytes.Buffer
			err := run(args, &out)
			if mode == "valid" {
				if err != nil || !strings.Contains(out.String(), `"dns_status":"NOT_RUN"`) {
					t.Fatal(err, out.String())
				}
			} else if err == nil {
				t.Fatal("invalid accepted")
			}
			if strings.HasPrefix(mode, "execute_") && (!strings.Contains(out.String(), "UAC_NETWORK_EXECUTION_DISABLED") || !strings.Contains(out.String(), `"dns_status":"NOT_RUN"`)) {
				t.Fatal("execution must remain disabled", out.String())
			}
			if strings.Contains(out.String(), "synthetic-private") || (err != nil && strings.Contains(err.Error(), "synthetic-private")) {
				t.Fatal("sensitive input leaked")
			}
		})
	}
}
