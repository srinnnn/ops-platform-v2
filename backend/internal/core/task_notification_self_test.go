package core

import (
	"context"
	"fmt"
	"strings"
	"testing"

	"github.com/srinnnn/ops-core/internal/feishu"
)

const selfBindingID = "c3333333-3333-4333-8333-333333333333"
const selfPath = "/me/task-notification-self?brand_id=nb&application_id=na"

func selfNotificationFixture(t *testing.T) *App {
	t.Helper()
	a := notificationFixture(t)
	// Keep an authorized personal contact alongside the explicit self mapping.
	if err := a.DB.Model(&TaskNotificationRecipientBinding{}).Where("id = ?", immediateNotificationRecipient).
		Updates(map[string]any{"brand_id": "nb", "application_id": "na"}).Error; err != nil {
		t.Fatal(err)
	}
	return a
}

func TestTaskNotificationScopedContactsRequireSuperadmin(t *testing.T) {
	for _, mode := range []string{"person", "group", "person-demoted", "group-demoted"} {
		t.Run(mode, func(t *testing.T) {
			kind := strings.TrimSuffix(mode, "-demoted")
			a := selfNotificationFixture(t)
			provider := "ou_synthetic_contact"
			if kind == "group" {
				provider = "oc_synthetic_group"
			}
			if err := a.DB.Model(&TaskNotificationRecipientBinding{}).Where("id = ?", immediateNotificationRecipient).
				Updates(map[string]any{"kind": kind, "provider_id": provider}).Error; err != nil {
				t.Fatal(err)
			}
			path := "/me/executions/ne/notifications"
			body := map[string]any{"recipient_id": immediateNotificationRecipient}
			requestIDCall(t, a, "POST", path, "user", "", body, 403)
			if err := a.DB.Model(&Employee{}).Where("id = ?", "user").Update("superadmin", true).Error; err != nil {
				t.Fatal(err)
			}
			requestIDCall(t, a, "POST", path, "user", "", body, 200)
			if strings.HasSuffix(mode, "-demoted") {
				if err := a.DB.Model(&Employee{}).Where("id = ?", "user").Update("superadmin", false).Error; err != nil {
					t.Fatal(err)
				}
			}
			sender := &notificationTestSender{result: feishu.Result{Status: feishu.Accepted, MessageID: "om_synthetic_scoped"}}
			if err := a.RunTaskNotificationPass(context.Background(), sender); err != nil {
				t.Fatal(err)
			}
			var row TaskNotification
			if err := a.DB.First(&row).Error; err != nil {
				t.Fatal(err)
			}
			if !strings.HasSuffix(mode, "-demoted") {
				if sender.calls != 1 || row.Status != "ACCEPTED" {
					t.Fatalf("calls=%d status=%s", sender.calls, row.Status)
				}
			} else if sender.calls != 0 || row.Status != "SUPPRESSED" {
				t.Fatalf("calls=%d status=%s", sender.calls, row.Status)
			}
		})
	}
}

func addSelfBinding(t *testing.T, a *App) TaskNotificationRecipientBinding {
	t.Helper()
	b := TaskNotificationRecipientBinding{ID: selfBindingID, EmployeeID: "user", Kind: "person", ProviderApplicationID: "fixture-app", ProviderID: "ou_synthetic_self", Name: "合成本人", Active: true}
	if err := a.DB.Create(&b).Error; err != nil {
		t.Fatal(err)
	}
	return b
}

func addSelfTarget(t *testing.T, a *App, id string) TaskNotificationRecipientBinding {
	t.Helper()
	if err := a.DB.Create(&Employee{ID: "target", Name: "合成目标员工", Status: "ACTIVE", Revision: 1}).Error; err != nil {
		t.Fatal(err)
	}
	b := TaskNotificationRecipientBinding{ID: id, EmployeeID: "target", Kind: "person", ProviderApplicationID: "fixture-app", ProviderID: "ou_synthetic_target", Name: "合成目标员工", Active: true}
	if err := a.DB.Create(&b).Error; err != nil {
		t.Fatal(err)
	}
	return b
}

