package core

import (
	"bytes"
	"encoding/json"
	"net/http/httptest"
	"testing"
)

func TestWorkflowTemplatesPermissionsAndLifecycle(t *testing.T) {
	a := testApp(t)
	const path = "/me/workflow-templates"
	const brand = "template-brand"
	const app = "template-app"
	requestIDCall(t, a, "GET", path, "user", "", nil, 503)
	if err := MigrateWorkflowTemplates(a.DB); err != nil {
		t.Fatal(err)
	}
	if err := Migrate(a.DB); err != nil {
		t.Fatal(err)
	}
	if err := MigrateWorkflowTemplates(a.DB); err != nil {
		t.Fatal(err)
	}
	if err := checkHASchema(a.DB); err != nil {
		t.Fatal(err)
	}
	seeds := []any{
		&Employee{ID: "other", Name: "合成第二员工", Status: "ACTIVE", Revision: 1},
		&Brand{ID: brand, Name: "合成品牌", Status: "ACTIVE", Epoch: 1},
		&Application{ID: app, ModuleID: "P1", Name: "合成应用", Active: true, Actions: []string{"view"}},
		&BrandApplication{BrandID: brand, ApplicationID: app, Active: true},
	}
	for _, employee := range []string{"other", "user"} {
		seeds = append(seeds,
			&BrandMembership{EmployeeID: employee, BrandID: brand, Active: true, Confirmed: true, Epoch: 1},
			&ModuleMembership{EmployeeID: employee, BrandID: brand, ModuleID: "P1", Active: true, Confirmed: true, Epoch: 1},
			&Grant{ID: employee + "-template", EmployeeID: employee, BrandID: brand, ApplicationID: app, ModuleID: "P1", Epoch: 1, Status: "ACTIVE", Actions: []string{"view"}, StartsAt: syntheticGrantStart()},
		)
	}
	for _, seed := range seeds {
		if err := a.DB.Create(seed).Error; err != nil {
			t.Fatal(err)
		}
	}
	identity := a.Identity.(*SyntheticIdentity)
	identity.Principals["other"] = Principal{Kind: "employee", Subject: "other", EmployeeID: "other"}
	identity.Principals["service"] = Principal{Kind: "service", Subject: "service", SourceApplication: "ops-p1-data"}
	requestIDCall(t, a, "GET", path, "service", "", nil, 403)
	personal := map[string]string{"brand_id": brand, "application_id": app, "name": "本人的模板", "description": "用于数据采集"}
	write := func(target, key, actor string, data any, want int) map[string]any {
		t.Helper()
		raw, err := json.Marshal(data)
		if err != nil {
			t.Fatal(err)
		}
		r := httptest.NewRequest("POST", "/api/core/v1"+target, bytes.NewReader(raw))
		r.Header.Set("X-Synthetic-Identity", actor)
		r.Header.Set("Idempotency-Key", key)
		w := httptest.NewRecorder()
		a.ServeHTTP(w, r)
		if w.Code != want {
			t.Fatalf("status %d want %d: %s", w.Code, want, w.Body.String())
		}
		var response map[string]any
		if err := json.Unmarshal(w.Body.Bytes(), &response); err != nil {
			t.Fatal(err)
		}
		return response
	}
	create := func(key, actor string, data any, want int) map[string]any {
		return write(path, key, actor, data, want)
	}
	first := create("personal-template", "user", personal, 200)
	id := first["template_id"].(string)
	if second := create("personal-template", "user", personal, 200); second["template_id"] != id || first["owner"] != nil {
		t.Fatal("template replay changed identity or disclosed owner")
	}
	personal["name"] = "同一请求键下更改内容"
	create("personal-template", "user", personal, 409)
	company := map[string]string{"brand_id": brand, "application_id": app, "name": "公司模板", "scope": "company"}
	create("forbidden-publication", "user", company, 403)
	company["token"] = "synthetic-rejected-field"
	create("unsupported-field", "admin", company, 422)
	delete(company, "token")
	publicID := create("company-template", "admin", company, 200)["template_id"].(string)
	list := func(actor, query string, want int) []any {
		t.Helper()
		_, response := requestIDCall(t, a, "GET", path+query, actor, "", nil, 200)
		items := response["items"].([]any)
		if len(items) != want {
			t.Fatalf("actor %s got %d templates, want %d", actor, len(items), want)
		}
		return items
	}
	list("user", "?brand_id="+brand+"&application_id="+app, 2)
	if row := list("other", "", 1)[0].(map[string]any); row["template_id"] != publicID {
		t.Fatal("colleague can see another employee's private template")
	}
	list("admin", "?scope=personal", 0)
	requestIDCall(t, a, "POST", path+"/"+id+"/archives", "other", "", map[string]int{"expected_revision": 1}, 404)
	requestIDCall(t, a, "POST", path+"/"+publicID+"/archives", "user", "", map[string]int{"expected_revision": 1}, 404)
	requestIDCall(t, a, "POST", path+"/"+id+"/archives", "admin", "", map[string]int{"expected_revision": 1}, 404)
	if err := a.DB.Model(&Grant{}).Where("id = ?", "other-template").Update("status", "REVOKED").Error; err != nil {
		t.Fatal(err)
	}
	list("other", "", 0)
	requestIDCall(t, a, "POST", path+"/"+id+"/archives", "user", "", map[string]int{"expected_revision": 2}, 409)
	archivePath := path + "/" + id + "/archives"
	for i := 0; i < 2; i++ {
		if response := write(archivePath, "same-archive", "user", map[string]int{"expected_revision": 1}, 200); response["revision"] != float64(2) || response["archived"] != true {
			t.Fatalf("unexpected archive result: %#v", response)
		}
	}
	list("user", "?scope=personal", 0)
	var archived workflowTemplate
	if err := a.DB.Take(&archived, "id = ?", id).Error; err != nil || !archived.Archived || archived.Revision != 2 {
		t.Fatalf("missing archived record: %#v %v", archived, err)
	}
	var events int64
	if err := a.DB.Model(&AuditEvent{}).Where("action IN ?", []string{"workflow-template.create", "workflow-template.archive"}).Count(&events).Error; err != nil || events != 3 {
		t.Fatalf("workflow audit records: %d %v", events, err)
	}
	if BasePlatformDelivery() {
		requestIDCall(t, a, "POST", "/automation/executions", "admin", "", map[string]string{}, 503)
	}
}

