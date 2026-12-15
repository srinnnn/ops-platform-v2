package feishu

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"
)

func TestLookupEmployeeAndInteractiveCard(t *testing.T) {
	c, _ := NewClient("fixture", "secret")
	c.token = "synthetic"
	c.expiresAt = time.Now().Add(time.Hour)
	const person = `{"base_info":{"employee_id":"ou_one","active_status":2,"is_resigned":false},"work_info":{"job_number":"0017","staff_status":1}}`
	for _, tc := range []struct{ rows, reason string }{
		{person, ""}, {person + "," + person, "CONFLICT"}, {"", "UNBOUND"}, {strings.Replace(person, "0017", "17", 1), "CONFLICT"},
		{strings.Replace(person, "false", "true", 1), "DISABLED"}, {strings.Replace(person, "active_status", "omitted", 1), "NO_PERMISSION"},
	} {
		c.http.Transport = transportFunc(func(r *http.Request) (*http.Response, error) {
			raw, _ := io.ReadAll(r.Body)
			if r.Method != "POST" || r.URL.Path != "/open-apis/directory/v1/employees/filter" || r.URL.Query().Get("employee_id_type") != "open_id" || !strings.Contains(string(raw), `"value":"\"0017\""`) || !strings.Contains(string(raw), "work_info.job_number") {
				t.Fatal(string(raw))
			}
			return response(`{"code":0,"data":{"employees":[` + tc.rows + `],"page_response":{"has_more":false}}}`), nil
		})
		id, reason := c.LookupEmployee(context.Background(), "0017")
		if reason != tc.reason || (reason == "" && id != "ou_one") || (reason != "" && id != "") {
			t.Fatal(id, reason, tc)
		}
	}
	c.http.Transport = transportFunc(func(r *http.Request) (*http.Response, error) {
		var b map[string]string
		if json.NewDecoder(r.Body).Decode(&b) != nil || b["msg_type"] != "interactive" || b["uuid"] != "delivery" || !strings.Contains(b["content"], "plain_text") || strings.Contains(b["content"], "markdown") || strings.Contains(b["content"], "button") {
			t.Fatal(b)
		}
		return response(`{"code":0,"data":{"message_id":"om_fixture"}}`), nil
	})
	if c.SendCard(context.Background(), "delivery", Recipient{Person, "ou_one"}, "合成任务", "[链接](https://example.invalid)", "").Status != Accepted {
		t.Fatal("card missing")
	}
}
