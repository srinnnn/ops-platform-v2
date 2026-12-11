package core

import (
	"encoding/json"
	"io/fs"
	"strings"
	"testing"
	"testing/fstest"
)

const dictionaryVersion = "2026-12-11-evidence-v1"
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
	if err != nil || len(versions) != 1 || versions[0] != dictionaryVersion || len(catalogs[versions[0]].Datasets) != 28 {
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
func TestPlatformDictionaryHTTPMinimalStorageAdaptation(t *testing.T) {
	a := testApp(t)
	p := "/admin/platform-dictionary?platform=tencent-youshu"
	got := mgRequest(t, a, "GET", p, "admin", "", nil, 200)
	if got["catalog_version"] != dictionaryVersion || got["status"] != "evidence_and_gaps_verified" || len(got["datasets"].([]any)) != 28 {
		t.Fatal("new default not read")
	}
	one := mgRequest(t, a, "GET", p+"&dataset=candidate-01", "admin", "", nil, 200)
	if one["catalog_sha256"] != got["catalog_sha256"] || len(one["datasets"].([]any)) != 1 {
		t.Fatal("selection changed immutable version")
	}
	again := mgRequest(t, a, "GET", p+"&version="+dictionaryVersion, "admin", "", nil, 200)
	if len(again["datasets"].([]any)) != 28 {
		t.Fatal("selection mutated storage")
	}
	mgRequest(t, a, "GET", p, "user", "", nil, 403)
	mgRequest(t, a, "GET", p, "", "", nil, 401)
	for _, query := range []string{"", "?platform=other", "?platform=tencent-youshu&brand_id=x", "?platform=tencent-youshu&platform=tencent-youshu", "?platform=tencent-youshu&version=../old"} {
		mgRequest(t, a, "GET", "/admin/platform-dictionary"+query, "admin", "", nil, 400)
	}
	mgRequest(t, a, "GET", p+"&version=2026-12-09-official-overview-v1", "admin", "", nil, 404)
	mgRequest(t, a, "GET", p+"&dataset=missing", "admin", "", nil, 404)
	if strings.Contains(got["status"].(string), "confirmed") {
		t.Fatal("unverified source promoted")
	}
}