func TestTaskNotificationEmployeesRequireSuperadminAndUniqueIdentity(t *testing.T) {
	a := selfNotificationFixture(t)
	b := addSelfTarget(t, a, "d4444444-4444-4444-8444-444444444444")
	path := "/me/task-notification-employees?brand_id=nb&application_id=na&q=合成"
	requestIDCall(t, a, "GET", path, "user", "", nil, 403)
	if err := a.DB.Model(&Employee{}).Where("id = ?", "user").Update("superadmin", true).Error; err != nil {
		t.Fatal(err)
	}
	if err := a.DB.Create(&Employee{ID: "unbound", Name: "合成未绑定", Status: "ACTIVE", Revision: 1}).Error; err != nil {
		t.Fatal(err)
	}
	_, body := requestIDCall(t, a, "GET", path, "user", "", nil, 200)
	items := body["items"].([]any)
	if body["state"] != "AVAILABLE" || len(items) != 1 || items[0].(map[string]any)["recipient_id"] != b.ID {
		t.Fatal(body)
	}
	requestIDCall(t, a, "GET", strings.Replace(path, "brand_id=nb", "brand_id=missing", 1), "user", "", nil, 404)
	b.ID = "e5555555-5555-4555-8555-555555555555"
	if err := a.DB.Create(&b).Error; err != nil {
		t.Fatal(err)
	}
	_, body = requestIDCall(t, a, "GET", path, "user", "", nil, 200)
	if len(body["items"].([]any)) != 0 {
		t.Fatal("ambiguous employee identity was offered")
	}
}

func TestTaskNotificationEmployeesPagination(t *testing.T) {
	a := selfNotificationFixture(t)
	if err := a.DB.Model(&Employee{}).Where("id = ?", "user").Update("superadmin", true).Error; err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 22; i++ {
		id := fmt.Sprintf("target-%02d", i)
		if err := a.DB.Create(&Employee{ID: id, Name: fmt.Sprintf("合成目标%02d", i), Status: "ACTIVE", Revision: 1}).Error; err != nil {
			t.Fatal(err)
		}
		b := TaskNotificationRecipientBinding{ID: fmt.Sprintf("%08x-1111-4111-8111-111111111111", i+1), EmployeeID: id, Kind: "person", ProviderApplicationID: "fixture-app", ProviderID: fmt.Sprintf("ou_synthetic_%02d", i), Name: "合成目标", Active: true}
		if err := a.DB.Create(&b).Error; err != nil {
			t.Fatal(err)
		}
	}
	_, body := requestIDCall(t, a, "GET", "/me/task-notification-employees?brand_id=nb&application_id=na&q=合成", "user", "", nil, 200)
	if len(body["items"].([]any)) != 20 || body["has_more"] != true {
		t.Fatal(body)
	}
}

func TestTaskNotificationSuperadminRecipientRecheckedAtSend(t *testing.T) {
	for _, mode := range []string{"normal-forgery", "send", "demoted", "target-inactive", "target-duplicate"} {
		t.Run(mode, func(t *testing.T) {
			a := selfNotificationFixture(t)
			b := addSelfTarget(t, a, "d4444444-4444-4444-8444-444444444444")
			if mode == "normal-forgery" {
				requestIDCall(t, a, "POST", "/me/executions/ne/notifications", "user", "", map[string]any{"recipient_id": b.ID}, 403)
				return
			}
			if err := a.DB.Model(&Employee{}).Where("id = ?", "user").Update("superadmin", true).Error; err != nil {
				t.Fatal(err)
			}
			requestIDCall(t, a, "POST", "/me/executions/ne/notifications", "user", "", map[string]any{"recipient_id": b.ID}, 200)
			switch mode {
			case "demoted":
				if err := a.DB.Model(&Employee{}).Where("id = ?", "user").Update("superadmin", false).Error; err != nil {
					t.Fatal(err)
				}
			case "target-inactive":
				if err := a.DB.Model(&Employee{}).Where("id = ?", "target").Update("status", "INACTIVE").Error; err != nil {
					t.Fatal(err)
				}
			case "target-duplicate":
				b.ID = "e5555555-5555-4555-8555-555555555555"
				if err := a.DB.Create(&b).Error; err != nil {
					t.Fatal(err)
				}
			}
			sender := &notificationTestSender{result: feishu.Result{Status: feishu.Accepted, MessageID: "om_synthetic_superadmin"}}
			if err := a.RunTaskNotificationPass(context.Background(), sender); err != nil {
				t.Fatal(err)
			}
			var row TaskNotification
			if err := a.DB.First(&row).Error; err != nil {
				t.Fatal(err)
			}
			if mode == "send" {
				if sender.calls != 1 || row.Status != "ACCEPTED" {
					t.Fatalf("calls=%d status=%s", sender.calls, row.Status)
				}
			} else if sender.calls != 0 || row.Status != "SUPPRESSED" {
				t.Fatalf("calls=%d status=%s", sender.calls, row.Status)
			}
		})
	}
}

