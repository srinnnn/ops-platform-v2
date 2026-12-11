package core

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
)

func legacyExportDictionary(t *testing.T) platformDictionaryResponse {
	t.Helper()
	raw, err := platformDictionaryFiles.ReadFile("platform_dictionary_catalogs/tencent-youshu.2026-12-11-evidence-v1.json")
	if err != nil {
		t.Fatal(err)
	}
	c, err := decodePlatformDictionary(raw)
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func providedExportDictionary(t *testing.T) platformDictionaryCatalog {
	t.Helper()
	c := legacyExportDictionary(t).platformDictionaryCatalog
	c.Sources = append(c.Sources, platformDictionarySource{
		ID: "synthetic-export", Kind: "provided_export_schema", EvidenceFile: "synthetic-export.json",
		EvidenceSHA256: strings.Repeat("a", 64), CheckedAt: "2026-12-11",
	})
	group := "合成导出表头"
	for i := 0; i < 24; i++ {
		c.Datasets[0].ExportFields = append(c.Datasets[0].ExportFields, platformDictionaryField{
			ID: fmt.Sprintf("export-%03d", i), Name: "合成重复列", RawLabel: "合成重复列", Role: "export_column",
			GroupLabel: &group, GroupOrder: 1, Position: i, SourceID: "synthetic-export",
			SourcePointer: fmt.Sprintf("/sheets/0/columns/%d", i), SemanticStatus: "unknown",
			VerifiedAttributes: []string{}, References: []platformDictionaryReference{}, ParentCandidates: []platformDictionaryParent{},
		})
	}
	c.Coverage.ExportColumnOccurrences = 24
	return c
}

func TestPlatformDictionaryProvidedExportColumns(t *testing.T) {
	c := providedExportDictionary(t)
	raw, err := json.Marshal(c)
	if err != nil {
		t.Fatal(err)
	}
	got, err := decodePlatformDictionary(raw)
	if err != nil {
		t.Fatal(err)
	}
	if len(got.Datasets[0].ExportFields) != 24 || got.Coverage.ExportColumnOccurrences != 24 || got.Coverage.UIOccurrences != 399 || got.Coverage.NamedConfigurationOccurrences != 310 || got.Coverage.UnnamedConfigurationOccurrences != 6 {
		t.Fatal("export columns were lost, deduplicated, or counted as UI/model occurrences")
	}
	if got.Datasets[0].ExportFields[0].Name != got.Datasets[0].ExportFields[1].Name || got.Datasets[0].ExportFields[0].SourcePointer == got.Datasets[0].ExportFields[1].SourcePointer {
		t.Fatal("repeated labels lost their independent source positions")
	}
}

func TestPlatformDictionaryLegacyOmitsExportFields(t *testing.T) {
	c := legacyExportDictionary(t)
	if c.CatalogSHA256 != "1ebdaa3fb499a49cfced4eea1b278e88a692290b15d704ef6a9e1a60a25ff61a" || c.SchemaVersion != 2 {
		t.Fatal("published v1 bytes or schema changed")
	}
	raw, err := json.Marshal(c)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), `"export_fields"`) || strings.Contains(string(raw), `"export_column_occurrences"`) {
		t.Fatal("legacy response acquired empty export properties")
	}
	if _, err := decodePlatformDictionary(mustExportCatalogJSON(t, c.platformDictionaryCatalog)); err != nil {
		t.Fatal("legacy catalog without export fields was rejected:", err)
	}
}

func TestPlatformDictionaryExportVersions(t *testing.T) {
	catalogs, versions, err := loadPlatformDictionaries(platformDictionaryFiles)
	if err != nil {
		t.Fatal(err)
	}
	if len(versions) != 2 || versions[0] != "2026-12-11-evidence-v2" || versions[1] != "2026-12-11-evidence-v1" {
		t.Fatal("published versions were lost or incorrectly ordered:", versions)
	}
	legacy := catalogs["2026-12-11-evidence-v1"]
	current := catalogs["2026-12-11-evidence-v2"]
	if legacy.Coverage.ExportColumnOccurrences != 0 || legacy.CatalogSHA256 != "1ebdaa3fb499a49cfced4eea1b278e88a692290b15d704ef6a9e1a60a25ff61a" {
		t.Fatal("export release changed the published legacy catalog")
	}
	if current.Coverage.ExportColumnOccurrences != 24 || current.CatalogSHA256 != "fd6ea165681dfd4c009c0870342684187852ed6f38b57697fc1cf32dd9e2059d" {
		t.Fatal("export release differs from its pinned catalog")
	}
}

