package core

import (
	"net/http"
	"net/url"
	"testing"
)

func TestAuditReadRetainsFilterPermissionsAndCursorScope(t *testing.T) {
	app := testApp(t)
	makeEvent := func(id, brand string) AuditEvent {
		return AuditEvent{ID: id, EventID: id, Source: "synthetic", ActorID: "admin", BrandID: brand, ApplicationID: "daily", OccurredAt: now(), ReceivedAt: now()}
	}
	events := []AuditEvent{makeEvent("b", "brand-a"), makeEvent("a", "brand-a"), makeEvent("c", "brand-b")}
	if err := app.DB.Create(&events).Error; err != nil {
		t.Fatal(err)
	}
	path := "/audit-events?limit=1&brand_id=brand-a&actor_id=admin&application_id=daily"
	mgRequest(t, app, http.MethodGet, path, "user", "", nil, 403)
	mgRequest(t, app, http.MethodGet, "/audit-events?brand_id=%2F", "admin", "", nil, 422)

	first := mgRequest(t, app, http.MethodGet, path, "admin", "", nil, 200)
	if items := first["items"].([]any); len(items) != 1 || items[0].(map[string]any)["receipt_id"] != "a" {
		t.Fatalf("unexpected first page: %v", items)
	}
	next := path + "&cursor=" + url.QueryEscape(first["next_cursor"].(string))
	second := mgRequest(t, app, http.MethodGet, next, "admin", "", nil, 200)
	if items := second["items"].([]any); len(items) != 1 || items[0].(map[string]any)["receipt_id"] != "b" || second["next_cursor"] != nil {
		t.Fatalf("unexpected second page: %v", second)
	}
	inserted := makeEvent("d", "brand-a")
	if err := app.DB.Create(&inserted).Error; err != nil {
		t.Fatal(err)
	}
	mgRequest(t, app, http.MethodGet, next, "admin", "", nil, 422)
}
