package core

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"
)

const identityEndpoint = "/employees/user/feishu-identity"

func identityFixture(t *testing.T) *App {
	t.Helper()
	a := selfNotificationFixture(t)
	if err := MigrateFeishuEmployeeIdentities(a.DB); err != nil {
		t.Fatal(err)
	}
	return a
}

func trustedNumber(t *testing.T, a *App, id, number string) {
	t.Helper()
	if err := a.DB.Create(&TrustedEmployeeNumber{EmployeeID: id, EmployeeNumber: number, VerifiedAt: now(), Active: true}).Error; err != nil {
		t.Fatal(err)
	}
}

func TestFeishuIdentityVerifiedLoginAndExactRevocation(t *testing.T) {
	a := identityFixture(t)
	calls := 0
	lookup := func(_ context.Context, number string) (string, string) {
		calls++
		if number != "0017" {
			t.Fatalf("unexpected number %q", number)
		}
		return "ou_synthetic_self", ""
	}
	login := func() {
		t.Helper()
		if err := a.linkFeishuAfterLogin(context.Background(), "user", lookup); err != nil {
			t.Fatal(err)
		}
	}
	login()
	if calls != 0 {
		t.Fatal("queried directory without verified number")
	}
	trustedNumber(t, a, "user", "0017")
	login()
	login()
	requestIDCall(t, a, "GET", identityEndpoint, "user", "", nil, 403)
	w, v := requestIDCall(t, a, "GET", identityEndpoint, "admin", "", nil, 200)
	if v["status"] != "BOUND" || v["employee_number"] != "0017" || v["revision"] != float64(2) || strings.Contains(w.Body.String(), "ou_") {
		t.Fatal(w.Body)
	}
	payload := map[string]any{"binding_id": v["binding_id"], "expected_revision": v["revision"]}
	requestIDCall(t, a, "POST", identityEndpoint+"/revoke", "user", "", payload, 403)
	requestIDCall(t, a, "POST", identityEndpoint+"/revoke", "admin", "", map[string]any{"binding_id": selfBindingID, "expected_revision": 2}, 409)
	_, v = requestIDCall(t, a, "POST", identityEndpoint+"/revoke", "admin", "", payload, 200)
	if v["status"] != "REVOKED" || v["binding_id"] != "" {
		t.Fatal(v)
	}
	requestIDCall(t, a, "POST", identityEndpoint+"/revoke", "admin", "", payload, 409)
	login()
	if calls != 2 {
		t.Fatal("revoked account rechecked at login")
	}
	if _, reason, err := a.notificationIdentityInfo(a.DB, "user"); reason != "REVOKED" || err != nil {
		t.Fatal(reason, err)
	}
	var scoped TaskNotificationRecipientBinding
	if err := a.DB.Take(&scoped, "id = ?", immediateNotificationRecipient).Error; err != nil || !scoped.Active {
		t.Fatal("unrelated scoped contact changed", err)
	}
	var events []AuditEvent
	if err := a.DB.Find(&events, "action LIKE ?", "employee.feishu.%").Error; err != nil || len(events) != 2 {
		t.Fatal(events, err)
	}
	for _, e := range events {
		raw, _ := json.Marshal(e.Details)
		if strings.Contains(string(raw), "ou_") || strings.Contains(string(raw), `"0017"`) {
			t.Fatal("sensitive audit details")
		}
	}
}

func TestFeishuIdentityConflictsAndDisabled(t *testing.T) {
	for _, tc := range []struct {
		name, status string
		calls        int
	}{
		{"duplicateHR", "CONFLICT", 0}, {"otherEmployee", "CONFLICT", 1}, {"otherBinding", "CONFLICT", 1}, {"unverified", "NO_NUMBER", 0}, {"inactive", "DISABLED", 0},
		{"NO_PERMISSION", "NO_PERMISSION", 1}, {"UNBOUND", "UNBOUND", 1}, {"CONFLICT", "CONFLICT", 1}, {"DISABLED", "DISABLED", 1}, {"UNAVAILABLE", "UNAVAILABLE", 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			a := identityFixture(t)
			trustedNumber(t, a, "user", "0017")
			reason := ""
			switch tc.name {
			case "duplicateHR":
				trustedNumber(t, a, "admin", "0017")
			case "otherEmployee":
				if err := a.DB.Create(&TaskNotificationRecipientBinding{ID: selfBindingID, EmployeeID: "admin", Kind: "person", ProviderApplicationID: "fixture-app", ProviderID: "ou_synthetic_match", Name: "Synthetic", Active: true}).Error; err != nil {
					t.Fatal(err)
				}
			case "otherBinding":
				addSelfBinding(t, a)
			case "unverified":
				if err := a.DB.Model(&TrustedEmployeeNumber{}).Where("employee_id = ?", "user").Update("verified_at", time.Time{}).Error; err != nil {
					t.Fatal(err)
				}
			case "inactive":
				if err := a.DB.Model(&TrustedEmployeeNumber{}).Where("employee_id = ?", "user").Update("active", false).Error; err != nil {
					t.Fatal(err)
				}
			default:
				reason = tc.status
			}
			calls := 0
			if err := a.linkFeishuAfterLogin(context.Background(), "user", func(context.Context, string) (string, string) { calls++; return "ou_synthetic_match", reason }); err != nil {
				t.Fatal(err)
			}
			_, got, err := a.notificationIdentityInfo(a.DB, "user")
			if err != nil || got != tc.status || calls != tc.calls {
				t.Fatal(got, err, calls)
			}
			var count int64
			if err := feishuPersonBindings(a.DB, "fixture-app").Where("employee_id = ? AND provider_id = ?", "user", "ou_synthetic_match").Count(&count).Error; err != nil || count != 0 {
				t.Fatal(count, err)
			}
		})
	}
}

