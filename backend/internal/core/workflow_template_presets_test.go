package core

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"gorm.io/driver/postgres"
	"gorm.io/gorm"
)

const presetPRIMARY = "11111111111111111111111111111111"
const presetPARTNER = "22222222222222222222222222222222"
const presetApp = "p4-paired-review"
const presetJSON = `{"kind":"paired-review","schema_version":1,"parameters":{"activity_id":"P123","sheets":["活动"],"baseline_sheet":"基准","filters":[{"sheet_name":"活动","price_flags":["RL"],"columns":[{"column_index":0,"values":["s:PRIMARY","s:","n:0","b:1","d:2026-12-07","null:"]}]}],"product_source":"DATA_QUERY"},"column_headers":[{"sheet_name":"活动","column_index":0,"label":"Brand"}]}`

func presetBody() map[string]any {
	var preset any
	_ = json.Unmarshal([]byte(presetJSON), &preset)
	return map[string]any{"brand_id": presetPRIMARY, "application_id": presetApp, "name": "复查参数模板", "scope": "personal", "preset": preset}
}

func seedPresetScope(t *testing.T, a *App) {
	t.Helper()
	rows := []any{&Employee{ID: "other", Status: "ACTIVE", Revision: 1}, &Application{ID: presetApp, ModuleID: "P4", Active: true, Actions: []string{"view", "execute", "file.upload"}}}
	for _, brand := range []string{presetPRIMARY, presetPARTNER} {
		rows = append(rows, &Brand{ID: brand, Status: "ACTIVE", Epoch: 1}, &BrandApplication{BrandID: brand, ApplicationID: presetApp, Active: true})
		for _, employee := range []string{"user", "other"} {
			rows = append(rows, &BrandMembership{EmployeeID: employee, BrandID: brand, Active: true, Confirmed: true, Epoch: 1},
				&ModuleMembership{EmployeeID: employee, BrandID: brand, ModuleID: "P4", Active: true, Confirmed: true, Epoch: 1},
				&Grant{ID: employee + brand, EmployeeID: employee, BrandID: brand, ModuleID: "P4", ApplicationID: presetApp, Status: "ACTIVE", Epoch: 1, StartsAt: syntheticGrantStart(), Actions: []string{"view", "execute", "file.upload"}})
		}
	}
	for _, row := range rows {
		if err := a.DB.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	a.Identity.(*SyntheticIdentity).Principals["other"] = Principal{Kind: "employee", Subject: "other", EmployeeID: "other"}
}

func TestWorkflowPresetValidation(t *testing.T) {
	for _, brand := range []string{presetPRIMARY, presetPARTNER} {
		if _, err := parseWorkflowTemplatePreset([]byte(presetJSON), brand, "P4", presetApp); err != nil {
			t.Fatal(err)
		}
	}
	bad := []string{
		strings.Replace(presetJSON, `"schema_version":1`, `"schema_version":2`, 1),
		strings.Replace(presetJSON, `"activity_id":"P123"`, `"activity_id":"P"`, 1),
		strings.Replace(presetJSON, `"sheets":["活动"]`, `"sheets":["活动","活动"]`, 1),
		strings.Replace(presetJSON, `"sheets":["活动"]`, `"sheets":[]`, 1),
		strings.Replace(presetJSON, `"baseline_sheet":"基准"`, `"baseline_sheet":"活动"`, 1),
		strings.Replace(presetJSON, `"price_flags":["RL"],`, ``, 1),
		strings.Replace(presetJSON, `"price_flags":["RL"]`, `"price_flags":null`, 1),
		strings.Replace(presetJSON, `"price_flags":["RL"]`, `"price_flags":"RL"`, 1),
		strings.Replace(presetJSON, `"price_flags":["RL"]`, `"price_flags":[null]`, 1),
		strings.Replace(presetJSON, `"price_flags":["RL"]`, `"price_flags":[1]`, 1),
		strings.Replace(presetJSON, `"price_flags":["RL"]`, `"price_flags":[""]`, 1),
		strings.Replace(presetJSON, `"price_flags":["RL"]`, `"price_flags":[" RL"]`, 1),
		strings.Replace(presetJSON, `"price_flags":["RL"]`, `"price_flags":["RL","RL"]`, 1),
		strings.Replace(presetJSON, `"column_index":0`, `"column_index":-1`, 1),
		strings.Replace(presetJSON, `"column_index":0`, `"column_index":0.5`, 1),
		strings.Replace(presetJSON, `"column_index":0,`, ``, 1),
		strings.Replace(presetJSON, `"s:PRIMARY","s:"`, `"untyped","s:"`, 1),
		strings.Replace(presetJSON, `"s:PRIMARY","s:"`, `"s:PRIMARY","s:PRIMARY"`, 1),
		strings.Replace(presetJSON, `"values":["s:PRIMARY","s:","n:0","b:1","d:2026-12-07","null:"]`, `"values":[]`, 1),
		strings.Replace(presetJSON, `"sheet_name":"活动"`, `"sheet_name":"其他"`, 1),
		strings.Replace(presetJSON, `"label":"Brand"`, `"label":""`, 1),
		strings.Replace(presetJSON, `"column_headers":[{"sheet_name":"活动","column_index":0,"label":"Brand"}]`, `"column_headers":[]`, 1),
		strings.Replace(presetJSON, `"label":"Brand"`, `"label":"Brand","token":"reject"`, 1),
		strings.Replace(presetJSON, `"kind":"paired-review"`, `"kind":"paired-review","kind":"paired-review"`, 1),
		strings.Replace(presetJSON, `"label":"Brand"`, `"label":"`+strings.Repeat("中", 257)+`"`, 1),
		presetJSON + strings.Repeat(" ", workflowPresetMaxBytes),
		string([]byte{0xff}),
	}
	for i, raw := range bad {
		t.Run(fmt.Sprint(i), func(t *testing.T) {
			if _, err := parseWorkflowTemplatePreset([]byte(raw), presetPRIMARY, "P4", presetApp); err == nil {
				t.Fatalf("bad preset accepted: %s", raw[:min(150, len(raw))])
			}
		})
	}
	for _, scope := range [][3]string{{"export", "P4", presetApp}, {presetPRIMARY, "P1", presetApp}, {presetPRIMARY, "P4", "other"}} {
		if _, err := parseWorkflowTemplatePreset([]byte(presetJSON), scope[0], scope[1], scope[2]); err == nil {
			t.Fatal("wrong scope accepted")
		}
	}
	for _, raw := range [][]byte{nil, []byte("null")} {
		if value, err := parseWorkflowTemplatePreset(raw, "old-brand", "P1", "old-app"); err != nil || value != nil {
			t.Fatal(value, err)
		}
	}
}

func TestWorkflowPresetOriginalWrappedHeaders(t *testing.T) {
	for _, label := range []string{"商品\n参考", "商品\r\n参考", "商品\t参考"} {
		encoded, err := json.Marshal(label)
		if err != nil {
			t.Fatal(err)
		}
		raw := strings.Replace(presetJSON, `"label":"Brand"`, `"label":`+string(encoded), 1)
		preset, err := parseWorkflowTemplatePreset([]byte(raw), presetPRIMARY, "P4", presetApp)
		if err != nil || preset == nil || preset.ColumnHeaders[0].Label != label {
			t.Fatalf("original header was rejected or changed: %v", err)
		}
		serialized, err := json.Marshal(preset)
		if err != nil {
			t.Fatal(err)
		}
		readback, err := parseWorkflowTemplatePreset(serialized, presetPRIMARY, "P4", presetApp)
		if err != nil || readback.ColumnHeaders[0].Label != label {
			t.Fatalf("header roundtrip changed: %v", err)
		}
		if validPresetText(label, 256) {
			t.Fatal("header exception leaked into other preset fields")
		}
	}
	for _, label := range []string{"\t\r\n", "商品\x00参考", "商品\x1b参考", "商品\x7f参考", "商品\u0085参考", strings.Repeat("中", 257)} {
		encoded, _ := json.Marshal(label)
		raw := strings.Replace(presetJSON, `"label":"Brand"`, `"label":`+string(encoded), 1)
		if _, err := parseWorkflowTemplatePreset([]byte(raw), presetPRIMARY, "P4", presetApp); err == nil {
			t.Fatal("invalid header accepted")
		}
	}
}

func TestWorkflowPresetEmptyPriceFlagsRoundTrip(t *testing.T) {
	a := testApp(t)
	if err := MigrateWorkflowTemplates(a.DB); err != nil {
		t.Fatal(err)
	}
	if err := MigrateWorkflowTemplatePresets(a.DB); err != nil {
		t.Fatal(err)
	}
	seedPresetScope(t, a)
	const path = "/me/workflow-templates"
	for _, brand := range []string{presetPRIMARY, presetPARTNER} {
		body := presetBody()
		body["brand_id"] = brand
		preset := body["preset"].(map[string]any)
		parameters := preset["parameters"].(map[string]any)
		parameters["filters"] = append(parameters["filters"].([]any), map[string]any{
			"sheet_name": "基准", "price_flags": []any{}, "columns": []any{},
		})
		want := string(mustJSON(preset))
		first := mgRequest(t, a, "POST", path, "user", brand, body, 200)
		read := mgRequest(t, a, "GET", path+"/"+first["template_id"].(string), "user", "", nil, 200)
		if string(mustJSON(first["preset"])) != want || string(mustJSON(read["preset"])) != want {
			t.Fatal("mixed price selections changed during save or readback", first, read)
		}
		parameters["filters"].([]any)[1].(map[string]any)["price_flags"] = []any{"RL"}
		mgRequest(t, a, "POST", path, "user", brand, body, 409)
	}
}

func TestWorkflowPresetUpgradeAndUnknownRead(t *testing.T) {
	a := testApp(t)
	if err := MigrateWorkflowTemplates(a.DB); err != nil {
		t.Fatal(err)
	}
	seedPresetScope(t, a)
	runWorkflowPresetLifecycle(t, a)
}

func runWorkflowPresetLifecycle(t *testing.T, a *App) {
	t.Helper()
	path := "/me/workflow-templates"
	lookup := "/me/workflow-template-submissions/"
	legacy := presetBody()
	delete(legacy, "preset")
	old := mgRequest(t, a, "POST", path, "user", "legacy-key", legacy, 200)
	if a.DB.Migrator().HasColumn(&workflowTemplatePresetStorage{}, "Preset") {
		t.Fatal("0018 or API silently installed preset column")
	}
	mgRequest(t, a, "POST", path, "user", "before-upgrade", presetBody(), 503)
	var original workflowTemplate
	if err := a.DB.Select(workflowTemplateColumns).Take(&original, "id=?", old["template_id"]).Error; err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		if err := MigrateWorkflowTemplatePresets(a.DB); err != nil {
			t.Fatal(err)
		}
	}
	if err := Migrate(a.DB); err != nil {
		t.Fatal("base migration rejected known 0026", err)
	}
	if err := checkHASchema(a.DB); err != nil {
		t.Fatal(err)
	}
	var oldRow workflowTemplatePresetStorage
	if err := a.DB.Select("id", "preset").Take(&oldRow, "id=?", old["template_id"]).Error; err != nil || oldRow.Preset != nil {
		t.Fatal("old row changed", oldRow, err)
	}
	var preserved workflowTemplate
	if err := a.DB.Select(workflowTemplateColumns).Take(&preserved, "id=?", old["template_id"]).Error; err != nil {
		t.Fatal(err)
	}
	before, _ := json.Marshal(original)
	after, _ := json.Marshal(preserved)
	if !bytes.Equal(before, after) || original.Owner != preserved.Owner {
		t.Fatal("legacy row changed")
	}
	// Both omitted and explicit NULL preserve the exact old idempotency input.
	legacy["preset"] = nil
	if got := mgRequest(t, a, "POST", path, "user", "legacy-key", legacy, 200); got["template_id"] != old["template_id"] {
		t.Fatal(got)
	}
	first := mgRequest(t, a, "POST", path, "user", "saved-original", presetBody(), 200)
	id := first["template_id"].(string)
	if first["preset"] == nil || first["owner"] != nil {
		t.Fatal(first)
	}
	mgRequest(t, a, "GET", path+"/"+id, "other", "", nil, 404)
	mgRequest(t, a, "GET", path+"/"+id, "admin", "", nil, 404)
	if got := mgRequest(t, a, "GET", path+"/"+id, "user", "", nil, 200); got["can_use"] != true || got["preset"] == nil {
		t.Fatal(got)
	}
	// A lost POST response is recovered by reading the original record only.
	for i := 0; i < 2; i++ {
		found := mgRequest(t, a, "GET", lookup+"saved-original", "user", "", nil, 200)
		item := found["template"].(map[string]any)
		if found["status"] != "FOUND" || item["template_id"] != id || item["can_use"] != true || item["preset"] == nil {
			t.Fatal(found)
		}
	}
	if other := mgRequest(t, a, "GET", lookup+"saved-original", "other", "", nil, 200); other["status"] != "NOT_FOUND" || other["template"] != nil {
		t.Fatal(other)
	}
	if missing := mgRequest(t, a, "GET", lookup+"never-saved", "user", "", nil, 200); missing["status"] != "NOT_FOUND" {
		t.Fatal(missing)
	}
	changed := presetBody()
	changed["preset"].(map[string]any)["parameters"].(map[string]any)["activity_id"] = "P456"
	mgRequest(t, a, "POST", path, "user", "saved-original", changed, 409)
	partner := presetBody()
	partner["brand_id"] = presetPARTNER
	mgRequest(t, a, "POST", path, "user", "partner-original", partner, 200)
	listed := mgRequest(t, a, "GET", path, "user", "", nil, 200)
	if len(listed["items"].([]any)) != 3 {
		t.Fatal(listed)
	}
	// New preset use requires upload too; old no-preset semantics stay intact.
	if err := a.DB.Model(&Grant{}).Where("id=?", "user"+presetPRIMARY).Update("actions", `["view","execute"]`).Error; err != nil {
		t.Fatal(err)
	}
	found := mgRequest(t, a, "GET", lookup+"saved-original", "user", "", nil, 200)
	if found["template"].(map[string]any)["can_use"] != false {
		t.Fatal(found)
	}
	items := mgRequest(t, a, "GET", path, "user", "", nil, 200)["items"].([]any)
	for _, raw := range items {
		row := raw.(map[string]any)
		if row["template_id"] == id && row["can_use"] != false {
			t.Fatal(row)
		}
		if row["template_id"] == old["template_id"] && row["can_use"] != true {
			t.Fatal("old semantics changed", row)
		}
	}
	mgRequest(t, a, "POST", path+"/"+id+"/archives", "user", "archive-original", map[string]int{"expected_revision": 1}, 200)
	found = mgRequest(t, a, "GET", lookup+"saved-original", "user", "", nil, 200)
	item := found["template"].(map[string]any)
	if item["archived"] != true || item["can_use"] != false || item["template_id"] != id {
		t.Fatal(found)
	}
	if got := mgRequest(t, a, "GET", path+"/"+id, "user", "", nil, 200); got["archived"] != true || got["can_use"] != false {
		t.Fatal(got)
	}
	// Current view revocation denies exact read; it never returns the stored POST response.
	if err := a.DB.Model(&Grant{}).Where("id=?", "user"+presetPRIMARY).Update("status", "REVOKED").Error; err != nil {
		t.Fatal(err)
	}
	mgRequest(t, a, "GET", lookup+"saved-original", "user", "", nil, 403)
	mgRequest(t, a, "GET", path+"/"+id, "user", "", nil, 403)
	var count int64
	if err := a.DB.Model(&workflowTemplate{}).Count(&count).Error; err != nil || count != 3 {
		t.Fatal("reads created data", count, err)
	}
	var audits int64
	a.DB.Model(&AuditEvent{}).Where("action = ?", "workflow-template.create").Count(&audits)
	if audits != 3 {
		t.Fatal(audits)
	}
}

