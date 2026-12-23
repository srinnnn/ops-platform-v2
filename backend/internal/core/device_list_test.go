package core

import "testing"

func TestEmployeeDeviceStandaloneBrowserList(t *testing.T) {
	f := employeeDeviceFixture(t)
	if f.app.Config.PortableReviewSessions {
		t.Fatal("fixture requires a standalone employee device")
	}
	const list = "/api/core/v1/me/device-bindings"
	const view = list + "?client=chrome"
	get := func() []any {
		t.Helper()
		reply := f.send(t, "GET", view, nil, true, "", "", "")
		items := deviceResponse(t, reply, 200)["items"].([]any)
		if reply.Header().Get("Cache-Control") != "no-store" {
			t.Fatal("device records must not be cached")
		}
		return items
	}
	if len(get()) != 0 {
		t.Fatal("unexpected browser before registration")
	}
	enrollChrome(t, f, false)
	rows := get()
	if len(rows) != 1 {
		t.Fatal("expected one browser")
	}
	device := rows[0].(map[string]any)
	if device["client"] != "chrome" || device["employee_id"] != "user" || device["redeemed"] != true || device["revoked"] != false {
		t.Fatal("wrong device owner, type or state")
	}
	for _, key := range []string{"ready_brand_ids", "device_bearer", "credential_hash", "login_hash"} {
		if _, present := device[key]; present {
			t.Fatalf("unexpected device field %s", key)
		}
	}
	for _, query := range []string{"", "?client=other", "?client=chrome&client=chrome", "?client=chrome&brand_id=demo", "?client=chrome&application_id=demo"} {
		if got := f.send(t, "GET", list+query, nil, true, "", "", "").Code; got != 404 {
			t.Fatalf("business query %s returned %d", query, got)
		}
	}
	if got := f.send(t, "GET", view, nil, false, "", "", "").Code; got != 401 && got != 403 {
		t.Fatalf("missing login returned %d", got)
	}
	off := employeeDeviceFixture(t, true)
	if got := off.send(t, "GET", view, nil, true, "", "", "").Code; got != 404 {
		t.Fatalf("disabled browser endpoint returned %d", got)
	}
}
