// Load with go test -overlay. All approvals use a synthetic local login.
package core

import (
	"context"
	"encoding/json"
	"io"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

func TestPublicSDKDevice(t *testing.T) {
	script := os.Getenv("SDK_DEVICE")
	if !filepath.IsAbs(script) {
		t.Fatal("set SDK_DEVICE to the isolated device.mjs consumer")
	}
	// Force the in-memory fixture, even if the developer has a test database.
	t.Setenv("OPS_A24_DEVICE_TEST_DSN", "")
	f := employeeDeviceFixture(t)
	server := httptest.NewServer(f.app)
	defer server.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 40*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "node", script, server.URL, employeeDeviceOrigin)
	cmd.Env = []string{"SystemRoot=" + os.Getenv("SystemRoot"), "PATH=" + os.Getenv("PATH"), "TEMP=" + os.Getenv("TEMP")}
	in, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	out, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err = cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		if cmd.ProcessState == nil {
			cancel()
			_ = cmd.Wait()
		}
	}()

	// Only the fields shown to the approval page cross the pipe. The synthetic
	// login stays in the fixture, and no test-only HTTP endpoint is added.
	var request employeeDeviceApproval
	if err = json.NewDecoder(io.LimitReader(out, 2048)).Decode(&request); err != nil ||
		request.Client != "chrome" || request.ExpectedEmployeeID != "" || request.ScheduledReviews {
		t.Fatal("expected an unapproved browser registration request")
	}
	const path = "/api/core/v1/me/device-bindings/approvals"
	approve := func(employee string, want int) map[string]any {
		t.Helper()
		request.ExpectedEmployeeID = employee
		request.ScheduledReviews = true // explicit synthetic consent
		reply := f.send(t, "POST", path, request, true, "", testReceiptID, testReceiptKey)
		return deviceResponse(t, reply, want)
	}
	approve("admin", 403)
	ack := approve("user", 200)
	if ack["employee_id"] != "user" || ack["scheduled_reviews"] != true || ack["redeemed"] != false {
		t.Fatal("approval did not preserve the original employee and consent")
	}
	if _, err = io.WriteString(in, "approved"); err != nil {
		t.Fatal(err)
	}
	if err = in.Close(); err != nil {
		t.Fatal(err)
	}
	if err = cmd.Wait(); err != nil {
		t.Fatalf("installed plugin consumer failed after approval: %v", err)
	}

	status := "/api/core/v1/me/device-bindings/" + ack["binding_id"].(string)
	list := deviceResponse(t, f.send(t, "GET", "/api/core/v1/me/device-bindings?client=chrome", nil, true, "", "", ""), 200)
	if items, ok := list["items"].([]any); !ok || len(items) != 0 {
		t.Fatal("revoked registration still visible in the employee list")
	}
	view := deviceResponse(t, f.send(t, "GET", status, nil, true, "", "", ""), 200)
	if view["revoked"] != true || view["redeemed"] != true || view["resource_id"] != ack["resource_id"] {
		t.Fatal("original registration was not redeemed and revoked")
	}
	var resource Resource
	if err = f.app.DB.Take(&resource, "id = ?", ack["resource_id"]).Error; err != nil ||
		resource.EmployeeID != "user" || resource.Revision != 3 || resource.LastHeartbeat == nil {
		t.Fatal("expected two confirmed heartbeats on the same employee resource")
	}
	t.Log("synthetic loopback: wrong employee denied, explicit approval, registration, two heartbeats across pause and resume, revocation read back")
}
