package core

import (
	"encoding/json"
	"net/http"
	"testing"
	"time"
)

// validationFixture uses the real local PG models but installs the optional
// schedule table directly. Validate its shape and add only this synthetic
// fixture's ledger entry; this is a read-projection test, not a migration test.
func scheduledProjectionFixture(t *testing.T) *App {
	t.Helper()
	a := validationFixture(t)
	if err := validateScheduleSchema(a.DB); err != nil {
		t.Fatal(err)
	}
	if err := a.DB.Create(&SchemaMigration{Version: scheduleSchema, AppliedAt: now()}).Error; err != nil {
		t.Fatal(err)
	}
	return a
}

func readScheduledProjection(t *testing.T, a *App, suffix string) []map[string]any {
	t.Helper()
	response := receiptReadRequest(a, "admin", "GET", "/api/core/v1/me/platform-tasks"+suffix, "")
	requireReceiptHTTP(t, response, http.StatusOK, "")
	var page struct {
		Items []map[string]any `json:"items"`
	}
	if err := json.Unmarshal(response.Body.Bytes(), &page); err != nil {
		t.Fatal(err)
	}
	return page.Items
}

func TestPlatformTaskScheduledForAllEmployeeViews(t *testing.T) {
	a := scheduledProjectionFixture(t)
	due := now().UTC().Add(30 * 24 * time.Hour).Truncate(time.Microsecond)
	ex := validationCreate(t, a, "projection-future-schedule", false, &due)
	for _, suffix := range []string{"", "?status=scheduled", "?status=pending", "?view=tasks&include_counts=true", "?view=tasks&module_id=P1"} {
		rows := readScheduledProjection(t, a, suffix)
		if len(rows) != 1 || rows[0]["execution_id"] != ex.ID || rows[0]["scheduled_for"] != due.Format(time.RFC3339Nano) {
			t.Fatalf("view %q lost authoritative schedule time: %v", suffix, rows)
		}
	}
	// Historical read remains available when the isolated execution config is
	// disabled; this projection must not activate dispatch or alter the schedule.
	a.Config.PlatformValidation = nil
	rows := readScheduledProjection(t, a, "?status=scheduled")
	if len(rows) != 1 || rows[0]["scheduled_for"] != due.Format(time.RFC3339Nano) {
		t.Fatal(rows)
	}
	var persisted Execution
	if err := a.DB.Take(&persisted, "id = ?", ex.ID).Error; err != nil {
		t.Fatal(err)
	}
	if digest(ex) != digest(persisted) {
		t.Fatal("schedule projection changed execution")
	}
	var schedule reviewSchedule
	if err := a.DB.Take(&schedule, "execution_id = ?", ex.ID).Error; err != nil {
		t.Fatal(err)
	}
	if schedule.Status != "SCHEDULED" || !schedule.DueAt.Equal(due) {
		t.Fatal("schedule projection dispatched or changed plan")
	}
}

func TestPlatformTaskScheduledForRejectsMismatchedScheduleBinding(t *testing.T) {
	a := scheduledProjectionFixture(t)
	due := now().UTC().Add(time.Hour).Truncate(time.Microsecond)
	ex := validationCreate(t, a, "projection-schedule-binding", false, &due)
	var original reviewSchedule
	if err := a.DB.Take(&original, "execution_id = ?", ex.ID).Error; err != nil {
		t.Fatal(err)
	}
	for _, kind := range []string{"employee", "execution", "brand", "application", "task", "status"} {
		t.Run(kind, func(t *testing.T) {
			row := original
			switch kind {
			case "employee":
				row.EmployeeID = "other"
			case "execution":
				row.ExecutionID = "other"
			case "brand":
				row.BrandID = "other"
			case "application":
				row.ApplicationID = "other"
			case "task":
				row.TaskID = "other"
			case "status":
				row.Status = "CANCELLED"
			}
			if err := a.DB.Save(&row).Error; err != nil {
				t.Fatal(err)
			}
			rows := readScheduledProjection(t, a, "?view=tasks")
			if len(rows) != 1 || rows[0]["scheduled_for"] != nil {
				t.Fatalf("mismatched %s schedule time exposed: %v", kind, rows)
			}
			if err := a.DB.Save(&original).Error; err != nil {
				t.Fatal(err)
			}
		})
	}
	if err := a.DB.Model(&Execution{}).Where("id = ?", ex.ID).Update("state", "QUEUED").Error; err != nil {
		t.Fatal(err)
	}
	if rows := readScheduledProjection(t, a, ""); len(rows) != 1 || rows[0]["scheduled_for"] != nil {
		t.Fatal("non-scheduled execution borrowed a schedule time", rows)
	}
}

func TestPlatformTaskScheduledForMissingOptionalMigrationIsReadOnly(t *testing.T) {
	a := platformTaskFixture(t)
	ex := Execution{ID: "missing-schedule-schema", EmployeeID: "user", BrandID: "b", SourceApplication: "ops-p1-data", State: "SCHEDULED", CreatedAt: now(), Envelope: map[string]any{"task_id": "plan", "application_id": "app"}}
	if err := a.DB.Create(&ex).Error; err != nil {
		t.Fatal(err)
	}
	response := receiptReadRequest(a, "user", "GET", "/api/core/v1/me/platform-tasks?view=tasks", "")
	requireReceiptHTTP(t, response, http.StatusOK, "")
	if a.DB.Migrator().HasTable(&reviewSchedule{}) {
		t.Fatal("read installed optional schedule schema")
	}
}
