package logging

import (
	"strings"
	"testing"
)

func TestLoginLogFieldBoundary(t *testing.T) {
	l := logger(t, config(t))
	id := strings.Repeat("b", 32)
	detail := LoginDetail{Stage: "callback", Reason: "cookie_missing", Correlation: strings.Repeat("c", 32)}
	for _, d := range []LoginDetail{detail, {Stage: "callback", Reason: "raw-cookie"}, {Stage: "callback", Reason: "cookie_missing", Correlation: "raw-state"}} {
		if err := l.LogLogin(Warn, id, d); err != nil {
			t.Fatal(err)
		}
	}
	got := rows(t, l.path(Warn))
	if len(got) != 3 || got[0]["login_reason"] != "cookie_missing" || got[0]["attempt_id"] != detail.Correlation || got[0]["employee_resolved"] != false || got[0]["request_id"] != id {
		t.Fatal(got)
	}
	for _, row := range got[1:] {
		if len(row) != 5 || row["login_reason"] != nil || row["attempt_id"] != nil {
			t.Fatal(row)
		}
	}
}
