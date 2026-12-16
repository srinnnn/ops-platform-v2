package core

import (
	"fmt"
	"net/url"
	"strings"
	"testing"
	"time"
)

func platformTaskFixture(t *testing.T) *App {
	t.Helper()
	a := testApp(t)
	for _, obj := range []any{
		&Brand{ID: "b", Name: "B", Status: "ACTIVE", Epoch: 1},
		&Application{ID: "app", ModuleID: "P1", Name: "A", Active: true, Actions: []string{"view"}},
		&BrandApplication{BrandID: "b", ApplicationID: "app", Active: true},
		&BrandMembership{Confirmed: true, EmployeeID: "user", BrandID: "b", Active: true, Epoch: 1},
		&ModuleMembership{Confirmed: true, EmployeeID: "user", BrandID: "b", ModuleID: "P1", Active: true, Epoch: 1},
		&Grant{StartsAt: syntheticGrantStart(), ID: "g", Status: "ACTIVE", EmployeeID: "user", BrandID: "b", ModuleID: "P1", ApplicationID: "app", Actions: []string{"view"}, Epoch: 1},
	} {
		if err := a.DB.Create(obj).Error; err != nil {
			t.Fatal(err)
		}
	}
	return a
}

func TestPlatformExecutionReadAndAggregate(t *testing.T) {
	a := platformTaskFixture(t)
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

func TestPlatformExecutionSummaryGroupsByRecordedDispatchModule(t *testing.T) {
	a := platformTaskFixture(t)
	start := time.Date(2025, 1, 1, 16, 0, 0, 0, time.UTC)
	for _, record := range []struct {
		id, source, brand, app, state string
		created                       time.Time
	}{
		{"one", "ops-p1-data", "b", "app", "QUEUED", start},
		{"two", "ops-p1-data", "b", "app", "QUEUED", start},
		{"three", "ops-p2-image", "b", "app", "QUEUED", start},
		{"four", "ops-p3-config", "b", "app", "QUEUED", start},
		{"five", "ops-p4-review", "b", "app", "QUEUED", start},
		{"different-state", "ops-p1-data", "b", "app", "FAILED", start},
		{"different-brand", "ops-p2-image", "other", "app", "QUEUED", start},
		{"different-app", "ops-p3-config", "b", "another", "QUEUED", start},
		{"old-source", "unknown", "b", "app", "QUEUED", start},
		{"missing-app", "ops-p1-data", "b", "", "QUEUED", start},
		{"before-day", "ops-p1-data", "b", "app", "QUEUED", start.Add(-time.Second)},
		{"after-day", "ops-p1-data", "b", "app", "QUEUED", start.Add(24 * time.Hour)},
	} {
		ex := Execution{ID: record.id, EmployeeID: "user", BrandID: record.brand, SourceApplication: record.source,
			CreatedAt: record.created, ExpiresAt: record.created.Add(time.Hour), State: record.state,
			Envelope: map[string]any{"application_id": record.app, "module_id": "P4", "source_application": "ops-p4-review"}}
		if err := a.DB.Create(&ex).Error; err != nil {
			t.Fatal(err)
		}
	}
	const path = "/admin/platform-task-summary?from=2025-01-02&to=2025-01-02"
	_, all := requestIDCall(t, a, "GET", path, "admin", "test", nil, 200)
	if all["total"] != float64(8) || len(all["items"].([]any)) != 7 {
		t.Fatalf("unexpected whole-range count: %v", all)
	}
	const scoped = path + "&brand_id=b&application_id=app"
	_, filtered := requestIDCall(t, a, "GET", scoped, "admin", "test", nil, 200)
	items := filtered["items"].([]any)
	want := []platformGroup{
		{ModuleID: "P1", State: "FAILED", Count: 1},
		{ModuleID: "P1", State: "QUEUED", Count: 2},
		{ModuleID: "P2", State: "QUEUED", Count: 1},
		{ModuleID: "P3", State: "QUEUED", Count: 1},
		{ModuleID: "P4", State: "QUEUED", Count: 1},
	}
	if filtered["total"] != float64(6) || len(items) != len(want) {
		t.Fatalf("unexpected scope count: %v", filtered)
	}
	for i, expected := range want {
		row := items[i].(map[string]any)
		if len(row) != 5 || row["brand_id"] != "b" || row["application_id"] != "app" || row["module_id"] != expected.ModuleID ||
			row["state"] != expected.State || row["count"] != float64(expected.Count) {
			t.Fatalf("row %d = %v, expected %+v for brand b and application app", i, row, expected)
		}
	}
	requestIDCall(t, a, "GET", scoped, "user", "test", nil, 403)
}

func TestPlatformExecutionStatusFilterPaginatesAuthorizedRows(t *testing.T) {
	a := platformTaskFixture(t)
	begin := time.Date(2025, 1, 1, 16, 0, 0, 0, time.UTC)
	seed := func(id, owner, state string, offset int) {
		t.Helper()
		at := begin.Add(time.Duration(offset) * time.Second)
		ex := Execution{ID: id, EmployeeID: owner, BrandID: "b", SourceApplication: "ops-p1-data", CreatedAt: at, ExpiresAt: at.Add(time.Hour), State: state, Envelope: map[string]any{"application_id": "app"}}
		if err := a.DB.Create(&ex).Error; err != nil {
			t.Fatal(err)
		}
	}
	for i := range 107 {
		state := "FAILED"
		if i < 52 {
			state = "WAITING_FOR_USER"
			if i%2 == 0 {
				state = "AUTH_EXPIRED"
			}
		}
		seed(fmt.Sprintf("status-%03d", i), "user", state, i)
	}
	seed("unknown-result", "user", "OUTCOME_UNKNOWN", 108)
	seed("other-employee", "admin", "WAITING_FOR_USER", 109)
	call := func(query string, want int) map[string]any {
		t.Helper()
		_, response := requestIDCall(t, a, "GET", "/me/platform-tasks?"+query, "user", "test", nil, want)
		return response
	}
	const waiting = "brand_id=b&application_id=app&status=waiting"
	first := call(waiting, 200)
	if items := first["items"].([]any); len(items) != 50 || items[0].(map[string]any)["execution_id"] != "status-051" || first["next_cursor"] != "status-002" {
		t.Fatal(first)
	}
	if err := a.DB.Model(&Execution{}).Where("id = ?", first["next_cursor"]).Update("state", "RUNNING").Error; err != nil {
		t.Fatal(err)
	}
	second := call(waiting+"&cursor="+first["next_cursor"].(string), 200)
	if items := second["items"].([]any); len(items) != 2 || items[0].(map[string]any)["execution_id"] != "status-001" || second["next_cursor"] != "" {
		t.Fatal(second)
	}
	if items := call("status=unknown", 200)["items"].([]any); len(items) != 1 || items[0].(map[string]any)["execution_id"] != "unknown-result" {
		t.Fatal(items)
	}
	call("status=bogus", 422)
	call("status=waiting&status=failed", 422)
	call("status=waiting&cursor=other-employee", 422)
	requestIDCall(t, a, "GET", "/admin/platform-task-summary?from=2025-01-02&to=2025-01-02&status=waiting", "admin", "test", nil, 422)
	if err := a.DB.Model(&Grant{}).Where("id = ?", "g").Update("status", "REVOKED").Error; err != nil {
		t.Fatal(err)
	}
	if items := call("status=waiting", 200)["items"].([]any); len(items) != 0 {
		t.Fatal(items)
	}
}

func TestPlatformExecutionSearchPaginatesOnlyAuthorizedMatches(t *testing.T) {
	a := platformTaskFixture(t)
	if err := a.DB.Model(&Brand{}).Where("id = ?", "b").Updates(map[string]any{"name": "Demo 品牌", "official_name": "Official Name"}).Error; err != nil {
		t.Fatal(err)
	}
	for _, row := range []any{
		&Brand{ID: "hidden", Name: "Demo 品牌专区", Status: "ACTIVE", Epoch: 1},
		&BrandApplication{BrandID: "hidden", ApplicationID: "app", Active: true},
		&Application{ID: "other-app", ModuleID: "P1", Name: "Other", Active: true, Actions: []string{"view"}},
		&BrandApplication{BrandID: "b", ApplicationID: "other-app", Active: true},
	} {
		if err := a.DB.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	begin := time.Date(2025, 1, 1, 16, 0, 0, 0, time.UTC)
	seed := func(id, task, owner, brand, app, state string, offset int) {
		t.Helper()
		at := begin.Add(time.Duration(offset) * time.Second)
		ex := Execution{ID: id, EmployeeID: owner, BrandID: brand, SourceApplication: "ops-p1-data", CreatedAt: at, ExpiresAt: at.Add(time.Hour), State: state,
			Envelope: map[string]any{"task_id": task, "application_id": app, "title": "private-title"}}
		if err := a.DB.Create(&ex).Error; err != nil {
			t.Fatal(err)
		}
	}
	for i := range 190 {
		task := "unrelated"
		if i < 52 {
			task = "Find-Task"
		}
		seed(fmt.Sprintf("dispatch-%03d", i), task, "user", "b", "app", "FAILED", i)
	}
	seed("match-others", "Find-Task", "admin", "b", "app", "FAILED", 190)
	seed("match-other-brand", "Find-Task", "user", "hidden", "app", "FAILED", 191)
	seed("match-other-app", "Find-Task", "user", "b", "other-app", "FAILED", 192)
	seed("match-other-status", "Find-Task", "user", "b", "app", "RUNNING", 193)
	call := func(query string, want int) map[string]any {
		t.Helper()
		_, response := requestIDCall(t, a, "GET", "/me/platform-tasks?"+query, "user", "test", nil, want)
		return response
	}
	match := "status=failed&q=" + url.QueryEscape("  fInD-TasK  ")
	first := call(match, 200)
	if items := first["items"].([]any); len(items) != 50 || items[0].(map[string]any)["execution_id"] != "dispatch-051" || first["next_cursor"] != "dispatch-002" {
		t.Fatal(first)
	}
	second := call(match+"&cursor="+first["next_cursor"].(string), 200)
	if items := second["items"].([]any); len(items) != 2 || items[0].(map[string]any)["execution_id"] != "dispatch-001" || second["next_cursor"] != "" {
		t.Fatal(second)
	}
	byBrand := call("brand_id=b&application_id=app&status=running&q="+url.QueryEscape("DEMO 品牌"), 200)
	if items := byBrand["items"].([]any); len(items) != 1 || items[0].(map[string]any)["execution_id"] != "match-other-status" {
		t.Fatal(byBrand)
	}
	byExecution := call("q=DISPATCH-005", 200)
	if items := byExecution["items"].([]any); len(items) != 1 || items[0].(map[string]any)["execution_id"] != "dispatch-005" {
		t.Fatal(byExecution)
	}
	for _, term := range []string{"品牌专区", "match-others", "match-other-app", "official name", "private-title", "%_"} {
		if got := call("q="+url.QueryEscape(term), 200)["items"].([]any); len(got) != 0 {
			t.Fatalf("query %q exposed a non-visible match: %v", term, got)
		}
	}
	call("brand_id=hidden&q=Demo", 403)
	call(match+"&cursor=match-others", 422)
	for _, query := range []string{"q=+", "q=one&q=two", "q=%FF", "q=" + url.QueryEscape(strings.Repeat("品", 101))} {
		call(query, 422)
	}
	requestIDCall(t, a, "GET", "/admin/platform-task-summary?from=2025-01-02&to=2025-01-02&q=Demo", "admin", "test", nil, 422)
	if err := a.DB.Model(&Grant{}).Where("id = ?", "g").Update("status", "REVOKED").Error; err != nil {
		t.Fatal(err)
	}
	if got := call(match, 200)["items"].([]any); len(got) != 0 {
		t.Fatalf("revoked grant returned search results: %v", got)
	}
}

func TestPlatformTaskTabCountsPG(t *testing.T) {
	a, db := localOutcomePostgres(t)
	if err := db.AutoMigrate(&Brand{}, &Application{}, &BrandApplication{}, &BrandMembership{}, &ModuleMembership{}, &Grant{}, &Role{}, &Execution{}); err != nil {
		t.Fatal(err)
	}
	for _, v := range []any{
		&Brand{ID: "b", Name: "TestBrand", Status: "ACTIVE", Epoch: 1},
		&Application{ID: "app", ModuleID: "P1", Active: true, Actions: []string{"view"}},
		&BrandApplication{BrandID: "b", ApplicationID: "app", Active: true},
		&BrandMembership{EmployeeID: "user", BrandID: "b", Confirmed: true, Active: true, Epoch: 1},
		&ModuleMembership{EmployeeID: "user", BrandID: "b", ModuleID: "P1", Confirmed: true, Active: true, Epoch: 1},
		&Grant{ID: "read", EmployeeID: "user", BrandID: "b", ModuleID: "P1", ApplicationID: "app", Actions: []string{"view"}, StartsAt: syntheticGrantStart(), Epoch: 1, Status: "ACTIVE"},
	} {
		if err := db.Create(v).Error; err != nil {
			t.Fatal(err)
		}
	}
	base := time.Date(2025, 1, 1, 0, 0, 0, 0, time.UTC)
	var records []Execution
	for i := 0; i < 145; i++ {
		ex := Execution{ID: fmt.Sprintf("row-%03d", i), SourceApplication: "ops-p1-data", EmployeeID: "user", BrandID: "b", CreatedAt: base.Add(time.Duration(i) * time.Second), ExpiresAt: base.Add(time.Hour), State: "QUEUED", Envelope: map[string]any{"application_id": "app", "task_id": fmt.Sprintf("selection-%03d", i)}}
		switch i {
		case 129:
			ex.Envelope["task_id"] = "selection-130"
		case 127, 128:
			delete(ex.Envelope, "task_id")
		case 130:
			ex.State = "RUNNING"
		case 131:
			ex.State = "AUTH_EXPIRED"
		case 132:
			ex.State = "FAILED"
		case 133:
			ex.State = "OUTCOME_UNKNOWN"
		case 134:
			ex.State = "EXECUTION_COMPLETED"
		case 135:
			ex.EmployeeID = "other"
		case 136:
			ex.Envelope["application_id"] = "hidden"
		case 137:
			ex.BrandID = "hidden"
		case 138:
			ex.SourceApplication = "ops-p4-review"
		case 139:
			ex.Envelope["task_id"] = "other"
		default:
		}
		records = append(records, ex)
	}
	if err := db.CreateInBatches(records, 50).Error; err != nil {
		t.Fatal(err)
	}
	const path = "/me/platform-tasks?view=tasks&brand_id=b&application_id=app&q=SELection&status=pending&module_id=P1"
	read := func(path string, want int) map[string]any { return mgRequest(t, a, "GET", path, "user", "", nil, want) }
	// A payload claiming P1 cannot put an execution from the P2 service on the P1 desk.
	for _, row := range []any{&Application{ID: "img", ModuleID: "P2", Active: true, Actions: []string{"view"}}, &BrandApplication{BrandID: "b", ApplicationID: "img", Active: true}, &ModuleMembership{EmployeeID: "user", BrandID: "b", ModuleID: "P2", Confirmed: true, Active: true, Epoch: 1}, &Grant{ID: "img-grant", EmployeeID: "user", BrandID: "b", ModuleID: "P2", ApplicationID: "img", Status: "ACTIVE", Actions: []string{"view"}, StartsAt: syntheticGrantStart(), Epoch: 1}, &Execution{ID: "photo", EmployeeID: "user", BrandID: "b", SourceApplication: "ops-p2-image", State: "FAILED", CreatedAt: base, ExpiresAt: base.Add(time.Hour), Envelope: map[string]any{"application_id": "img", "module_id": "P1", "task_id": "photo"}}} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	const modulePath = "/me/platform-tasks?view=tasks&brand_id=b&include_counts=true&module_id="
	for module, n := range map[string]int{"P1": 140, "P2": 1, "P3": 0, "P4": 0} {
		got := read(modulePath+module, 200)
		if got["counts"].(map[string]any)["all"] != float64(n) {
			t.Fatal(got)
		}
	}
	for _, m := range []string{"P0", "p2", "", "P1&module_id=P2"} {
		read(modulePath+m, 422)
	}
	history := read("/me/platform-tasks?module_id=P2", 200)["items"].([]any)
	if len(history) != 1 || history[0].(map[string]any)["execution_id"] != "photo" {
		t.Fatal(history)
	}
	v := read(path+"&include_counts=true", 200)
	counts := v["counts"].(map[string]any)
	for k, n := range map[string]int{"all": 140, "pending": 135, "running": 1, "waiting": 1, "failed": 1} {
		if counts[k] != float64(n) {
			t.Fatal(counts)
		}
	}
	if len(v["items"].([]any)) != 50 || v["next_cursor"] == "" {
		t.Fatal(v)
	}
	allPending := 0
	page := v
	for {
		for _, item := range page["items"].([]any) {
			if item.(map[string]any)["task_id"] == "selection-130" {
				t.Fatal("old queued dispatch resurfaced")
			}
			allPending++
		}
		c := page["next_cursor"].(string)
		if c == "" {
			break
		}
		page = read(path+"&cursor="+c, 200)
	}
	if allPending != 132 {
		t.Fatal(allPending)
	}
	second := read(path+"&cursor="+v["next_cursor"].(string), 200)
	if _, ok := second["counts"]; ok || len(second["items"].([]any)) != 50 {
		t.Fatal(second)
	}
	read(path+"&include_counts=true&cursor="+v["next_cursor"].(string), 422)
	if v := read("/me/platform-tasks?view=tasks&module_id=P1&include_counts=true&q=no-match", 200); len(v["items"].([]any)) != 0 || v["counts"].(map[string]any)["all"] != float64(140) {
		t.Fatal(v)
	}
}

func TestP4ExpiredQueueProjection(t *testing.T) {
	a := platformTaskFixture(t)
	if err := a.DB.Model(&Application{}).Where("id = ?", "app").Update("module_id", "P4").Error; err != nil {
		t.Fatal(err)
	}
	for _, row := range []any{
		&ModuleMembership{Confirmed: true, EmployeeID: "user", BrandID: "b", ModuleID: "P4", Active: true, Epoch: 1},
		&Grant{StartsAt: syntheticGrantStart(), ID: "g4", Status: "ACTIVE", EmployeeID: "user", BrandID: "b", ModuleID: "P4", ApplicationID: "app", Actions: []string{"view"}, Epoch: 1},
	} {
		if err := a.DB.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	at := now()
	ex := Execution{ID: "expired-queue", EmployeeID: "user", BrandID: "b", SourceApplication: "ops-p4-review", Kind: "EMPLOYEE_AGENT", CreatedAt: at.Add(-time.Hour), ExpiresAt: at, State: "QUEUED", Envelope: map[string]any{"application_id": "app", "task_id": "task"}}
	if err := a.DB.Create(&ex).Error; err != nil {
		t.Fatal(err)
	}
	const base = "/me/platform-tasks"
	read := func(path string) map[string]any {
		_, v := requestIDCall(t, a, "GET", base+path, "user", "test", nil, 200)
		return v
	}
	for _, path := range []string{"?status=expired", "?view=tasks&status=expired", "?module_id=P4"} {
		rows := read(path)["items"].([]any)
		if len(rows) != 1 || rows[0].(map[string]any)["state"] != "EXPIRED" {
			t.Fatal(path, rows)
		}
	}
	if detail := read("/expired-queue"); detail["state"] != "EXPIRED" {
		t.Fatal(detail)
	}
	if len(read("?status=pending")["items"].([]any)) != 0 {
		t.Fatal("expired queue still pending")
	}
	if counts := read("?view=tasks&include_counts=true")["counts"].(map[string]any); counts["pending"] != float64(0) || counts["all"] != float64(1) {
		t.Fatal(counts)
	}
	var stored Execution
	if err := a.DB.Take(&stored, "id = ?", ex.ID).Error; err != nil || stored.State != "QUEUED" {
		t.Fatal(err, stored.State)
	}
	if platformExecutionState(ex, at) != "EXPIRED" || platformExecutionState(ex, at.Add(-time.Second)) != "QUEUED" {
		t.Fatal("claim boundary")
	}
	ex.ResourceID = "claimed"
	if platformExecutionState(ex, at) != "QUEUED" {
		t.Fatal("claimed resource")
	}
	ex.ResourceID = ""
	for _, state := range []string{"CLAIMED", "RUNNING", "OUTCOME_UNKNOWN", "SCHEDULED", "EXECUTION_COMPLETED"} {
		ex.State = state
		if platformExecutionState(ex, at) != state {
			t.Fatal(state)
		}
	}
}
