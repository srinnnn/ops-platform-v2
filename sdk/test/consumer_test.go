// Use a Go test overlay. Never compile this fixture into the service.
package core

import (
	"net/http/httptest"
	"os"
	"os/exec"
	"testing"
	"time"
)

func TestPublicSDKConsumer(t *testing.T) {
	a, bid := fileTestApp(t)
	mgAllow(t, a, bid, 1, nil, []string{"view"})
	now := time.Now().UTC()
	for _, owner := range []string{"admin", "user"} {
		row := Execution{ID: "job-" + owner, EmployeeID: owner, BrandID: bid, SourceApplication: "ops-p1-data", CreatedAt: now, ExpiresAt: now.Add(time.Hour), State: "QUEUED", Envelope: map[string]any{"task_id": "task-" + owner, "application_id": "daily"}}
		if err := a.DB.Create(&row).Error; err != nil {
			t.Fatal(err)
		}
	}
	server := httptest.NewServer(a)
	defer server.Close()
	consumer := os.Getenv("SDK_CONSUMER")
	if consumer == "" {
		t.Fatal("SDK_CONSUMER must point to the isolated consumer test")
	}
	cmd := exec.Command("node", consumer, server.URL, bid)
	cmd.Env = []string{"SystemRoot=" + os.Getenv("SystemRoot"), "PATH=" + os.Getenv("PATH"), "TEMP=" + os.Getenv("TEMP")}
	out, err := cmd.CombinedOutput()
	t.Log(string(out))
	if err != nil {
		t.Fatal(err)
	}
}
