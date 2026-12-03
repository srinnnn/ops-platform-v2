package core

import (
	"fmt"
	"testing"
	"time"
)

func TestPlatformExecutionReadAndAggregate(t *testing.T) {
	a := testApp(t)
	for _, obj := range []any{
		&Brand{ID: "b", Name: "B", Status: "ACTIVE", Epoch: 1},
		&Application{ID: "app", ModuleID: "P1", Name: "A", Active: true, Actions: []string{"view"}},
		&BrandApplication{BrandID: "b", ApplicationID: "app", Active: true},
		&BrandMembership{EmployeeID: "user", BrandID: "b", Active: true, Epoch: 1},
		&ModuleMembership{EmployeeID: "user", BrandID: "b", ModuleID: "P1", Active: true, Epoch: 1},
		&Grant{ID: "g", Status: "ACTIVE", EmployeeID: "user", BrandID: "b", ModuleID: "P1", ApplicationID: "app", Actions: []string{"view"}, Epoch: 1},
	} {
		if err := a.DB.Create(obj).Error; err != nil {
			t.Fatal(err)
		}
	}
	begin := time.Date(2025, 1, 1, 16, 0, 0, 0, time.UTC)
	for i := 0; i < 54; i++ {
		owner := "user"
		if i == 52 {
			owner = "admin"
		}
		at := begin
		if i == 53 {
			at = begin.AddDate(0, 0, 1)
		}
		ex := Execution{ID: fmt.Sprintf("e%02d", i), EmployeeID: owner, BrandID: "b", SourceApplication: "ops-p1-data", CreatedAt: at, ExpiresAt: at.Add(time.Hour), State: "QUEUED", Envelope: map[string]any{"task_id": "task", "application_id": "app", "secret": "private"}}
		if i == 51 {
			delete(ex.Envelope, "application_id")
		}
		if err := a.DB.Create(&ex).Error; err != nil {
			t.Fatal(err)
		}
	}
	call := func(path, actor string, want int) map[string]any {
		_, v := requestIDCall(t, a, "GET", path, actor, "test", nil, want)
		return v
	}
	base := "/me/platform-tasks"
	aPath := "/admin/platform-task-summary?from=2025-01-02&to=2025-01-02"
	first := call(base, "user", 200)
	items := first["items"].([]any)
	if len(items) != 50 || items[0].(map[string]any)["execution_id"] != "e53" || len(items[0].(map[string]any)) != 6 {
		t.Fatal(first)
	}
	page := call(base+"?cursor="+first["next_cursor"].(string), "user", 200)
	if len(page["items"].([]any)) != 2 || page["next_cursor"] != "" {
		t.Fatal(page)
	}
	call(base+"?cursor=e52", "user", 422)
	call(base+"?brand_id=b", "user", 200)
	call(base+"?brand_id=b", "admin", 403)
	call(base+"?brand_id=unknown", "user", 403)
	if g := call(aPath, "admin", 200); g["total"] != float64(52) || len(g["items"].([]any)) != 1 {
		t.Fatal(g)
	}
	call(aPath, "user", 403)
	call(aPath+"&from=2025-01-01", "admin", 422)
	if e := a.DB.Model(&Grant{}).Where("id = ?", "g").Update("status", "REVOKED").Error; e != nil {
		t.Fatal(e)
	}
	call(base+"?brand_id=b&application_id=app", "user", 403)
	call(base+"?brand_id=b&application_id=missing", "user", 403)
	if list := call(base, "user", 200)["items"].([]any); len(list) != 0 {
		t.Fatal(list)
	}
}
