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
	if strings.Contains(string(raw), `"export_fields"`) || strings.Contains(string(raw), `"export_column_occurrences"`) || strings.Contains(string(raw), `"report_notes"`) {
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
	if len(versions) != 3 || versions[0] != "2026-12-11-evidence-v3" || catalogs["2026-12-11-evidence-v1"].CatalogVersion != "2026-12-11-evidence-v1" || catalogs["2026-12-11-evidence-v2"].CatalogVersion != "2026-12-11-evidence-v2" {
		t.Fatal("published versions were lost or incorrectly ordered:", versions)
	}
	for i := 1; i < len(versions); i++ {
		if versions[i-1] <= versions[i] {
			t.Fatal("published versions are not ordered newest first:", versions)
		}
	}
	legacy := catalogs["2026-12-11-evidence-v1"]
	current := catalogs["2026-12-11-evidence-v2"]
	latest := catalogs["2026-12-11-evidence-v3"]
	if latest.CatalogSHA256 != platformDictionaryDigests[latest.CatalogVersion] || latest.CatalogSHA256 == "" {
		t.Fatal("latest version differs from its reviewed pin")
	}
	if legacy.Coverage.ExportColumnOccurrences != 0 || legacy.CatalogSHA256 != "1ebdaa3fb499a49cfced4eea1b278e88a692290b15d704ef6a9e1a60a25ff61a" {
		t.Fatal("export release changed the published legacy catalog")
	}
	if current.Coverage.ExportColumnOccurrences != 24 || current.CatalogSHA256 != "fd6ea165681dfd4c009c0870342684187852ed6f38b57697fc1cf32dd9e2059d" {
		t.Fatal("export release differs from its pinned catalog")
	}
	for _, catalog := range []platformDictionaryResponse{legacy, current} {
		raw, err := json.Marshal(catalog)
		if err != nil || strings.Contains(string(raw), `"report_notes"`) {
			t.Fatal("original v1/v2 response acquired report notes")
		}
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

func boundExportDictionary(t *testing.T) platformDictionaryCatalog {
	t.Helper()
	c := providedExportDictionary(t)
	d := &c.Datasets[0]
	rootIndex := 0
	for _, w := range d.Widgets {
		if w.ParentID == nil {
			rootIndex++
		}
	}
	parent := platformDictionaryParent{WidgetID: 1000000001, Title: "合成完整表"}
	d.Widgets = append(d.Widgets,
		platformDictionaryWidget{ID: parent.WidgetID, Title: parent.Title, Children: []int64{}},
		platformDictionaryWidget{ID: 1000000002, Title: parent.Title, Children: []int64{}},
	)
	for i := range d.ExportFields {
		name := fmt.Sprintf("合成列%02d", i)
		d.ExportFields[i].Name, d.ExportFields[i].RawLabel = name, name
		d.ExportFields[i].ParentCandidates = []platformDictionaryParent{parent}
		d.ModelFields = append(d.ModelFields, platformDictionaryModelField{
			ID: fmt.Sprintf("model-%d-%d", parent.WidgetID, i), Name: name, WidgetID: parent.WidgetID, Position: i,
			SourceID: *d.CompleteConfigurationSourceID, SourcePointer: fmt.Sprintf("/widgets/%d/fields/%d", rootIndex, i),
			SemanticStatus: "unknown", VerifiedAttributes: []string{}, References: []platformDictionaryReference{},
		})
	}
	c.Coverage.NamedConfigurationOccurrences += len(d.ExportFields)
	return c
}

func TestPlatformDictionaryWholeExportParent(t *testing.T) {
	c := boundExportDictionary(t)
	got, err := decodePlatformDictionary(mustExportCatalogJSON(t, c))
	if err != nil {
		t.Fatal(err)
	}
	if len(got.Datasets[0].ExportFields) != 24 || got.Datasets[0].ExportFields[0].SemanticStatus != "unknown" || got.Datasets[0].ExportFields[0].Attributes.Definition != nil {
		t.Fatal("whole-table structure association changed semantic claims")
	}
	for _, f := range got.Datasets[0].ExportFields {
		if len(f.ParentCandidates) != 1 || f.ParentCandidates[0].WidgetID != 1000000001 {
			t.Fatal("whole-table association was lost")
		}
	}
}

func TestPlatformDictionaryRejectsPartialExportParent(t *testing.T) {
	tests := []struct {
		name   string
		mutate func(*platformDictionaryCatalog)
	}{
		{"partial association", func(c *platformDictionaryCatalog) {
			c.Datasets[0].ExportFields[1].ParentCandidates = []platformDictionaryParent{}
		}},
		{"first column unbound", func(c *platformDictionaryCatalog) {
			c.Datasets[0].ExportFields[0].ParentCandidates = []platformDictionaryParent{}
		}},
		{"different parents", func(c *platformDictionaryCatalog) {
			c.Datasets[0].ExportFields[1].ParentCandidates[0].WidgetID = 1000000002
		}},
		{"multiple parents", func(c *platformDictionaryCatalog) {
			c.Datasets[0].ExportFields[0].ParentCandidates = append(c.Datasets[0].ExportFields[0].ParentCandidates, platformDictionaryParent{WidgetID: 1000000002, Title: "合成完整表"})
		}},
		{"same title wrong table", func(c *platformDictionaryCatalog) {
			for i := range c.Datasets[0].ExportFields {
				c.Datasets[0].ExportFields[i].ParentCandidates[0].WidgetID = 1000000002
			}
		}},
		{"unknown widget", func(c *platformDictionaryCatalog) {
			for i := range c.Datasets[0].ExportFields {
				c.Datasets[0].ExportFields[i].ParentCandidates[0].WidgetID = 1000000003
			}
		}},
		{"wrong title", func(c *platformDictionaryCatalog) {
			for i := range c.Datasets[0].ExportFields {
				c.Datasets[0].ExportFields[i].ParentCandidates[0].Title = "其他表名"
			}
		}},
		{"wrong export name", func(c *platformDictionaryCatalog) {
			c.Datasets[0].ExportFields[0].Name = "其他列"
			c.Datasets[0].ExportFields[0].RawLabel = "其他列"
		}},
		{"model order differs", func(c *platformDictionaryCatalog) {
			items := c.Datasets[0].ModelFields
			n := len(items)
			items[n-2].Name, items[n-1].Name = items[n-1].Name, items[n-2].Name
		}},
		{"missing model column", func(c *platformDictionaryCatalog) {
			c.Datasets[0].ModelFields = c.Datasets[0].ModelFields[:len(c.Datasets[0].ModelFields)-1]
			c.Coverage.NamedConfigurationOccurrences--
		}},
		{"extra model column", func(c *platformDictionaryCatalog) {
			items := &c.Datasets[0].ModelFields
			field := (*items)[len(*items)-1]
			field.ID = "model-1000000001-24"
			field.Position = 24
			field.SourcePointer = strings.TrimSuffix(field.SourcePointer, "/23") + "/24"
			*items = append(*items, field)
			c.Coverage.NamedConfigurationOccurrences++
		}},
		{"extra unnamed column", func(c *platformDictionaryCatalog) {
			items := c.Datasets[0].ModelFields
			field := items[len(items)-1]
			field.ID = "model-1000000001-24"
			field.Position = 24
			field.Name = ""
			field.SourcePointer = strings.TrimSuffix(field.SourcePointer, "/23") + "/24"
			c.Datasets[0].UnnamedConfigurationEntries = append(c.Datasets[0].UnnamedConfigurationEntries, field)
			c.Coverage.UnnamedConfigurationOccurrences++
		}},
		{"model source differs", func(c *platformDictionaryCatalog) {
			items := c.Datasets[0].ModelFields
			items[len(items)-1].SourceID = "synthetic-export"
		}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			c := boundExportDictionary(t)
			tt.mutate(&c)
			if _, err := decodePlatformDictionary(mustExportCatalogJSON(t, c)); err == nil {
				t.Fatal("accepted an incomplete or mismatched table association")
			}
		})
	}
}

func TestPlatformDictionaryLegacyV2ExportUnbound(t *testing.T) {
	raw, err := platformDictionaryFiles.ReadFile("platform_dictionary_catalogs/tencent-youshu.2026-12-11-evidence-v2.json")
	if err != nil {
		t.Fatal(err)
	}
	c, err := decodePlatformDictionary(raw)
	if err != nil {
		t.Fatal(err)
	}
	if c.CatalogSHA256 != "fd6ea165681dfd4c009c0870342684187852ed6f38b57697fc1cf32dd9e2059d" {
		t.Fatal("original v2 changed")
	}
	for _, d := range c.Datasets {
		for _, f := range d.ExportFields {
			if f.ParentCandidates == nil || len(f.ParentCandidates) != 0 {
				t.Fatal("original v2 export acquired a model association")
			}
		}
	}
}

func notedExportDictionary(t *testing.T) platformDictionaryCatalog {
	t.Helper()
	c := boundExportDictionary(t)
	c.Datasets[0].ReportNotes = []platformDictionaryReportNote{{
		ID: "note-000", WidgetID: 1000000001, Content: "合成说明原文\n保留第二行。", SourceID: *c.Datasets[0].CompleteConfigurationSourceID,
		SourcePointer: "/notes/0/note", Warnings: []string{"仅独立原文，不自动回填字段定义。"},
	}}
	return c
}

func TestPlatformDictionaryReportNotes(t *testing.T) {
	c := notedExportDictionary(t)
	for i := 1; i < 7; i++ {
		note := c.Datasets[0].ReportNotes[0]
		note.ID = fmt.Sprintf("note-%03d", i)
		note.SourcePointer = fmt.Sprintf("/notes/%d/note", i)
		c.Datasets[0].ReportNotes = append(c.Datasets[0].ReportNotes, note)
	}
	c.Datasets[0].ReportNotes[0].Content = strings.Repeat("字", 16383) + "\n"
	got, err := decodePlatformDictionary(mustExportCatalogJSON(t, c))
	if err != nil {
		t.Fatal(err)
	}
	if len(got.Datasets[0].ReportNotes) != 7 || got.Datasets[0].ReportNotes[0].Content != c.Datasets[0].ReportNotes[0].Content || got.Coverage != c.Coverage {
		t.Fatal("notes changed text, character limits, or field counts")
	}
}

func TestPlatformDictionaryRejectsReportNotes(t *testing.T) {
	tests := []struct {
		name   string
		mutate func(*platformDictionaryCatalog)
	}{
		{"wrong ID", func(c *platformDictionaryCatalog) { c.Datasets[0].ReportNotes[0].ID = "note-001" }},
		{"wrong note pointer", func(c *platformDictionaryCatalog) { c.Datasets[0].ReportNotes[0].SourcePointer = "/notes/1/note" }},
		{"widget field pointer", func(c *platformDictionaryCatalog) { c.Datasets[0].ReportNotes[0].SourcePointer = "/widgets/0/fields/0" }},
		{"missing widget", func(c *platformDictionaryCatalog) { c.Datasets[0].ReportNotes[0].WidgetID = 1000000003 }},
		{"export source", func(c *platformDictionaryCatalog) { c.Datasets[0].ReportNotes[0].SourceID = "synthetic-export" }},
		{"other configuration source", func(c *platformDictionaryCatalog) {
			current := c.Datasets[0].ReportNotes[0].SourceID
			for _, source := range c.Sources {
				if source.Kind == "model_configuration" && source.ID != current {
					c.Datasets[0].ReportNotes[0].SourceID = source.ID
					return
				}
			}
			t.Fatal("fixture lacks a second configuration source")
		}},
		{"empty text", func(c *platformDictionaryCatalog) { c.Datasets[0].ReportNotes[0].Content = "" }},
		{"blank text", func(c *platformDictionaryCatalog) { c.Datasets[0].ReportNotes[0].Content = " \n\t" }},
		{"NUL text", func(c *platformDictionaryCatalog) { c.Datasets[0].ReportNotes[0].Content = "原文\x00内容" }},
		{"too many characters", func(c *platformDictionaryCatalog) {
			c.Datasets[0].ReportNotes[0].Content = strings.Repeat("字", 16385)
		}},
		{"missing warnings array", func(c *platformDictionaryCatalog) { c.Datasets[0].ReportNotes[0].Warnings = nil }},
		{"blank warning", func(c *platformDictionaryCatalog) { c.Datasets[0].ReportNotes[0].Warnings = []string{" "} }},
		{"note used as matched definition", func(c *platformDictionaryCatalog) {
			field := &c.Datasets[0].UIFields[0]
			field.SemanticStatus = "document_matched"
			field.Attributes.Definition = &c.Datasets[0].ReportNotes[0].Content
			field.VerifiedAttributes = []string{"definition"}
			field.References = []platformDictionaryReference{{ReferenceID: "note-000", Relation: "matched"}}
		}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			c := notedExportDictionary(t)
			tt.mutate(&c)
			if _, err := decodePlatformDictionary(mustExportCatalogJSON(t, c)); err == nil {
				t.Fatal("accepted false report-note evidence")
			}
		})
	}
}

