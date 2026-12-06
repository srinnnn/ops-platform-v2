package core

import (
	"errors"
	"strings"
	"testing"

	"gorm.io/gorm"
)

func TestEmployeeFeedbackWorkflow(t *testing.T) {
	a := testApp(t)
	if err := MigrateEmployeeFeedback(a.DB); err != nil {
		t.Fatal(err)
	}
	if err := Migrate(a.DB); err != nil {
		t.Fatal(err)
	}
	if err := MigrateEmployeeFeedback(a.DB); err != nil {
		t.Fatal(err)
	}
	const own = "/me/feedback"
	const admin = "/admin/feedback"
	const id = "657984de-2781-41b5-a7a5-93099dcc83a5"
	call := func(method, path, actor string, body any, want int) map[string]any {
		_, out := requestIDCall(t, a, method, path, actor, "test", body, want)
		if _, ok := out["owner"]; ok {
			t.Fatal("owner disclosed")
		}
		return out
	}
	msg := map[string]string{"id": id, "category": "problem", "content": "  fixture  "}
	for i := 0; i < 2; i++ {
		row := call("POST", own, "user", msg, 200)
		if row["content"] != "fixture" || row["status"] != "new" {
			t.Fatal(row)
		}
	}
	call("POST", own, "admin", msg, 409)
	call("GET", admin, "user", nil, 403)
	if n := len(call("GET", own, "admin", nil, 200)["items"].([]any)); n != 0 {
		t.Fatal(n)
	}
	call("GET", own+"?cursor="+id, "admin", nil, 422)
	if rows := call("GET", admin, "admin", nil, 200)["items"].([]any); len(rows) != 1 || rows[0].(map[string]any)["id"] != id {
		t.Fatal(rows)
	}
	pending := map[string]string{"status": "reviewing", "reply": ""}
	call("PATCH", admin+"/"+id, "user", pending, 403)
	call("PATCH", admin+"/"+id, "admin", pending, 200)
	call("PATCH", admin+"/"+id, "admin", pending, 200)
	if row := call("GET", own, "user", nil, 200)["items"].([]any)[0].(map[string]any); row["reply"] != "" {
		t.Fatal(row)
	}
	call("PATCH", admin+"/"+id, "admin", map[string]string{"status": "resolved", "reply": "fixed"}, 200)
	call("PATCH", admin+"/"+id, "admin", pending, 409)
	var creates, updates int64
	if err := a.DB.Model(&AuditEvent{}).Where("action = ?", "feedback.create").Count(&creates).Error; err != nil {
		t.Fatal(err)
	}
	if err := a.DB.Model(&AuditEvent{}).Where("action = ?", "feedback.update").Count(&updates).Error; err != nil {
		t.Fatal(err)
	}
	if creates != 1 || updates != 2 {
		t.Fatalf("unexpected audit counts: create=%d update=%d", creates, updates)
	}
	msg["content"] = strings.Repeat("字", 2001)
	call("POST", own, "user", msg, 422)
}

