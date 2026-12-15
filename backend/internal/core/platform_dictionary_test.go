package core

import (
	"encoding/json"
	"io/fs"
	"strings"
	"testing"
	"testing/fstest"
	"time"
)

const dictionaryVersion = "2026-12-11-evidence-v1"
const previousDictionaryVersion = "2026-12-11-evidence-v2"
const latestDictionaryVersion = "2026-12-11-evidence-v3"
const dictionaryFile = "platform_dictionary_catalogs/tencent-youshu." + dictionaryVersion + ".json"

func currentDictionary(t *testing.T) ([]byte, platformDictionaryResponse) {
	t.Helper()
	raw, err := platformDictionaryFiles.ReadFile(dictionaryFile)
	if err != nil {
		t.Fatal(err)
	}
	c, err := decodePlatformDictionary(raw)
	if err != nil {
		t.Fatal(err)
	}
	return raw, c
}
func TestPlatformDictionaryFrozenEvidenceCompleteness(t *testing.T) {
	raw, c := currentDictionary(t)
	if c.Coverage.Candidates != 28 || c.Coverage.UIOccurrences != 399 || c.Coverage.CompleteConfigurationReports != 7 || c.Coverage.NamedConfigurationOccurrences != 310 || c.Coverage.UnnamedConfigurationOccurrences != 6 || c.Coverage.DatasourceUnconfiguredReports != 2 || c.Coverage.UniqueFieldCount != nil || c.Coverage.PlatformComplete {
		t.Fatalf("wrong occurrence coverage: %+v", c.Coverage)
	}
	if len(c.Conventions) != 2 {
		t.Fatal("reviewed transaction concepts missing")
	}
	for _, notice := range c.Conventions {
		if notice.Status != "source_text_observed" || notice.Scope != "transaction_concepts_only_no_automatic_field_mapping" || notice.Unit != nil || notice.Grain != nil || notice.RefreshFrequency != nil || !strings.Contains(notice.OrderBasis, "不剔除负向单") || !strings.Contains(notice.AmountBasis, "不包含运费") {
			t.Fatal("transaction concept was generalized or guessed")
		}
	}
	if c.CatalogSHA256 != textHash(string(raw)) {
		t.Fatal("digest differs from raw bytes")
	}
	exact, explicit, ambiguous, dateFilters := 0, 0, 0, 0
	for _, d := range c.Datasets {
		for _, f := range d.UIFields {
			if f.SemanticStatus == "document_matched" {
				exact++
				if f.Attributes.Definition == nil {
					t.Fatal("matched definition missing")
				}
			}
			if f.Role == "ui_label_role_unverified" {
				ambiguous++
				if f.RawPosition == nil {
					t.Fatal("original label position missing")
				}
			}
			if d.Name == "实时分析" && f.Name == "选择日期" {
				dateFilters++
			}
			if d.Name == "实时渠道" && (f.Name == "PV" || f.Name == "UV") && f.Role == "table_header" {
				t.Fatal("raw header normalization invented")
			}
		}
		for _, f := range d.ModelFields {
			if f.SemanticStatus == "configuration_label_explicit" {
				explicit++
				if f.Name != "时间，30分钟粒度" || f.Attributes.Grain == nil || *f.Attributes.Grain != "30分钟" {
					t.Fatal("grain evidence changed")
				}
			}
		}
		if d.ConfigurationStatus == "datasource_not_configured" && len(d.Gaps) == 0 {
			t.Fatal("unconfigured source presented as empty fields")
		}
	}
	if exact != 4 || explicit != 1 || ambiguous != 30 || dateFilters != 2 {
		t.Fatalf("lost source distinctions: exact=%d explicit=%d roleUnknown=%d dates=%d", exact, explicit, ambiguous, dateFilters)
	}
	var generic map[string]any
	if err := json.Unmarshal(raw, &generic); err != nil {
		t.Fatal(err)
	}
	for _, d := range generic["datasets"].([]any) {
		for _, f := range d.(map[string]any)["ui_fields"].([]any) {
			m := f.(map[string]any)
			if _, exists := m["model_field_id"]; exists {
				t.Fatal("UI label grafted onto model identity")
			}
		}
	}
}
func TestPlatformDictionaryRejectsFalseClaimsAndBindings(t *testing.T) {
	raw, _ := currentDictionary(t)
	tests := []struct {
		name   string
		mutate func(map[string]any)
	}{
		{"brand binding", func(c map[string]any) { c["brand_id"] = "forbidden" }},
		{"shop binding", func(c map[string]any) { c["shop_id"] = "forbidden" }},
		{"unreviewed platform", func(c map[string]any) { c["platform_id"] = "other" }},
		{"full platform claim", func(c map[string]any) { c["coverage"].(map[string]any)["platform_complete"] = true }},
		{"occurrence as unique count", func(c map[string]any) { c["coverage"].(map[string]any)["unique_field_count"] = 310 }},
		{"wrong count", func(c map[string]any) { c["coverage"].(map[string]any)["ui_occurrences"] = 400 }},
		{"invalid version", func(c map[string]any) { c["catalog_version"] = "latest" }},
		{"token source origin", func(c map[string]any) {
			c["sources"].([]any)[1].(map[string]any)["origin"] = "https://youshu.tencent.com?iframeToken=synthetic"
		}},
		{"login route", func(c map[string]any) {
			c["datasets"].([]any)[0].(map[string]any)["locator"].(map[string]any)["path"] = "/dc/api/user/loginUni"
		}},
		{"unknown confirmed source", func(c map[string]any) { c["datasets"].([]any)[0].(map[string]any)["source_standardness"] = "confirmed" }},
		{"graft model identity to UI", func(c map[string]any) { firstUI(c)["model_field_id"] = 110306743 }},
		{"physical type inferred", func(c map[string]any) { firstModel(c)["physical_type"] = "integer" }},
		{"API key inferred", func(c map[string]any) { firstModel(c)["api_key"] = "raw_id" }},
		{"unnamed invented", func(c map[string]any) {
			for _, d := range c["datasets"].([]any) {
				items := d.(map[string]any)["unnamed_configuration_entries"].([]any)
				if len(items) > 0 {
					items[0].(map[string]any)["name"] = "invented"
					return
				}
			}
		}},
		{"reference defined without matching", func(c map[string]any) {
			f := firstUI(c)
			f["attributes"].(map[string]any)["definition"] = "guessed"
			f["verified_attributes"] = []string{"definition"}
		}},
		{"matched wrong definition", func(c map[string]any) {
			for _, d := range c["datasets"].([]any) {
				for _, f := range d.(map[string]any)["ui_fields"].([]any) {
					m := f.(map[string]any)
					if m["semantic_status"] == "document_matched" {
						m["attributes"].(map[string]any)["definition"] = "different definition"
						return
					}
				}
			}
		}},
		{"same definition wrong source label", func(c map[string]any) {
			for _, d := range c["datasets"].([]any) {
				for _, f := range d.(map[string]any)["ui_fields"].([]any) {
					m := f.(map[string]any)
					if m["semantic_status"] == "document_matched" {
						m["name"] = "same-text-other-label"
						m["raw_label"] = "same-text-other-label"
						return
					}
				}
			}
		}},
		{"same name wrong document group", func(c map[string]any) {
			for _, d := range c["definitions"].([]any) {
				m := d.(map[string]any)
				p := m["document_path"].([]any)
				if len(p) > 0 && p[len(p)-1] == "核心指标" {
					p[len(p)-1] = "今日概括"
				}
			}
		}},
		{"convention currency guessed", func(c map[string]any) { c["conventions"].([]any)[0].(map[string]any)["unit"] = "元" }},
		{"convention applied to all fields", func(c map[string]any) { c["conventions"].([]any)[0].(map[string]any)["scope"] = "all_fields_confirmed" }},
		{"convention grafted to same-name UI", func(c map[string]any) {
			f := firstUI(c)
			f["references"] = []any{map[string]any{"reference_id": "transaction-concept-1", "relation": "matched"}}
		}},
		{"lost original position", func(c map[string]any) { firstUI(c)["position"] = 2 }},
		{"missing model source", func(c map[string]any) { firstModel(c)["source_id"] = "missing" }},
		{"duplicate widget", func(c map[string]any) {
			d := c["datasets"].([]any)[0].(map[string]any)
			items := d["widgets"].([]any)
			d["widgets"] = append(items, items[0])
		}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			var c map[string]any
			if err := json.Unmarshal(raw, &c); err != nil {
				t.Fatal(err)
			}
			tt.mutate(c)
			bad, _ := json.Marshal(c)
			if _, err := decodePlatformDictionary(bad); err == nil {
				t.Fatal("accepted false or unsafe metadata")
			}
		})
	}
	if _, err := decodePlatformDictionary(append(raw, []byte(` {}`)...)); err == nil {
		t.Fatal("accepted trailing object")
	}
}
func firstUI(c map[string]any) map[string]any {
	return c["datasets"].([]any)[0].(map[string]any)["ui_fields"].([]any)[0].(map[string]any)
}
func firstModel(c map[string]any) map[string]any {
	return c["datasets"].([]any)[0].(map[string]any)["model_fields"].([]any)[0].(map[string]any)
}
func TestPlatformDictionaryVersionsAndPinnedBytes(t *testing.T) {
	raw, c := currentDictionary(t)
	catalogs, versions, err := loadPlatformDictionaries(platformDictionaryFiles)
	if err != nil || len(versions) != 3 || versions[0] != latestDictionaryVersion || versions[1] != previousDictionaryVersion || versions[2] != dictionaryVersion || len(catalogs[versions[0]].Datasets) != 28 {
		t.Fatalf("versions: %v %v", versions, err)
	}
	// A semantically identical reformat must not overwrite an already frozen version.
	changed := append([]byte(" "), raw...)
	files := fstest.MapFS{dictionaryFile: &fstest.MapFile{Data: changed}}
	if _, _, err := loadPlatformDictionaries(files); err == nil {
		t.Fatal("changed bytes reused a pinned version")
	}
	files = fstest.MapFS{"platform_dictionary_catalogs/wrong.json": &fstest.MapFile{Data: raw}}
	if _, _, err := loadPlatformDictionaries(files); err == nil {
		t.Fatal("accepted filename mismatch")
	}
	if _, _, err := loadPlatformDictionaries(fstest.MapFS{}); err == nil {
		t.Fatal("accepted missing catalog")
	}
	if _, err := fs.ReadFile(platformDictionaryFiles, "platform_dictionary_catalogs/tencent-youshu.2026-12-09-official-overview-v1.json"); err == nil {
		t.Fatal("unpublished sample still shipped as active version")
	}
	if c.CatalogSHA256 != "1ebdaa3fb499a49cfced4eea1b278e88a692290b15d704ef6a9e1a60a25ff61a" {
		t.Fatal("frozen catalog changed; append a new version instead")
	}
}
func TestPlatformDictionaryReadAudit(t *testing.T) {
	a := auditDashboardTestApp(t, true)
	const path = "/admin/platform-dictionary?platform=tencent-youshu"
	mgRequest(t, a, "GET", path, "", "", nil, 401)
	mgRequest(t, a, "GET", path, "user", "", nil, 403)
	mgRequest(t, a, "GET", path+"&version=missing", "admin", "", nil, 404)
	mgRequest(t, a, "GET", path+"&dataset=missing", "admin", "", nil, 404)
	mgRequest(t, a, "GET", path+"&search=private", "admin", "", nil, 400)
	mgRequest(t, a, "GET", path, "admin", "", nil, 200)
	mgRequest(t, a, "GET", path+"&version="+dictionaryVersion+"&dataset=candidate-01", "admin", "", nil, 200)
	day := now().In(auditShanghai)
	window := "&occurred_from=" + day.AddDate(0, 0, -1).Format(time.DateOnly) + "T00:00:00%2B08:00&occurred_to=" + day.AddDate(0, 0, 1).Format(time.DateOnly) + "T00:00:00%2B08:00"
	events := mrItems(t, mgRequest(t, a, "GET", "/audit-events?sort=occurred_at_desc&limit=50"+window, "admin", "", nil, 200))
	if len(events) != 2 {
		t.Fatal(events)
	}
	byDate := map[string]int{}
	versions := map[string]bool{}
	for _, event := range events {
		if event["source_application"] != "ops-core" || event["actor_id"] != "admin" ||
			event["action"] != "platform_dictionary.read" || event["category"] != "MANAGEMENT" ||
			event["status"] != "success" || event["brand_id"] != "" || event["application_id"] != "" {
			t.Fatal(event)
		}
		details := event["details"].(map[string]any)
		version := details["catalog_version"].(string)
		versions[version] = true
		if details["platform_id"] != "tencent-youshu" || (version == latestDictionaryVersion && len(details) != 2) ||
			(version == dictionaryVersion && (len(details) != 3 || details["dataset_id"] != "candidate-01")) {
			t.Fatal(details)
		}
		at, err := time.Parse(time.RFC3339Nano, event["occurred_at"].(string))
		if err != nil {
			t.Fatal(err)
		}
		byDate[at.In(auditShanghai).Format(time.DateOnly)]++
	}
	if !versions[latestDictionaryVersion] || !versions[dictionaryVersion] {
		t.Fatal(versions)
	}
	for date, count := range byDate {
		usage := mgRequest(t, a, "GET", "/statistics/usage?date="+date, "admin", "", nil, 200)
		rows := mrItems(t, usage)
		if len(rows) != 1 || rows[0]["action"] != "platform_dictionary.read" || rows[0]["count"] != float64(count) ||
			usage["business_employee_count"] != float64(0) || usage["business_execute_count"] != float64(0) || usage["login_employee_count"] != float64(0) {
			t.Fatal(usage)
		}
		summary, err := queryAuditSummary(a.DB, auditEventFilters{}, date, now(), true, true)
		if err != nil {
			t.Fatal(err)
		}
		assertAuditCount(t, summary.Totals.ManagementEvents, int64(count))
		assertAuditCount(t, summary.Totals.PermissionChanges, 0)
	}
}

