package core

import (
	"fmt"
	"testing"
	"time"
)

// Legacy clearance rows are never delivered through the shared worker queue,
// even when more than one page of them precedes legitimate work.
func TestClearanceLegacyQueueDoesNotStarveOtherWork(t *testing.T) {
	a, brand := armSeed(t)
	resource := armReady(t, a)
	for i := 0; i < 125; i++ {
		row := Execution{
			ID: fmt.Sprintf("legacy-clearance-%03d", i), SourceApplication: "ops-p3-config",
			BrandID: brand, Kind: "SERVER_WORKER", AccountRef: fmt.Sprintf("legacy-account-%03d", i),
			State: "QUEUED", Revision: 1, ExpiresAt: now().Add(time.Hour), CreatedAt: now().Add(-time.Hour),
			Envelope: map[string]any{"application_id": clearanceWorkspaceApplication},
		}
		if err := a.DB.Create(&row).Error; err != nil {
			t.Fatal(err)
		}
	}
	// A malformed historical row must not make SQLite's JSON extraction fail
	// or consume one of the limited candidate slots.
	if err := a.DB.Exec("UPDATE executions SET envelope = ? WHERE id = ?", "{", "legacy-clearance-000").Error; err != nil {
		t.Fatal(err)
	}
	mgRequest(t, a, "POST", "/automation/executions", "service", "", armBody(brand, "legitimate"), 202)
	claim := mgRequest(t, a, "POST", "/automation/resources/"+resource+"/claims", resource, "",
		map[string]any{"resource_generation": 1, "expected_revision": 2, "idempotency_key": "candidate-claim"}, 200)
	assignment, ok := claim["assignment"].(map[string]any)
	if !ok || assignment["task_id"] != "task-legitimate" {
		t.Fatalf("legitimate task was starved: %v", claim)
	}
	var remaining int64
	if err := a.DB.Model(&Execution{}).Where("source_application = ? AND state = ?", "ops-p3-config", "QUEUED").Count(&remaining).Error; err != nil || remaining != 125 {
		t.Fatalf("legacy tasks changed or dispatched: remaining=%d err=%v", remaining, err)
	}
}

func TestPostgresSharedQueueProbeSkipsMalformedAndLegacy(t *testing.T) {
	a, brand := armSeed(t)
	for i := 0; i < 125; i++ {
		row := Execution{ID: fmt.Sprintf("probe-legacy-%03d", i), SourceApplication: "ops-p3-config",
			BrandID: brand, Kind: "SERVER_WORKER", AccountRef: "legacy", State: "QUEUED", Revision: 1,
			ExpiresAt: now().Add(time.Hour), CreatedAt: now().Add(-time.Hour),
			Envelope: map[string]any{"application_id": clearanceWorkspaceApplication}}
		if err := a.DB.Create(&row).Error; err != nil {
			t.Fatal(err)
		}
	}
	if err := a.DB.Exec("UPDATE executions SET envelope = ? WHERE id = ?", "{", "probe-legacy-000").Error; err != nil {
		t.Fatal(err)
	}
	body := armBody(brand, "probe-valid")
	row := Execution{ID: "probe-valid", SourceApplication: "ops-p1-data", BrandID: brand,
		Kind: "SERVER_WORKER", AccountRef: "valid", State: "QUEUED", Revision: 1,
		ExpiresAt: now().Add(time.Hour), CreatedAt: now(), Envelope: body}
	if err := a.DB.Create(&row).Error; err != nil {
		t.Fatal(err)
	}
	query := a.DB.Model(&Execution{}).Where("state = ? AND kind = ? AND expires_at > ?", "QUEUED", "SERVER_WORKER", now())
	got, err := postgresSharedQueueCandidates(query)
	if err != nil || len(got) != 1 || got[0].ID != row.ID {
		t.Fatalf("probe did not select only the ordinary task: count=%d err=%v", len(got), err)
	}
}