func TestFeedbackOwnerScopeRedaction(t *testing.T) {
	a := testApp(t)
	if err := MigrateEmployeeFeedback(a.DB); err != nil {
		t.Fatal(err)
	}
	for _, obj := range []any{
		&Brand{ID: "brand-c", Name: "Private brand", Status: "ACTIVE", Epoch: 1},
		&Application{ID: "app-c", ModuleID: "P1", Name: "Private app", Active: true, Actions: []string{"view"}},
		&BrandApplication{BrandID: "brand-c", ApplicationID: "app-c", Active: true},
		&BrandMembership{Confirmed: true, EmployeeID: "user", BrandID: "brand-c", Active: true, Epoch: 1},
		&ModuleMembership{Confirmed: true, EmployeeID: "user", BrandID: "brand-c", ModuleID: "P1", Active: true, Epoch: 1},
		&Grant{StartsAt: syntheticGrantStart(), ID: "grant-c", EmployeeID: "user", BrandID: "brand-c", ModuleID: "P1", ApplicationID: "app-c", Actions: []string{"view"}, Epoch: 1, Status: "ACTIVE"},
		&employeeFeedback{FeedbackRecord: FeedbackRecord{ID: "657984de-2781-41b5-a7a5-93099dcc8311", Owner: "user", Category: "problem", Content: "private content", Reply: "private reply", Status: "resolved", CreatedAt: now()}, BrandID: "brand-c", ApplicationID: "app-c", BrandName: "Private brand", ApplicationName: "Private app"},
		&employeeFeedback{FeedbackRecord: FeedbackRecord{ID: "657984de-2781-41b5-a7a5-93099dcc8312", Owner: "admin", Category: "problem", Content: "other employee", Status: "new", CreatedAt: now()}},
	} {
		if err := a.DB.Create(obj).Error; err != nil {
			t.Fatal(err)
		}
	}
	call := func(actor, path string, status int) map[string]any {
		_, out := requestIDCall(t, a, "GET", path, actor, "test", nil, status)
		return out
	}
	const path = "/me/feedback"
	rows := call("user", path, 200)["items"].([]any)
	if len(rows) != 1 || rows[0].(map[string]any)["content"] != "private content" {
		t.Fatal(rows)
	}
	call("user", path+"?cursor=657984de-2781-41b5-a7a5-93099dcc8312", 422)
	if err := a.DB.Model(&Grant{}).Where("id = ?", "grant-c").Update("status", "REVOKED").Error; err != nil {
		t.Fatal(err)
	}
	row := call("user", path, 200)["items"].([]any)[0].(map[string]any)
	if row["scope_redacted"] != true || row["status"] != "resolved" {
		t.Fatal(row)
	}
	for _, key := range []string{"category", "content", "reply", "brand_id", "brand_name", "application_id", "application_name"} {
		if _, ok := row[key]; ok {
			t.Fatalf("redaction leaked %s", key)
		}
	}
	brandOnly := employeeFeedback{FeedbackRecord: FeedbackRecord{ID: "657984de-2781-41b5-a7a5-93099dcc8313", Owner: "user", Category: "suggestion", Content: "brand private", Status: "reviewing", CreatedAt: now()}, BrandID: "brand-c", BrandName: "Private brand"}
	if err := a.DB.Create(&brandOnly).Error; err != nil {
		t.Fatal(err)
	}
	if err := a.DB.Model(&BrandMembership{}).Where("employee_id = ? AND brand_id = ?", "user", "brand-c").Update("active", false).Error; err != nil {
		t.Fatal(err)
	}
	for _, item := range call("user", path, 200)["items"].([]any) {
		value := item.(map[string]any)
		if value["id"] == brandOnly.ID && (value["scope_redacted"] != true || value["content"] != nil || value["brand_id"] != nil) {
			t.Fatal(value)
		}
	}
	admin := call("admin", "/admin/feedback", 200)["items"].([]any)
	if len(admin) != 3 {
		t.Fatal(admin)
	}
	for _, item := range admin {
		value := item.(map[string]any)
		if value["id"] == brandOnly.ID && (value["content"] != "brand private" || value["brand_id"] != "brand-c") {
			t.Fatal(value)
		}
	}
	if err := a.DB.Callback().Query().Before("gorm:query").Register("test:feedback_app_failure", func(tx *gorm.DB) {
		if tx.Statement.Table == "applications" {
			tx.AddError(errors.New("synthetic-private-detail"))
		}
	}); err != nil {
		t.Fatal(err)
	}
	call("user", path, 503)
}