func TestWorkflowTemplateMigrationRejectsPartialSchema(t *testing.T) {
	a := testApp(t)
	if err := a.DB.Migrator().CreateTable(&workflowTemplate{}); err != nil {
		t.Fatal(err)
	}
	if err := MigrateWorkflowTemplates(a.DB); err == nil || err.Error() != "MIGRATION_PARTIAL_REQUIRES_REVIEW" {
		t.Fatalf("partially installed workflow schema was accepted: %v", err)
	}
}

func TestWorkflowTemplateCanUsePG(t *testing.T) {
	a, db := localOutcomePostgres(t)
	if err := db.AutoMigrate(&SchemaMigration{}, &workflowTemplate{}, &Brand{}, &Application{}, &BrandApplication{}, &BrandMembership{}, &ModuleMembership{}, &Grant{}, &Role{}); err != nil {
		t.Fatal(err)
	}
	add := func(v any) {
		t.Helper()
		if err := db.Create(v).Error; err != nil {
			t.Fatal(err)
		}
	}
	add(&SchemaMigration{Version: workflowTemplateSchema, AppliedAt: now()})
	add(&Application{ID: "app", ModuleID: "P1", Name: "test", Active: true, Actions: []string{"view", "execute"}})
	for _, b := range []string{"run", "read", "hidden"} {
		add(&Brand{ID: b, Name: b, Status: "ACTIVE", Epoch: 1})
		add(&BrandApplication{BrandID: b, ApplicationID: "app", Active: true})
		add(&workflowTemplate{ID: b, Owner: "user", Visibility: "company", BrandID: b, ModuleID: "P1", ApplicationID: "app", Name: b, Revision: 1, CreatedAt: now()})
		if b == "hidden" {
			continue
		}
		add(&BrandMembership{EmployeeID: "user", BrandID: b, Active: true, Confirmed: true, Epoch: 1})
		add(&ModuleMembership{EmployeeID: "user", BrandID: b, ModuleID: "P1", Active: true, Confirmed: true, Epoch: 1})
		actions := []string{"view"}
		if b == "run" {
			actions = append(actions, "execute")
		}
		add(&Grant{ID: b, EmployeeID: "user", BrandID: b, ApplicationID: "app", ModuleID: "P1", Epoch: 1, Status: "ACTIVE", Actions: actions, StartsAt: syntheticGrantStart()})
	}
	add(&workflowTemplate{ID: "retired", Owner: "user", Visibility: "company", BrandID: "run", ModuleID: "P1", ApplicationID: "app", Name: "retired", Archived: true, Revision: 2, CreatedAt: now()})
	check := func(actor string, want map[string]bool) {
		t.Helper()
		v := mgRequest(t, a, "GET", "/me/workflow-templates", actor, "", nil, 200)
		items := v["items"].([]any)
		if len(items) != len(want) {
			t.Fatal(v)
		}
		for _, item := range items {
			r := item.(map[string]any)
			id := r["template_id"].(string)
			usable, ok := want[id]
			if !ok || r["can_use"] != usable {
				t.Fatal(v)
			}
		}
	}
	check("user", map[string]bool{"run": true, "read": false})
	check("admin", map[string]bool{"run": false, "read": false, "hidden": false})
	if err := db.Model(&Grant{}).Where("id=?", "run").Update("status", "REVOKED").Error; err != nil {
		t.Fatal(err)
	}
	check("user", map[string]bool{"read": false})
}

