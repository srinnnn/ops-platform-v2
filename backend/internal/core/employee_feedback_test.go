package core

import (
	"strings"
	"testing"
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
	pending := map[string]string{"status": "reviewing", "reply": "checking"}
	call("PATCH", admin+"/"+id, "user", pending, 403)
	call("PATCH", admin+"/"+id, "admin", pending, 200)
	call("PATCH", admin+"/"+id, "admin", pending, 200)
	if row := call("GET", own, "user", nil, 200)["items"].([]any)[0].(map[string]any); row["reply"] != "checking" {
		t.Fatal(row)
	}
	call("PATCH", admin+"/"+id, "admin", map[string]string{"status": "resolved", "reply": "fixed"}, 200)
	call("PATCH", admin+"/"+id, "admin", pending, 409)
	msg["content"] = strings.Repeat("字", 2001)
	call("POST", own, "user", msg, 422)
}
