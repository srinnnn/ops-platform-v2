package core

import (
	"testing"
	"time"
)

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
	f.app.Config.PortableReviewSessions = true
	if digest(get()) != digest(rows) {
		t.Fatal("enabling dispatch must not affect the public registration list")
	}
	if got := f.send(t, "GET", view+"&brand_id=demo&application_id=demo", nil, true, "", "", "").Code; got != 403 {
		t.Fatalf("an unapproved dispatch scope returned %d", got)
	}
	off := employeeDeviceFixture(t, true)
	if got := off.send(t, "GET", view, nil, true, "", "", "").Code; got != 404 {
		t.Fatalf("disabled browser endpoint returned %d", got)
	}
}

func TestEmployeeDeviceRegistrationVisibility(t *testing.T) {
	const list = "/api/core/v1/me/device-bindings?client=chrome"
	for _, tc := range []struct {
		name     string
		resource bool
		column   string
		value    any
	}{
		{"quarantined", true, "state", "QUARANTINED"},
		{"revoked resource", true, "state", "REVOKED"},
		{"replaced resource", true, "generation", 99},
		{"different owner", true, "employee_id", "admin"},
		{"unredeemed", false, "redeemed_at", nil},
		{"revoked binding", false, "revoked", true},
		{"expired", false, "expires_at", now().Add(-time.Hour)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := employeeDeviceFixture(t)
			refresh, _ := enrollChrome(t, f, true)
			read := func() []any {
				t.Helper()
				return deviceResponse(t, f.send(t, "GET", list, nil, true, "", "", ""), 200)["items"].([]any)
			}
			rows := read()
			if len(rows) != 1 {
				t.Fatal("expected an offline registration")
			}
			row := rows[0].(map[string]any)
			if row["scheduled_reviews"] != true || row["client"] != "chrome" {
				t.Fatal("long-term registration lost")
			}
			var model any = &employeeDeviceBinding{}
			id := row["binding_id"]
			if tc.resource {
				model, id = &Resource{}, row["resource_id"]
			}
			update := f.app.DB.Model(model).Where("id = ?", id).Update(tc.column, tc.value)
			if update.Error != nil || update.RowsAffected != 1 {
				t.Fatalf("cannot set up invalid registration: %v", update.Error)
			}
			if len(read()) != 0 {
				t.Fatal("invalid registration is still visible")
			}
			reply := f.send(t, "POST", "/api/core/v1/device-bindings/refresh",
				map[string]string{"refresh_token": refresh}, false, "", "", "")
			if reply.Code != 401 && reply.Code != 403 {
				t.Fatalf("invalid registration refresh returned %d", reply.Code)
			}
			if reply.Header().Get("Cache-Control") != "no-store" {
				t.Fatal("refresh rejection must not be cached")
			}
		})
	}
}
