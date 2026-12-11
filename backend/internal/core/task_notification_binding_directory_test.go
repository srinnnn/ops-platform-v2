package core

import "testing"

func TestTaskNotificationBindingDirectoryIsScoped(t *testing.T) {
	a := notificationFixture(t)
	// Legacy scoped contacts remain searchable; they no longer imply self identity.
	if err := a.DB.Model(&TaskNotificationRecipientBinding{}).Where("id = ?", immediateNotificationRecipient).
		Updates(map[string]any{"brand_id": "nb", "application_id": "na"}).Error; err != nil {
		t.Fatal(err)
	}
	path := "/me/task-notification-recipients?brand_id=nb&application_id=na&kind=person&q="
	requestIDCall(t, a, "GET", path+"合成", "user", "", nil, 200)
	result, err := a.readTaskNotificationBindings(a.DB, "user", "nb", "na", "person", "合成")
	if err != nil || result.State != "AVAILABLE" || len(result.Items) != 1 || result.Items[0].ID != "a1111111-1111-4111-8111-111111111111" {
		t.Fatalf("unexpected scoped directory %+v error=%v", result, err)
	}
	for _, scope := range [][3]string{{"other", "nb", "na"}, {"user", "other", "na"}, {"user", "nb", "other"}} {
		result, err := a.readTaskNotificationBindings(a.DB, scope[0], scope[1], scope[2], "person", "合成")
		if err != nil || len(result.Items) != 0 {
			t.Fatalf("cross-scope recipient leaked %+v", result)
		}
	}
	if err := a.DB.Model(&TaskNotificationRecipientBinding{}).Where("employee_id = ?", "user").Update("active", false).Error; err != nil {
		t.Fatal(err)
	}
	result, err = a.readTaskNotificationBindings(a.DB, "user", "nb", "na", "person", "合成")
	if err != nil || len(result.Items) != 0 {
		t.Fatal("revoked recipient remained visible")
	}
}