func TestWorkflowPresetMigrationRejectsPartial(t *testing.T) {
	a := testApp(t)
	if err := MigrateWorkflowTemplates(a.DB); err != nil {
		t.Fatal(err)
	}
	if err := a.DB.Migrator().AddColumn(&workflowTemplatePresetStorage{}, "Preset"); err != nil {
		t.Fatal(err)
	}
	if err := MigrateWorkflowTemplatePresets(a.DB); err == nil {
		t.Fatal("unrecorded column accepted")
	}
}

func TestWorkflowPresetActualPostgresUpgrade(t *testing.T) {
	if os.Getenv("OPS_PRIMARY_PARTNER_TEMPLATE_PG") != "1" {
		t.Skip("explicit local synthetic PostgreSQL opt-in required")
	}
	raw := os.Getenv("OPS_PRIMARY_PARTNER_TEMPLATE_PG_URL")
	u, err := url.Parse(raw)
	if err != nil || u == nil || u.Scheme != "postgres" || u.RawQuery != "" || u.Fragment != "" || u.User == nil || u.User.Username() != "primary_partner_fixture" {
		t.Fatal("unsafe fixture URL")
	}
	if ip := net.ParseIP(u.Hostname()); ip == nil || !ip.IsLoopback() || u.Port() != "54392" || u.Path != "/ops_core_test_primary_partner" {
		t.Fatal("not the owned loopback fixture")
	}
	if _, set := u.User.Password(); set {
		t.Fatal("fixture must not contain credentials")
	}
	base, err := gorm.Open(postgres.Open(raw+"?sslmode=disable"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	pool, _ := base.DB()
	defer pool.Close()
	var identity struct {
		Database string
		Version  string
		User     string
		Tables   int64
	}
	if err := base.Raw("SELECT current_database() AS database, current_setting('server_version') AS version, current_user AS user, (SELECT count(*) FROM information_schema.tables WHERE table_schema='public') AS tables").Scan(&identity).Error; err != nil {
		t.Fatal(err)
	}
	if identity.Database != "ops_core_test_primary_partner" || identity.User != "primary_partner_fixture" || !strings.HasPrefix(identity.Version, "16.15") || identity.Tables != 0 {
		t.Fatal("fixture identity/empty-public mismatch", identity)
	}
	schema := "ops_template_" + strings.ReplaceAll(newID(), "-", "")
	if err := base.Exec(`CREATE SCHEMA "` + schema + `"`).Error; err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := base.Exec(`DROP SCHEMA "` + schema + `" CASCADE`).Error; err != nil {
			t.Error(err)
		}
	}()
	db, err := gorm.Open(postgres.Open(raw+"?sslmode=disable&search_path="+schema), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	p, _ := db.DB()
	defer p.Close()
	if err := Migrate(db); err != nil {
		t.Fatal(err)
	}
	if err := MigrateWorkflowTemplates(db); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"admin", "user"} {
		if err := db.Create(&Employee{ID: id, Status: "ACTIVE", Superadmin: id == "admin", Revision: 1}).Error; err != nil {
			t.Fatal(err)
		}
	}
	a := testApp(t)
	a.DB = db
	seedPresetScope(t, a)
	runWorkflowPresetLifecycle(t, a)
	runWorkflowPresetBaselinePresence(t, a)
	t.Log("PostgreSQL 16.15: real 0018 -> 0026 upgrade, NULL preservation, repeat/base/HA, exact-key recovery, ownership and revocation PASS")
}

func runWorkflowPresetBaselinePresence(t *testing.T, a *App) {
	t.Helper()
	for _, name := range []string{"null", "omitted", "string"} {
		body := presetBody()
		preset := body["preset"].(map[string]any)
		parameters := preset["parameters"].(map[string]any)
		switch name {
		case "null":
			parameters["baseline_sheet"] = nil
		case "omitted":
			delete(parameters, "baseline_sheet")
		}
		key := "baseline-" + name
		created := mgRequest(t, a, "POST", "/me/workflow-templates", "other", key, body, 200)
		if digest(created["preset"]) != digest(preset) {
			t.Fatal("POST changed exact baseline presence", name, created)
		}
		if replay := mgRequest(t, a, "POST", "/me/workflow-templates", "other", key, body, 200); replay["template_id"] != created["template_id"] || digest(replay["preset"]) != digest(preset) {
			t.Fatal("same-key replay changed intent", name, replay)
		}
		lookup := mgRequest(t, a, "GET", "/me/workflow-template-submissions/"+key, "other", "", nil, 200)["template"].(map[string]any)
		detail := mgRequest(t, a, "GET", "/me/workflow-templates/"+created["template_id"].(string), "other", "", nil, 200)
		if digest(lookup["preset"]) != digest(preset) || digest(detail["preset"]) != digest(preset) {
			t.Fatal("stored baseline presence changed", name, lookup, detail)
		}
		if name == "null" {
			delete(parameters, "baseline_sheet")
			mgRequest(t, a, "POST", "/me/workflow-templates", "other", key, body, 409)
		}
	}
}

func TestWorkflowPresetExactBaselinePresence(t *testing.T) {
	a := testApp(t)
	if err := MigrateWorkflowTemplates(a.DB); err != nil {
		t.Fatal(err)
	}
	if err := MigrateWorkflowTemplatePresets(a.DB); err != nil {
		t.Fatal(err)
	}
	seedPresetScope(t, a)
	runWorkflowPresetBaselinePresence(t, a)
}

func TestWorkflowPresetUnknownJSONDoesNotCreate(t *testing.T) {
	a := testApp(t)
	_ = MigrateWorkflowTemplates(a.DB)
	_ = MigrateWorkflowTemplatePresets(a.DB)
	seedPresetScope(t, a)
	raw := `{"brand_id":"` + presetPRIMARY + `","application_id":"` + presetApp + `","name":"x","preset":` + strings.Replace(presetJSON, `"schema_version":1`, `"schema_version":1,"file_id":"forbidden"`, 1) + `}`
	r := httptest.NewRequest("POST", "/api/core/v1/me/workflow-templates", bytes.NewBufferString(raw))
	r.Header.Set("X-Synthetic-Identity", "user")
	r.Header.Set("Idempotency-Key", "bad-preset")
	w := httptest.NewRecorder()
	a.ServeHTTP(w, r)
	if w.Code != 422 {
		t.Fatal(w.Code, w.Body.String())
	}
	var count int64
	a.DB.Model(&workflowTemplate{}).Count(&count)
	if count != 0 {
		t.Fatal(count)
	}
}

func TestWorkflowPresetCompanyReadAndOriginalOwnerLookup(t *testing.T) {
	a := testApp(t)
	if err := MigrateWorkflowTemplates(a.DB); err != nil {
		t.Fatal(err)
	}
	if err := MigrateWorkflowTemplatePresets(a.DB); err != nil {
		t.Fatal(err)
	}
	seedPresetScope(t, a)
	body := presetBody()
	body["scope"] = "company"
	mgRequest(t, a, "POST", "/me/workflow-templates", "user", "company-denied", body, 403)
	created := mgRequest(t, a, "POST", "/me/workflow-templates", "admin", "company-created", body, 200)
	id := created["template_id"].(string)
	if got := mgRequest(t, a, "GET", "/me/workflow-templates/"+id, "other", "", nil, 200); got["preset"] == nil || got["can_use"] != true {
		t.Fatal(got)
	}
	if got := mgRequest(t, a, "GET", "/me/workflow-template-submissions/company-created", "other", "", nil, 200); got["status"] != "NOT_FOUND" {
		t.Fatal(got)
	}
	mgRequest(t, a, "POST", "/me/workflow-templates/"+id+"/archives", "other", "cannot-archive-company", map[string]int{"expected_revision": 1}, 404)
	mgRequest(t, a, "POST", "/me/workflow-templates/"+id+"/archives", "admin", "archive-company", map[string]int{"expected_revision": 1}, 200)
	if got := mgRequest(t, a, "GET", "/me/workflow-templates/"+id, "other", "", nil, 200); got["archived"] != true || got["can_use"] != false {
		t.Fatal(got)
	}
	mgRequest(t, a, "GET", "/me/workflow-templates/"+id+"?unknown=1", "other", "", nil, 422)
	mgRequest(t, a, "GET", "/me/workflow-template-submissions/company-created?employee_id=admin", "other", "", nil, 422)
	key := digest([]any{"employee", "admin", "workflow-template:create", "company-created"})
	if err := a.DB.Model(&IdempotencyRecord{}).Where("key_hash=?", key).Update("response", "null").Error; err != nil {
		t.Fatal(err)
	}
	mgRequest(t, a, "GET", "/me/workflow-template-submissions/company-created", "admin", "", nil, 503)
}

func TestWorkflowPresetMigrationPreservesOldModelInserts(t *testing.T) {
	a := testApp(t)
	if err := MigrateWorkflowTemplates(a.DB); err != nil {
		t.Fatal(err)
	}
	if err := MigrateWorkflowTemplatePresets(a.DB); err != nil {
		t.Fatal(err)
	}
	old := workflowTemplate{ID: "legacy-struct", Owner: "old-owner", BrandID: "old-brand", ApplicationID: "old-app", ModuleID: "P1", Name: "old", Description: "unchanged", Visibility: "personal", Revision: 7, CreatedAt: now()}
	if err := a.DB.Create(&old).Error; err != nil {
		t.Fatal(err)
	}
	var row workflowTemplatePresetStorage
	if err := a.DB.Take(&row, "id=?", old.ID).Error; err != nil || row.Preset != nil {
		t.Fatal(row, err)
	}
	if err := MigrateWorkflowTemplates(a.DB); err != nil {
		t.Fatal(err)
	}
	if err := MigrateWorkflowTemplatePresets(a.DB); err != nil {
		t.Fatal(err)
	}
	var got workflowTemplate
	if err := a.DB.Take(&got, "id=?", old.ID).Error; err != nil || got.Revision != 7 || got.Name != "old" || got.Description != "unchanged" || got.Owner != "old-owner" {
		t.Fatal(got, err)
	}
}

func TestWorkflowPresetOldBinaryRejects0026(t *testing.T) {
	exe := os.Getenv("OPS_PRIMARY_PARTNER_OLD_CORE_EXE")
	if exe == "" {
		t.Skip("explicit fixed 0be old local binary required")
	}
	if !filepath.IsAbs(exe) || filepath.Base(exe) != "core-0be556b.exe" {
		t.Fatal("wrong old binary")
	}
	raw, err := os.ReadFile(exe)
	if err != nil {
		t.Fatal(err)
	}
	binarySHA := fmt.Sprintf("%x", sha256.Sum256(raw))
	root := t.TempDir()
	c := Config{Mode: "test", DatabaseDriver: "sqlite", DatabaseDSN: filepath.Join(root, "old-compat.db"), StorageRoot: filepath.Join(root, "files")}
	body, err := json.Marshal(c)
	if err != nil {
		t.Fatal(err)
	}
	config := filepath.Join(root, "config.json")
	if err := os.WriteFile(config, body, 0600); err != nil {
		t.Fatal(err)
	}
	command := func() ([]byte, error) {
		ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
		defer cancel()
		cmd := exec.CommandContext(ctx, exe, "-config", config, "-command", "migrate")
		cmd.Dir = root
		cmd.Env = []string{}
		for _, name := range []string{"SYSTEMROOT", "WINDIR", "PATH", "TEMP", "TMP"} {
			if value, ok := os.LookupEnv(name); ok {
				cmd.Env = append(cmd.Env, name+"="+value)
			}
		}
		return cmd.CombinedOutput()
	}
	if output, err := command(); err != nil {
		t.Fatalf("old binary baseline migration did not reach a valid known schema: %v %s", err, output)
	}
	db, err := OpenDB(c, &MemoryVault{})
	if err != nil {
		t.Fatal(err)
	}
	pool, _ := db.DB()
	defer pool.Close()
	old := workflowTemplate{ID: "old-binary-row", Owner: "legacy-owner", Visibility: "personal", BrandID: "legacy-brand", ModuleID: "P1", ApplicationID: "legacy-app", Name: "preserve", Revision: 3, CreatedAt: now()}
	if err := db.Create(&old).Error; err != nil {
		t.Fatal(err)
	}
	if err := MigrateWorkflowTemplatePresets(db); err != nil {
		t.Fatal(err)
	}
	output, err := command()
	// The fixed CLI intentionally masks maintenance errors as OPERATION_FAILED;
	// the same executable/configuration succeeded immediately before installing
	// 0026, so this is not a configuration or credential preflight failure.
	if err == nil || !bytes.Contains(output, []byte("OPERATION_FAILED")) {
		t.Fatalf("old binary did not reject new ledger: %v %s", err, output)
	}
	var row workflowTemplate
	if err := db.Select(workflowTemplateColumns).Take(&row, "id=?", old.ID).Error; err != nil || row.Revision != 3 || row.Owner != "legacy-owner" {
		t.Fatal(row, err)
	}
	if err := validateWorkflowTemplatePresetSchema(db); err != nil {
		t.Fatal(err)
	}
	t.Logf("Actual fixed old 0be binary SHA256=%s: same SQLite fixture succeeds before 0026, refuses new ledger afterward, old row/column/ledger preserved; PostgreSQL upgrade tested separately", binarySHA)
}