func TestPlatformDictionaryAuditUnavailable(t *testing.T) {
	a := testApp(t)
	if err := a.DB.Exec("CREATE TRIGGER reject_dictionary_audit BEFORE INSERT ON audit_events BEGIN SELECT RAISE(ABORT, 'fixture'); END").Error; err != nil {
		t.Fatal(err)
	}
	response := mgRequest(t, a, "GET", "/admin/platform-dictionary?platform=tencent-youshu", "admin", "", nil, 503)
	if response["datasets"] != nil || response["error"].(map[string]any)["code"] != "DEPENDENCY_UNAVAILABLE" {
		t.Fatal("unrecorded dictionary read returned data")
	}
}

func TestPlatformDictionaryHTTPContract(t *testing.T) {
	a := testApp(t)
	p := "/admin/platform-dictionary?platform=tencent-youshu"
	got := mgRequest(t, a, "GET", p, "admin", "", nil, 200)
	if got["catalog_version"] != latestDictionaryVersion || got["status"] != "evidence_and_gaps_verified" || len(got["datasets"].([]any)) != 28 {
		t.Fatal("new default not read")
	}
	one := mgRequest(t, a, "GET", p+"&dataset=candidate-01", "admin", "", nil, 200)
	if one["catalog_sha256"] != got["catalog_sha256"] || len(one["datasets"].([]any)) != 1 {
		t.Fatal("selection changed immutable version")
	}
	again := mgRequest(t, a, "GET", p+"&version="+dictionaryVersion, "admin", "", nil, 200)
	if len(again["datasets"].([]any)) != 28 || again["catalog_version"] != dictionaryVersion || again["catalog_sha256"] != "1ebdaa3fb499a49cfced4eea1b278e88a692290b15d704ef6a9e1a60a25ff61a" {
		t.Fatal("selection mutated storage")
	}
	// Source and coverage describe the complete immutable version even when
	// a single candidate is selected; this is not a vendor query dataset.
	for _, response := range []map[string]any{got, one, again} {
		versions := response["versions"].([]any)
		if len(versions) != 3 || versions[0] != latestDictionaryVersion || versions[1] != previousDictionaryVersion || versions[2] != dictionaryVersion || response["schema_version"] != float64(2) || response["scope"] != "current_authorized_visible_scope" {
			t.Fatal("version identity missing")
		}
		coverage := response["coverage"].(map[string]any)
		expectedModels, expectedConfigurations := float64(310), 7
		if response["catalog_version"] == latestDictionaryVersion {
			expectedModels, expectedConfigurations = 735, 8
		}
		if coverage["candidates"] != float64(28) || coverage["ui_occurrences"] != float64(399) || coverage["named_configuration_occurrences"] != expectedModels || coverage["unique_field_count"] != nil || coverage["platform_complete"] != false {
			t.Fatal("snapshot occurrence counts changed meaning")
		}
		sources := map[string]map[string]any{}
		configurationSources := 0
		for _, item := range response["sources"].([]any) {
			source := item.(map[string]any)
			sources[source["id"].(string)] = source
			if !platformDictionarySHA.MatchString(source["evidence_sha256"].(string)) {
				t.Fatal("source digest missing")
			}
			if source["kind"] == "model_configuration" {
				configurationSources++
			}
		}
		if configurationSources != expectedConfigurations || sources[response["baseline_source_id"].(string)]["kind"] != "frozen_baseline" || sources[response["assessment_source_id"].(string)]["kind"] != "source_assessment" {
			t.Fatal("source identities lost in response")
		}
		if len(response["conventions"].([]any)) != 2 || len(response["definitions"].([]any)) != 49 {
			t.Fatal("source definitions lost during selection")
		}
		for _, item := range response["datasets"].([]any) {
			dataset := item.(map[string]any)
			if dataset["source_standardness"] != "unverified" {
				t.Fatal("source standardized without proof")
			}
			for _, u := range dataset["ui_fields"].([]any) {
				field := u.(map[string]any)
				if sources[field["source_id"].(string)] == nil {
					t.Fatal("UI source reference missing")
				}
				if _, exists := field["model_field_id"]; exists {
					t.Fatal("UI acquired an unbound model identity")
				}
			}
			for _, m := range dataset["model_fields"].([]any) {
				field := m.(map[string]any)
				if field["physical_column_name"] != nil || field["physical_type"] != nil || field["api_key"] != nil {
					t.Fatal("raw model identity treated as physical/API identity")
				}
			}
		}
	}
	blank := mgRequest(t, a, "GET", p+"&dataset=&version=", "admin", "", nil, 200)
	if blank["catalog_sha256"] != got["catalog_sha256"] {
		t.Fatal("blank optional filters changed version")
	}
	for _, tc := range []struct {
		name, actor, query string
		status             int
		code               string
	}{
		{"employee", "user", "?platform=tencent-youshu", 403, "PERMISSION_DENIED"},
		{"anonymous", "", "?platform=tencent-youshu", 401, "UNAUTHENTICATED"},
		{"missing platform", "admin", "", 400, "VALIDATION_ERROR"},
		{"wrong platform", "admin", "?platform=other", 400, "VALIDATION_ERROR"},
		{"brand binding", "admin", "?platform=tencent-youshu&brand_id=x", 400, "VALIDATION_ERROR"},
		{"duplicate platform", "admin", "?platform=tencent-youshu&platform=tencent-youshu", 400, "VALIDATION_ERROR"},
		{"duplicate dataset", "admin", "?platform=tencent-youshu&dataset=candidate-01&dataset=candidate-01", 400, "VALIDATION_ERROR"},
		{"duplicate version", "admin", "?platform=tencent-youshu&version=&version=", 400, "VALIDATION_ERROR"},
		{"invalid version syntax", "admin", "?platform=tencent-youshu&version=../old", 400, "VALIDATION_ERROR"},
		{"invalid dataset syntax", "admin", "?platform=tencent-youshu&dataset=../candidate", 400, "VALIDATION_ERROR"},
		{"malformed query", "admin", "?platform=tencent-youshu&dataset=%ZZ", 400, "VALIDATION_ERROR"},
		{"unpublished sample", "admin", "?platform=tencent-youshu&version=2026-12-09-official-overview-v1", 404, "PLATFORM_DICTIONARY_VERSION_NOT_FOUND"},
		{"missing version", "admin", "?platform=tencent-youshu&version=missing", 404, "PLATFORM_DICTIONARY_VERSION_NOT_FOUND"},
		{"missing dataset", "admin", "?platform=tencent-youshu&dataset=missing", 404, "PLATFORM_DICTIONARY_DATASET_NOT_FOUND"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			result := mgRequest(t, a, "GET", "/admin/platform-dictionary"+tc.query, tc.actor, "", nil, tc.status)
			if result["error"].(map[string]any)["code"] != tc.code {
				t.Fatalf("wrong error code: %v", result)
			}
		})
	}
	// Authorization is checked again for subsequent reads, not cached with data.
	if err := a.DB.Model(&Employee{}).Where("id = ?", "admin").Update("superadmin", false).Error; err != nil {
		t.Fatal(err)
	}
	mgRequest(t, a, "GET", p, "admin", "", nil, 403)

	if strings.Contains(got["status"].(string), "confirmed") {
		t.Fatal("unverified source promoted")
	}
}