func TestTaskNotificationSelfDirectoryAndScope(t *testing.T) {
	a := selfNotificationFixture(t)
	_, body := requestIDCall(t, a, "GET", selfPath, "user", "", nil, 200)
	if body["state"] != "NOT_CONNECTED" {
		t.Fatal("a scoped personal contact was mistaken for the employee")
	}
	addSelfBinding(t, a)
	response, body := requestIDCall(t, a, "GET", selfPath, "user", "", nil, 200)
	if body["state"] != "AVAILABLE" || response.Header().Get("Cache-Control") != "no-store" {
		t.Fatal(body)
	}
	items, ok := body["items"].([]any)
	if !ok || len(items) != 1 || items[0].(map[string]any)["recipient_id"] != selfBindingID ||
		strings.Contains(response.Body.String(), "ou_synthetic_self") || strings.Contains(response.Body.String(), "provider_application_id") {
		t.Fatal("self response leaked provider identity or returned another contact")
	}
	requestIDCall(t, a, "GET", selfPath, "admin", "", nil, 404)
	requestIDCall(t, a, "GET", selfPath+"&employee_id=user", "admin", "", nil, 422)
	requestIDCall(t, a, "GET", strings.Replace(selfPath, "brand_id=nb", "brand_id=missing", 1), "user", "", nil, 404)
	if err := a.DB.Model(&Grant{}).Where("id = ?", "ng").Update("status", "REVOKED").Error; err != nil {
		t.Fatal(err)
	}
	requestIDCall(t, a, "GET", selfPath, "user", "", nil, 404)
}

