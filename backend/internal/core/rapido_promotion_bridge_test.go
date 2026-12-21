package core

import (
	"bufio"
	"bytes"
	"encoding/json"
	"net/http/httptest"
	"os"
	"regexp"
	"testing"
)

// Keep the synthetic employee and temporary database inside this test process.
// Only a private stdin/stdout pipe to the local workbench can call this harness.
func TestRapidoPromotionLocalBridge(t *testing.T) {
	if os.Getenv("RAPIDO_BRIDGE_TEST") != "1" {
		t.Skip("requires a local synthetic workbench")
	}
	a := rapidoPromotionTestApp(t, "view", "execute")
	allowed := regexp.MustCompile("^(/[0-9a-f]{32}/[1-9][0-9]*|[?]cursor=[0-9]+)?$")
	input := bufio.NewScanner(os.Stdin)
	input.Buffer(make([]byte, 4096), 8<<20)
	output := json.NewEncoder(os.Stdout)
	for input.Scan() {
		var call struct {
			Method string
			Path   string
			Body   json.RawMessage
		}
		if json.Unmarshal(input.Bytes(), &call) != nil || !allowed.MatchString(call.Path) ||
			(call.Method != "GET" && call.Method != "PUT") {
			t.Fatal("unexpected local request")
		}
		req := httptest.NewRequest(call.Method, "/api/core/v1/rapido/promotions"+call.Path, bytes.NewReader(call.Body))
		req.Header.Set("X-Synthetic-Identity", "user")
		req.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		a.ServeHTTP(w, req)
		if !json.Valid(w.Body.Bytes()) {
			t.Fatal("expected a JSON response from the local Core")
		}
		if err := output.Encode(map[string]any{"status": w.Code, "body": json.RawMessage(w.Body.Bytes())}); err != nil {
			t.Fatal(err)
		}
	}
	if err := input.Err(); err != nil {
		t.Fatal(err)
	}
}