func TestFeishuIdentityUpgradeAndAdminReceipts(t *testing.T) {
	a := selfNotificationFixture(t)
	addSelfBinding(t, a)
	for i := 0; i < 2; i++ {
		if _, reason, err := a.notificationIdentityInfo(a.DB, "user"); err != nil || reason != "" {
			t.Fatal(reason, err)
		}
		if err := MigrateFeishuEmployeeIdentities(a.DB); err != nil {
			t.Fatal(err)
		}
		if err := Migrate(a.DB); err != nil {
			t.Fatal(err)
		}
	}
	a = appWithReceipts(t, a)
	const body = `{"expected_revision":1,"binding_id":"` + selfBindingID + `"}`
	const path = "/api/core/v1" + identityEndpoint + "/revoke"
	requireReceiptHTTP(t, receiptHTTP(a, "POST", path, "admin", testReceiptID, testReceiptKey, body), 200, "REVOKED")
	requireReceiptHTTP(t, receiptHTTP(a, "POST", path, "admin", testReceiptID, testReceiptKey, body), 200, "COMMITTED")
}

func TestFeishuIdentityLoginCannotUndoConcurrentRevoke(t *testing.T) {
	a := identityFixture(t)
	addSelfBinding(t, a)
	trustedNumber(t, a, "user", "0017")
	if err := a.linkFeishuAfterLogin(context.Background(), "user", func(context.Context, string) (string, string) {
		requestIDCall(t, a, "POST", identityEndpoint+"/revoke", "admin", "", map[string]any{"binding_id": selfBindingID, "expected_revision": 1}, 200)
		return "ou_synthetic_self", ""
	}); err != nil {
		t.Fatal(err)
	}
	if _, reason, err := a.notificationIdentityInfo(a.DB, "user"); reason != "REVOKED" || err != nil {
		t.Fatal(reason, err)
	}
}

func TestFeishuIdentityEmployeeDisabledAndRecheck(t *testing.T) {
	a := identityFixture(t)
	addSelfBinding(t, a)
	requestIDCall(t, a, "POST", identityEndpoint+"/recheck", "admin", "", map[string]any{"expected_revision": 1, "employee_number": "fake"}, 422)
	requestIDCall(t, a, "POST", identityEndpoint+"/recheck", "admin", "", map[string]any{"expected_revision": 1}, 200)
	requestIDCall(t, a, "PATCH", "/employees/user", "admin", "", map[string]any{"expected_revision": 1, "status": "INACTIVE", "reason": "Synthetic departure"}, 200)
	if _, reason, err := a.notificationIdentityInfo(a.DB, "user"); reason != "DISABLED" || err != nil {
		t.Fatal(reason, err)
	}
	var row TaskNotificationRecipientBinding
	if err := a.DB.Take(&row, "id = ?", selfBindingID).Error; err != nil || row.Active {
		t.Fatal(err, row)
	}
}

func TestFeishuIdentityRemoteDepartureRetiresExistingBinding(t *testing.T) {
	a := identityFixture(t)
	addSelfBinding(t, a)
	requestIDCall(t, a, "POST", identityEndpoint+"/recheck", "admin", "", map[string]any{"expected_revision": 1}, 200)
	trustedNumber(t, a, "user", "0017")
	if err := a.linkFeishuAfterLogin(context.Background(), "user", func(context.Context, string) (string, string) { return "", "DISABLED" }); err != nil {
		t.Fatal(err)
	}
	var row TaskNotificationRecipientBinding
	if err := a.DB.Take(&row, "id = ?", selfBindingID).Error; err != nil || row.Active {
		t.Fatal(err, row)
	}
	if _, reason, err := a.notificationIdentityInfo(a.DB, "user"); reason != "DISABLED" || err != nil {
		t.Fatal(reason, err)
	}
}