func TestTaskNotificationSelfSharedAcrossAuthorizedBrands(t *testing.T) {
	a := selfNotificationFixture(t)
	addSelfBinding(t, a)
	for _, row := range []any{
		&Brand{ID: "nb2", Name: "另一个合成品牌", Status: "ACTIVE", Epoch: 1},
		&BrandApplication{BrandID: "nb2", ApplicationID: "na", Active: true},
		&BrandMembership{EmployeeID: "user", BrandID: "nb2", Active: true, Confirmed: true, Epoch: 1},
		&ModuleMembership{EmployeeID: "user", BrandID: "nb2", ModuleID: "P1", Active: true, Confirmed: true, Epoch: 1},
		&Grant{ID: "ng2", EmployeeID: "user", BrandID: "nb2", ApplicationID: "na", ModuleID: "P1", Epoch: 1, Status: "ACTIVE", Actions: []string{"view", "execute"}, StartsAt: syntheticGrantStart()},
	} {
		if err := a.DB.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	for _, brand := range []string{"nb", "nb2"} {
		_, body := requestIDCall(t, a, "GET", strings.Replace(selfPath, "brand_id=nb", "brand_id="+brand, 1), "user", "", nil, 200)
		if body["state"] != "AVAILABLE" || body["items"].([]any)[0].(map[string]any)["recipient_id"] != selfBindingID {
			t.Fatal("authorized brands did not share the same explicit self mapping")
		}
		ex := Execution{EmployeeID: "user", BrandID: brand, Envelope: map[string]any{"application_id": "na"}}
		if b, err := a.notificationBinding(a.DB, ex, selfBindingID); err != nil || b.ID != selfBindingID {
			t.Fatalf("self binding not usable for authorized brand: %v", err)
		}
	}
}

func TestTaskNotificationSelfInvalidBindings(t *testing.T) {
	for _, mode := range []string{"duplicate", "wrong-app", "other-person", "group", "half-scope", "invalid-provider", "inactive"} {
		t.Run(mode, func(t *testing.T) {
			a := selfNotificationFixture(t)
			b := addSelfBinding(t, a)
			expected := "NOT_CONNECTED"
			switch mode {
			case "duplicate":
				b.ID = "d4444444-4444-4444-8444-444444444444"
				if err := a.DB.Create(&b).Error; err != nil {
					t.Fatal(err)
				}
				expected = "UNAVAILABLE"
			case "wrong-app":
				b.ProviderApplicationID = "other-app"
			case "other-person":
				b.EmployeeID = "admin"
			case "group":
				b.Kind, b.ProviderID = "group", "oc_synthetic"
			case "half-scope":
				b.BrandID = "nb"
			case "invalid-provider":
				b.ProviderID = "oc_synthetic"
				expected = "UNAVAILABLE"
			case "inactive":
				b.Active = false
			}
			if mode != "duplicate" {
				if err := a.DB.Save(&b).Error; err != nil {
					t.Fatal(err)
				}
			}
			_, body := requestIDCall(t, a, "GET", selfPath, "user", "", nil, 200)
			if body["state"] != expected || len(body["items"].([]any)) != 0 {
				t.Fatal(body)
			}
			var ex Execution
			if err := a.DB.Take(&ex, "id = ?", "ne").Error; err != nil {
				t.Fatal(err)
			}
			if _, err := a.notificationBinding(a.DB, ex, selfBindingID); err == nil {
				t.Fatal("invalid self binding accepted")
			}
		})
	}
}

func TestTaskNotificationSelfRechecksBeforeSend(t *testing.T) {
	for _, mode := range []string{"send", "revoke", "inactive", "duplicate", "wrong-app", "changed-person"} {
		t.Run(mode, func(t *testing.T) {
			a := selfNotificationFixture(t)
			b := addSelfBinding(t, a)
			requestIDCall(t, a, "POST", "/me/executions/ne/notifications", "user", "", map[string]any{"recipient_id": selfBindingID}, 200)
			switch mode {
			case "revoke":
				if err := a.DB.Model(&Grant{}).Where("id = ?", "ng").Update("status", "REVOKED").Error; err != nil {
					t.Fatal(err)
				}
			case "inactive":
				b.Active = false
			case "duplicate":
				b.ID = "d4444444-4444-4444-8444-444444444444"
				if err := a.DB.Create(&b).Error; err != nil {
					t.Fatal(err)
				}
			case "wrong-app":
				b.ProviderApplicationID = "other-app"
			case "changed-person":
				b.ProviderID = "ou_different_person"
			}
			if mode == "inactive" || mode == "wrong-app" || mode == "changed-person" {
				if err := a.DB.Save(&b).Error; err != nil {
					t.Fatal(err)
				}
			}
			sender := &notificationTestSender{result: feishu.Result{Status: feishu.Accepted, MessageID: "om_synthetic_self"}}
			if err := a.RunTaskNotificationPass(context.Background(), sender); err != nil {
				t.Fatal(err)
			}
			if err := a.RunTaskNotificationPass(context.Background(), sender); err != nil {
				t.Fatal(err)
			}
			var row TaskNotification
			if err := a.DB.First(&row).Error; err != nil {
				t.Fatal(err)
			}
			if mode == "send" {
				if sender.calls != 1 || row.Status != "ACCEPTED" {
					t.Fatalf("calls=%d status=%s", sender.calls, row.Status)
				}
			} else if sender.calls != 0 || row.Status != "SUPPRESSED" {
				t.Fatalf("calls=%d status=%s", sender.calls, row.Status)
			}
		})
	}
}