func TestFeedbackScopeUpgradeAndAuthorization(t *testing.T) {
	a := testApp(t)
	if err := installTaskWorkspaceSchema(a.DB, &FeedbackRecord{}, feedbackSchema, validateFeedbackSchema); err != nil {
		t.Fatal(err)
	}
	const oldID = "657984de-2781-41b5-a7a5-93099dcc83a4"
	const newID = "657984de-2781-41b5-a7a5-93099dcc83a5"
	old := FeedbackRecord{ID: oldID, Owner: "user", Category: "problem", Content: "platform", Status: "new", CreatedAt: now()}
	if err := a.DB.Create(&old).Error; err != nil {
		t.Fatal(err)
	}
	if err := MigrateEmployeeFeedback(a.DB); err != nil {
		t.Fatal(err)
	}
	for _, obj := range []any{
		&Brand{ID: "brand-b", Name: "Brand B", Status: "ACTIVE", Epoch: 1},
		&Application{ID: "app-b", ModuleID: "P1", Name: "Daily", Active: true, Actions: []string{"view"}},
		&BrandApplication{BrandID: "brand-b", ApplicationID: "app-b", Active: true},
		&BrandMembership{Confirmed: true, EmployeeID: "user", BrandID: "brand-b", Active: true, Epoch: 1},
		&ModuleMembership{Confirmed: true, EmployeeID: "user", BrandID: "brand-b", ModuleID: "P1", Active: true, Epoch: 1},
		&Grant{StartsAt: syntheticGrantStart(), ID: "g", Status: "ACTIVE", EmployeeID: "user", BrandID: "brand-b", ModuleID: "P1", ApplicationID: "app-b", Actions: []string{"view"}, Epoch: 1},
	} {
		if err := a.DB.Create(obj).Error; err != nil {
			t.Fatal(err)
		}
	}
	const own = "/me/feedback"
	call := func(method, path, actor string, body any, code int) map[string]any {
		_, r := requestIDCall(t, a, method, path, actor, "case", body, code)
		return r
	}
	rows := call("GET", own, "user", nil, 200)["items"].([]any)
	if len(rows) != 1 || rows[0].(map[string]any)["brand_id"] != nil {
		t.Fatal(rows)
	}
	catalog := own + "/applications?brand_id=brand-b"
	for _, path := range []string{catalog, own + "/applications?brand_id=unknown"} {
		if items := call("GET", path, "admin", nil, 200)["items"].([]any); len(items) != 0 {
			t.Fatal(items)
		}
	}
	if items := call("GET", catalog, "user", nil, 200)["items"].([]any); len(items) != 1 || items[0].(map[string]any)["name"] != "Daily" {
		t.Fatal(items)
	}
	msg := map[string]string{"id": "657984de-2781-41b5-a7a5-93099dcc83a7", "category": "suggestion", "content": "test", "brand_id": "brand-b"}
	brandOnly := call("POST", own, "user", msg, 200)
	if brandOnly["brand_name"] != "Brand B" || brandOnly["application_id"] != nil {
		t.Fatal(brandOnly)
	}
	call("POST", own, "user", map[string]string{"id": "657984de-2781-41b5-a7a5-93099dcc83a8", "category": "problem", "content": "x", "brand_id": "unknown"}, 403)
	call("POST", own, "user", map[string]string{"id": "657984de-2781-41b5-a7a5-93099dcc83a9", "category": "problem", "content": "x", "application_id": "app-b"}, 422)
	msg["id"] = newID
	msg["application_id"] = "app-b"
	call("POST", own, "admin", msg, 403)
	result := call("POST", own, "user", msg, 200)
	if result["brand_name"] != "Brand B" || result["application_name"] != "Daily" {
		t.Fatal(result)
	}
	if err := a.DB.Model(&Brand{}).Where("id = ?", "brand-b").Updates(map[string]any{"status": "DISABLED", "name": "renamed"}).Error; err != nil {
		t.Fatal(err)
	}
	if items := call("GET", catalog, "user", nil, 200)["items"].([]any); len(items) != 0 {
		t.Fatal(items)
	}
	result = call("POST", own, "user", msg, 200)
	if result["scope_redacted"] != true || result["brand_name"] != nil || result["content"] != nil {
		t.Fatal(result)
	}
	msg["application_id"] = "other"
	call("POST", own, "user", msg, 409)
	msg["id"] = "657984de-2781-41b5-a7a5-93099dcc83a6"
	msg["application_id"] = "app-b"
	call("POST", own, "user", msg, 403)
	result = call("PATCH", "/admin/feedback/"+newID, "admin", map[string]string{"reply": "done", "status": "resolved"}, 200)
	if result["application_name"] != "Daily" || result["brand_id"] != "brand-b" {
		t.Fatal(result)
	}
}