func mustExportCatalogJSON(t *testing.T, c platformDictionaryCatalog) []byte {
	t.Helper()
	raw, err := json.Marshal(c)
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func TestPlatformDictionaryRejectsFalseExportEvidence(t *testing.T) {
	tests := []struct {
		name   string
		mutate func(*platformDictionaryCatalog)
	}{
		{"missing source", func(c *platformDictionaryCatalog) { c.Datasets[0].ExportFields[0].SourceID = "missing" }},
		{"UI source for export", func(c *platformDictionaryCatalog) {
			c.Datasets[0].ExportFields[0].SourceID = c.Datasets[0].UIFields[0].SourceID
		}},
		{"model source for export", func(c *platformDictionaryCatalog) {
			c.Datasets[0].ExportFields[0].SourceID = c.Datasets[0].ModelFields[0].SourceID
		}},
		{"export source for UI", func(c *platformDictionaryCatalog) { c.Datasets[0].UIFields[0].SourceID = "synthetic-export" }},
		{"export source for model", func(c *platformDictionaryCatalog) {
			source := "synthetic-export"
			c.Datasets[0].CompleteConfigurationSourceID = &source
			c.Datasets[0].ModelFields[0].SourceID = source
		}},
		{"unused export source", func(c *platformDictionaryCatalog) {
			c.Datasets[0].ExportFields = nil
			c.Coverage.ExportColumnOccurrences = 0
		}},
		{"export source origin", func(c *platformDictionaryCatalog) {
			value := "https://youshu.tencent.com"
			c.Sources[len(c.Sources)-1].Origin = &value
		}},
		{"export source path", func(c *platformDictionaryCatalog) { value := "/export"; c.Sources[len(c.Sources)-1].Path = &value }},
		{"export source article", func(c *platformDictionaryCatalog) { value := 1; c.Sources[len(c.Sources)-1].ArticleID = &value }},
		{"wrong ID", func(c *platformDictionaryCatalog) { c.Datasets[0].ExportFields[0].ID = "ui-000" }},
		{"UI role", func(c *platformDictionaryCatalog) { c.Datasets[0].ExportFields[0].Role = "table_header" }},
		{"blank name", func(c *platformDictionaryCatalog) { c.Datasets[0].ExportFields[0].Name = " " }},
		{"changed raw label", func(c *platformDictionaryCatalog) { c.Datasets[0].ExportFields[0].RawLabel = "other" }},
		{"wrong position", func(c *platformDictionaryCatalog) { c.Datasets[0].ExportFields[0].Position = 1 }},
		{"missing group", func(c *platformDictionaryCatalog) { c.Datasets[0].ExportFields[0].GroupLabel = nil }},
		{"blank group", func(c *platformDictionaryCatalog) { value := " "; c.Datasets[0].ExportFields[0].GroupLabel = &value }},
		{"wrong group order", func(c *platformDictionaryCatalog) { c.Datasets[0].ExportFields[0].GroupOrder = 0 }},
		{"wrong pointer column", func(c *platformDictionaryCatalog) {
			c.Datasets[0].ExportFields[0].SourcePointer = "/sheets/0/columns/1"
		}},
		{"wrong pointer sheet", func(c *platformDictionaryCatalog) {
			c.Datasets[0].ExportFields[0].SourcePointer = "/sheets/1/columns/0"
		}},
		{"UI raw position", func(c *platformDictionaryCatalog) {
			c.Datasets[0].ExportFields[0].RawPosition = &platformDictionaryRawPosition{Array: "raw_metadata.filter_labels", Index: 0}
		}},
		{"missing parents array", func(c *platformDictionaryCatalog) { c.Datasets[0].ExportFields[0].ParentCandidates = nil }},
		{"grafted widget", func(c *platformDictionaryCatalog) {
			c.Datasets[0].ExportFields[0].ParentCandidates = []platformDictionaryParent{{WidgetID: 1, Title: "guessed"}}
		}},
		{"confirmed status", func(c *platformDictionaryCatalog) { c.Datasets[0].ExportFields[0].SemanticStatus = "document_matched" }},
		{"missing verified array", func(c *platformDictionaryCatalog) { c.Datasets[0].ExportFields[0].VerifiedAttributes = nil }},
		{"verified definition", func(c *platformDictionaryCatalog) {
			value := "guessed"
			c.Datasets[0].ExportFields[0].Attributes.Definition = &value
			c.Datasets[0].ExportFields[0].VerifiedAttributes = []string{"definition"}
		}},
		{"missing references array", func(c *platformDictionaryCatalog) { c.Datasets[0].ExportFields[0].References = nil }},
		{"grafted reference", func(c *platformDictionaryCatalog) {
			c.Datasets[0].ExportFields[0].References = []platformDictionaryReference{{ReferenceID: c.Definitions[0].ID, Relation: "reference_only"}}
		}},
		{"missing count", func(c *platformDictionaryCatalog) { c.Coverage.ExportColumnOccurrences = 0 }},
		{"partial count", func(c *platformDictionaryCatalog) { c.Coverage.ExportColumnOccurrences = 23 }},
		{"inflated UI count", func(c *platformDictionaryCatalog) { c.Coverage.UIOccurrences += 24 }},
		{"inflated model count", func(c *platformDictionaryCatalog) { c.Coverage.NamedConfigurationOccurrences += 24 }},
	}
	for _, key := range []string{"definition", "unit", "grain", "refresh_frequency", "formula"} {
		tests = append(tests, struct {
			name   string
			mutate func(*platformDictionaryCatalog)
		}{"guessed " + key, func(c *platformDictionaryCatalog) {
			value := "guessed"
			field := &c.Datasets[0].ExportFields[0]
			switch key {
			case "definition":
				field.Attributes.Definition = &value
			case "unit":
				field.Attributes.Unit = &value
			case "grain":
				field.Attributes.Grain = &value
			case "refresh_frequency":
				field.Attributes.RefreshFrequency = &value
			case "formula":
				field.Attributes.Formula = &value
			}
		}})
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			c := providedExportDictionary(t)
			tt.mutate(&c)
			if _, err := decodePlatformDictionary(mustExportCatalogJSON(t, c)); err == nil {
				t.Fatal("accepted false export evidence")
			}
		})
	}
}

func TestPlatformDictionaryExportRejectsModelIdentity(t *testing.T) {
	raw := mustExportCatalogJSON(t, providedExportDictionary(t))
	var catalog map[string]any
	if err := json.Unmarshal(raw, &catalog); err != nil {
		t.Fatal(err)
	}
	field := catalog["datasets"].([]any)[0].(map[string]any)["export_fields"].([]any)[0].(map[string]any)
	field["model_field_id"] = 123
	raw, err := json.Marshal(catalog)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := decodePlatformDictionary(raw); err == nil {
		t.Fatal("export column acquired a model identity")
	}
}