func TestWorkflowTemplateCanUseMatchesP4UploadRequirement(t *testing.T) {
	a := workbenchEntryFixture(t)
	if err := MigrateWorkflowTemplates(a.DB); err != nil {
		t.Fatal(err)
	}
	add := func(v any) {
		t.Helper()
		if err := a.DB.Create(v).Error; err != nil {
			t.Fatal(err)
		}
	}
	add(&workflowTemplate{ID: "tool", Visibility: "company", BrandID: "77777777777777777777777777777777", ApplicationID: "p4-legacy-review", ModuleID: "P4", CreatedAt: now()})
	add(&Grant{ID: "exec", EmployeeID: "user", BrandID: "77777777777777777777777777777777", ApplicationID: "p4-legacy-review", ModuleID: "P4", Actions: []string{"execute"}, StartsAt: syntheticGrantStart(), Epoch: 1, Status: "ACTIVE"})
	check := func(use bool, reason string) {
		t.Helper()
		v := mgRequest(t, a, "GET", "/me/workflow-templates", "user", "", nil, 200)
		item := v["items"].([]any)[0].(map[string]any)
		entry := mgRequest(t, a, "GET", workbenchEntryQuery, "user", "", nil, 200)
		if item["can_use"] != use || entry["reason"] != reason || entry["entry"] != "" {
			t.Fatal(item, entry)
		}
	}
	check(false, "NO_EXECUTE_PERMISSION")
	add(&Grant{ID: "upload", EmployeeID: "user", BrandID: "77777777777777777777777777777777", ApplicationID: "p4-legacy-review", ModuleID: "P4", Actions: []string{"file.upload"}, StartsAt: syntheticGrantStart(), Epoch: 1, Status: "ACTIVE"})
	check(true, "NOT_RELEASED")
}
