package core

import (
	"encoding/json"
	"fmt"
	"gorm.io/gorm"
	"net/url"
	"strings"
	"testing"
)

func directoryPG(t *testing.T) (*App, *gorm.DB) {
	t.Helper()
	a, db := localOutcomePostgres(t)
	if err := db.AutoMigrate(&Brand{}, &BrandApplication{}, &BrandMembership{}, &ModuleMembership{}, &Grant{}, &Application{}); err != nil {
		t.Fatal(err)
	}
	receiptReadInsert(t, db, &Brand{ID: "b", Name: "test", Status: "ACTIVE", Epoch: 1}, &Application{ID: "app", ModuleID: "P1", Active: true, Actions: []string{"view", "execute"}}, &BrandApplication{BrandID: "b", ApplicationID: "app", Active: true}, &BrandMembership{EmployeeID: "user", BrandID: "b", Confirmed: true, Active: true, Epoch: 1}, &ModuleMembership{EmployeeID: "user", BrandID: "b", ModuleID: "P1", Confirmed: true, Active: true, Epoch: 1}, &Grant{ID: "g", EmployeeID: "user", BrandID: "b", ModuleID: "P1", ApplicationID: "app", Status: "ACTIVE", Actions: []string{"view", "execute"}, StartsAt: syntheticGrantStart(), Epoch: 1})
	return a, db
}

func TestTaskNotificationDirectoryPG(t *testing.T) {
	a, db := directoryPG(t)
	const base = "/me/task-notification-recipients?brand_id=b&application_id=app&kind="
	const path = base + "person&q=TE"
	check := func(path, state string, n int, more bool) []any {
		t.Helper()
		got := mgRequest(t, a, "GET", path, "user", "", nil, 200)
		rows := got["items"].([]any)
		if len(got) != 3 || got["state"] != state || len(rows) != n || got["has_more"] != more {
			t.Fatal(got)
		}
		return rows
	}
	exec := func(query string, args ...any) {
		t.Helper()
		if err := db.Exec(query, args...).Error; err != nil {
			t.Fatal(err)
		}
	}
	check(path, "NOT_CONNECTED", 0, false)
	mgRequest(t, a, "GET", path, "", "", nil, 401)
	mgRequest(t, a, "GET", path, "admin", "", nil, 404)
	for _, suffix := range []string{"person&q=", "person&q=T", "person&q=%25%25", "team&q=te", "person&q=te&q=st", "person&q=te&employee_id=admin"} {
		mgRequest(t, a, "GET", base+suffix, "user", "", nil, 422)
	}
	a.Config.TaskNotificationDirectoryView = true
	check(path, "UNAVAILABLE", 0, false)
	exec("CREATE TABLE synthetic_directory(employee_id TEXT,brand_id TEXT,module_id TEXT,application_id TEXT,kind TEXT,complete BOOL,recipients JSONB)")
	exec("CREATE VIEW public.ops_task_notification_directories AS SELECT * FROM synthetic_directory")
	exec("INSERT INTO synthetic_directory VALUES ('admin','b','P1','app','person',true,'[]'),('user','other','P1','app','person',true,'[]'),('user','b','P4','app','person',true,'[]'),('user','b','P1','other','person',true,'[]'),('user','b','P1','app','group',true,'[]')")
	check(path, "NOT_CONNECTED", 0, false)
	check(base+"group&q=te", "AVAILABLE", 0, false)
	exec("INSERT INTO synthetic_directory VALUES ('user','b','P1','app','person',false,NULL)")
	check(path, "NOT_CONNECTED", 0, false)
	const own = " WHERE employee_id='user' AND brand_id='b' AND module_id='P1' AND application_id='app' AND kind='person'"
	entries := []notificationRecipient{}
	for i := 0; i < 21; i++ {
		entries = append(entries, notificationRecipient{fmt.Sprintf("00dea789-d411-4000-8451-%012d", i), fmt.Sprintf("Team %02d", i)})
	}
	raw, _ := json.Marshal(entries)
	exec("UPDATE synthetic_directory SET complete=true,recipients=CAST(? AS jsonb)"+own, string(raw))
	result := check(path, "AVAILABLE", 20, true)
	if first := result[0].(map[string]any); len(first) != 2 || first["recipient_id"] != entries[0].ID || first["display_name"] != entries[0].Name {
		t.Fatal(first)
	}
	check(base+"person&q=am", "AVAILABLE", 0, false)
	exec("UPDATE synthetic_directory SET recipients='[]'" + own)
	check(path, "AVAILABLE", 0, false)
	for _, bad := range []string{`[{"recipient_id":"ou_sensitive","display_name":"Test"}]`, `[{"recipient_id":"00dea789-d411-4000-8451-000000000001","display_name":"ou_sensitive"}]`, `[{"recipient_id":"00dea789-d411-4000-8451-000000000001","display_name":"Test","email":"hidden"}]`} {
		exec("UPDATE synthetic_directory SET recipients=CAST(? AS jsonb)"+own, bad)
		check(path, "UNAVAILABLE", 0, false)
	}
	exec("UPDATE synthetic_directory SET recipients='[]'" + own)
	exec("INSERT INTO synthetic_directory SELECT * FROM synthetic_directory" + own)
	check(path, "UNAVAILABLE", 0, false)
	exec("UPDATE grants SET actions='[\"view\"]'")
	mgRequest(t, a, "GET", path, "user", "", nil, 404)
	exec("UPDATE grants SET status='REVOKED'")
	mgRequest(t, a, "GET", path, "user", "", nil, 404)
}