func TestPlatformDictionaryReportNoteRejectsDefinitionProperty(t *testing.T) {
	var catalog map[string]any
	if err := json.Unmarshal(mustExportCatalogJSON(t, notedExportDictionary(t)), &catalog); err != nil {
		t.Fatal(err)
	}
	note := catalog["datasets"].([]any)[0].(map[string]any)["report_notes"].([]any)[0].(map[string]any)
	note["definition"] = "guessed"
	raw, err := json.Marshal(catalog)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := decodePlatformDictionary(raw); err == nil {
		t.Fatal("report note acquired a semantic definition property")
	}
}

func TestPlatformDictionaryChannelV3CatalogEvidence(t *testing.T) {
	raw, err := platformDictionaryFiles.ReadFile("platform_dictionary_catalogs/tencent-youshu.2026-12-11-evidence-v3.json")
	if err != nil {
		t.Fatal(err)
	}
	c, err := decodePlatformDictionary(raw)
	if err != nil {
		t.Fatal(err)
	}
	for _, d := range c.Datasets {
		if d.ID != "candidate-17" {
			continue
		}
		if len(d.ModelFields) != 425 || len(d.Widgets) != 168 || len(d.ReportNotes) != 7 || len(d.ExportFields) != 24 {
			t.Fatal("configured channel evidence lost its distinct records")
		}
		for _, field := range d.ExportFields {
			if len(field.ParentCandidates) != 1 || field.ParentCandidates[0] != (platformDictionaryParent{WidgetID: 35605880, Title: "二级渠道明细表"}) {
				t.Fatal("actual full export table association differs")
			}
		}
		return
	}
	t.Fatal("configured channel evidence is missing")
}
