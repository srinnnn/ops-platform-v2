package core

import (
	"fmt"
	"testing"
	"time"
)

func TestAdminFeedbackStatusFilterBeforePagination(t *testing.T) {
	a := testApp(t)
	if err := MigrateEmployeeFeedback(a.DB); err != nil {
		t.Fatal(err)
	}
	const path = "/admin/feedback"
	createdAt := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	var rows []employeeFeedback
	for i := 0; i < 108; i++ {
		status := "new"
		if i >= 52 {
			status = "resolved"
		}
		if i == 52 {
			status = "reviewing"
		}
		rows = append(rows, employeeFeedback{FeedbackRecord: FeedbackRecord{
			ID: fmt.Sprintf("00000000-0000-4000-8000-%012x", i), Owner: "user", Category: "problem",
			Content: "fixture", Status: status, CreatedAt: createdAt.Add(time.Duration(i) * time.Minute),
		}})
	}
	if err := a.DB.Create(&rows).Error; err != nil {
		t.Fatal(err)
	}
	call := func(suffix, actor string, status int) map[string]any {
		t.Helper()
		_, out := requestIDCall(t, a, "GET", path+suffix, actor, "", nil, status)
		return out
	}
	assertPage := func(response map[string]any, wantStatus string, wantRows int) {
		t.Helper()
		items := response["items"].([]any)
		if len(items) != wantRows {
			t.Fatalf("got %d results, want %d", len(items), wantRows)
		}
		for _, item := range items {
			row := item.(map[string]any)
			if row["status"] != wantStatus || row["owner"] != nil {
				t.Fatalf("unexpected feedback state or owner disclosure: %#v", row)
			}
		}
	}
	assertPage(call("", "admin", 200), "resolved", 50)
	first := call("?status=new", "admin", 200)
	assertPage(first, "new", 50)
	if got := first["items"].([]any)[0].(map[string]any)["id"]; got != rows[51].ID {
		t.Fatalf("unexpected first feedback: %v", got)
	}
	if first["next_cursor"] != rows[2].ID {
		t.Fatalf("unexpected cursor: %v", first["next_cursor"])
	}
	last := call("?status=new&cursor="+rows[2].ID, "admin", 200)
	assertPage(last, "new", 2)
	if last["next_cursor"] != "" {
		t.Fatal("final page must not have a cursor")
	}
	assertPage(call("?status=reviewing", "admin", 200), "reviewing", 1)
	call("?status=new&cursor="+rows[52].ID, "admin", 422)
	call("?status=unknown", "admin", 422)
	call("?status=", "admin", 422)
	call("?status=new&status=resolved", "admin", 422)
	call("?status=new", "user", 403)
}