func TestTaskNotificationDirectoryGroupNamesAndLimitsPG(t *testing.T) {
	a, db := directoryPG(t)
	exec := func(q string, args ...any) {
		t.Helper()
		if err := db.Exec(q, args...).Error; err != nil {
			t.Fatal(err)
		}
	}
	exec("CREATE TABLE synthetic_group(recipients JSONB)")
	exec("CREATE VIEW public.ops_task_notification_directories AS SELECT 'user'::text AS employee_id,'b'::text AS brand_id,'P1'::text AS module_id,'app'::text AS application_id,'group'::text AS kind,true AS complete,recipients FROM synthetic_group")
	id := "552e8400-e29b-41d4-a716-446655440000"
	group := "【NORTH & SOUTH】运营组－上海"
	explicit, _ := json.Marshal([]notificationRecipient{{id, group}})
	exec("INSERT INTO synthetic_group VALUES (CAST(? AS jsonb))", string(explicit))
	a.Config.TaskNotificationDirectoryView = true
	path := "/me/task-notification-recipients?brand_id=b&application_id=app&kind=group&q=" + url.QueryEscape("【north & south】")
	read := func() map[string]any { return mgRequest(t, a, "GET", path, "user", "", nil, 200) }
	t.Run("brand punctuation", func(t *testing.T) {
		v := read()
		items := v["items"].([]any)
		if v["state"] != "AVAILABLE" || len(items) != 1 || items[0].(map[string]any)["display_name"] != group {
			t.Fatal(v)
		}
	})
	t.Run("duplicate recipient identifiers", func(t *testing.T) {
		exec("UPDATE synthetic_group SET recipients=recipients || recipients")
		v := read()
		if v["state"] != "UNAVAILABLE" || v["reason"] != nil || len(v["items"].([]any)) != 0 {
			t.Fatal(v)
		}
	})
	t.Run("source limits", func(t *testing.T) {
		for _, q := range []string{"UPDATE synthetic_group SET recipients=(SELECT jsonb_agg('{}'::jsonb) FROM generate_series(1,2001))", "UPDATE synthetic_group SET recipients=to_jsonb(repeat('x',524289))"} {
			exec(q)
			v := read()
			if v["state"] != "UNAVAILABLE" || v["reason"] != "DIRECTORY_LIMIT_EXCEEDED" || v["has_more"] != false || len(v["items"].([]any)) != 0 {
				t.Fatal(v)
			}
		}
	})
	t.Run("current authorization", func(t *testing.T) {
		exec("UPDATE synthetic_group SET recipients=CAST(? AS jsonb)", string(explicit))
		exec("UPDATE grants SET status='REVOKED'")
		mgRequest(t, a, "GET", path, "user", "", nil, 404)
	})
	for _, name := range []string{"ou_private", "token@example.test", "https://private", "Test\nAdmin", "Team" + strings.Repeat("a", 62)} {
		if directoryName.MatchString(name) {
			t.Fatal(name)
		}
	}
}