func TestPlatformDictionaryCurrentChannelStructure(t *testing.T) {
	a := testApp(t)
	got := mgRequest(t, a, "GET", "/admin/platform-dictionary?platform=tencent-youshu&dataset=candidate-17", "admin", "", nil, 200)
	d := got["datasets"].([]any)[0].(map[string]any)
	exported, models, notes := d["export_fields"].([]any), d["model_fields"].([]any), d["report_notes"].([]any)
	if len(exported) != 24 || len(models) != 425 || len(notes) != 7 {
		t.Fatal("live source completeness lost")
	}
	for _, raw := range exported {
		field := raw.(map[string]any)
		p := field["parent_candidates"].([]any)
		if len(p) != 1 || p[0].(map[string]any)["widget_id"] != float64(35605880) || field["semantic_status"] != "unknown" {
			t.Fatal("table association or semantic boundary changed")
		}
	}
	legacy := mgRequest(t, a, "GET", "/admin/platform-dictionary?platform=tencent-youshu&dataset=candidate-17&version="+previousDictionaryVersion, "admin", "", nil, 200)
	ld := legacy["datasets"].([]any)[0].(map[string]any)
	if _, ok := ld["report_notes"]; ok {
		t.Fatal("old v2 acquired v3 notes")
	}
	if len(ld["model_fields"].([]any)) != 0 {
		t.Fatal("old v2 acquired v3 model identities")
	}
}
