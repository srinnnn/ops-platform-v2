package core

import (
	"fmt"
	"path"
	"strings"
	"time"
	"unicode/utf8"
)

func dictionaryInvalid() error { return fmt.Errorf("invalid platform dictionary catalog") }
func dictionaryText(s string) bool {
	return strings.TrimSpace(s) != "" && !strings.ContainsAny(s, "\x00\r\n\t")
}
func dictionaryPath(s string) bool {
	return strings.HasPrefix(s, "/") && path.Clean(s) == s && !strings.ContainsAny(s, "?#%\\")
}
func dictionarySource(s platformDictionarySource) bool {
	if !platformDictionaryID.MatchString(s.ID) || !platformDictionaryID.MatchString(s.EvidenceFile) || !strings.HasSuffix(s.EvidenceFile, ".json") || !platformDictionarySHA.MatchString(s.EvidenceSHA256) {
		return false
	}
	if _, err := time.Parse(time.DateOnly, s.CheckedAt); err != nil {
		return false
	}
	switch s.Kind {
	case "frozen_baseline", "source_assessment", "provided_export_schema":
		return s.Origin == nil && s.Path == nil && s.ArticleID == nil
	case "ui_observation":
		return s.Origin != nil && *s.Origin == "https://youshu.tencent.com" && s.Path == nil && s.ArticleID == nil
	case "model_configuration":
		return s.Origin != nil && *s.Origin == "https://bi.zhls.qq.com" && s.Path != nil && *s.Path == "/server/api/widget/list" && s.ArticleID == nil
	case "platform_notice":
		return s.Origin != nil && *s.Origin == "https://youshu.tencent.com" && s.Path != nil && *s.Path == "/dc/auto/report/page" && s.ArticleID == nil
	case "official_document":
		if s.Origin == nil || s.Path == nil || !dictionaryPath(*s.Path) {
			return false
		}
		return *s.Origin == "https://mp.zhls.qq.com" && *s.Path == "/youshu-docs/manual/youshu/metrics.html" && s.ArticleID == nil || *s.Origin == "https://youshu.tencent.com" && *s.Path == "/portal-web/help.html" && s.ArticleID != nil && *s.ArticleID > 0
	}
	return false
}
func dictionaryAttributeMap(a platformDictionaryAttributes) map[string]*string {
	return map[string]*string{"definition": a.Definition, "unit": a.Unit, "grain": a.Grain, "refresh_frequency": a.RefreshFrequency, "formula": a.Formula}
}
func dictionaryAttributes(a platformDictionaryAttributes, verified []string, status, name string, refs []platformDictionaryReference, definitions map[string]platformDictionaryDefinition, config bool) bool {
	if verified == nil || refs == nil {
		return false
	}
	attrs := dictionaryAttributeMap(a)
	marked := map[string]bool{}
	for _, key := range verified {
		value, ok := attrs[key]
		if !ok || value == nil || marked[key] || !dictionaryText(*value) {
			return false
		}
		marked[key] = true
	}
	for key, value := range attrs {
		if (value != nil) != marked[key] {
			return false
		}
	}
	matched := []platformDictionaryDefinition{}
	seen := map[string]bool{}
	for _, r := range refs {
		definition, ok := definitions[r.ReferenceID]
		if !ok || seen[r.ReferenceID] {
			return false
		}
		seen[r.ReferenceID] = true
		if r.Relation == "matched" {
			if definition.ConflictGroup != nil || definition.Label != name {
				return false
			}
			matched = append(matched, definition)
		} else if r.Relation != "reference_only" {
			return false
		}
	}
	switch status {
	case "unknown", "related_reference":
		return len(verified) == 0 && len(matched) == 0
	case "configuration_label_explicit":
		return config && len(verified) == 1 && verified[0] == "grain" && a.Grain != nil && strings.Contains(name, *a.Grain) && len(matched) == 0
	case "document_matched":
		if config || len(verified) == 0 || len(matched) == 0 {
			return false
		}
		for _, key := range verified {
			found := false
			for _, definition := range matched {
				v := dictionaryAttributeMap(definition.Attributes)[key]
				if v != nil && *v == *attrs[key] {
					found = true
				}
			}
			if !found {
				return false
			}
		}
		return true
	}
	return false
}
func dictionaryGraph(widgets []platformDictionaryWidget) (map[int64]platformDictionaryWidget, bool) {
	graph := map[int64]platformDictionaryWidget{}
	for _, w := range widgets {
		if w.ID <= 0 || w.Children == nil {
			return nil, false
		}
		if _, exists := graph[w.ID]; exists {
			return nil, false
		}
		graph[w.ID] = w
	}
	roots := []int64{}
	for _, w := range widgets {
		if w.ParentID == nil {
			roots = append(roots, w.ID)
		} else {
			p, ok := graph[*w.ParentID]
			if !ok {
				return nil, false
			}
			found := false
			for _, id := range p.Children {
				if id == w.ID {
					found = true
				}
			}
			if !found {
				return nil, false
			}
		}
		children := map[int64]bool{}
		for _, id := range w.Children {
			child, ok := graph[id]
			if !ok || children[id] || child.ParentID == nil || *child.ParentID != w.ID {
				return nil, false
			}
			children[id] = true
		}
	}
	visited := map[int64]bool{}
	var visit func(int64) bool
	visit = func(id int64) bool {
		if visited[id] {
			return false
		}
		visited[id] = true
		for _, child := range graph[id].Children {
			if !visit(child) {
				return false
			}
		}
		return true
	}
	for _, root := range roots {
		if !visit(root) {
			return nil, false
		}
	}
	return graph, len(visited) == len(graph)
}

func dictionaryExportParent(d platformDictionaryDataset, graph map[int64]platformDictionaryWidget) bool {
	if len(d.ExportFields) == 0 {
		return true
	}
	parents := d.ExportFields[0].ParentCandidates
	for _, f := range d.ExportFields {
		if len(f.ParentCandidates) != len(parents) || len(parents) == 1 && f.ParentCandidates[0] != parents[0] {
			return false
		}
	}
	if len(parents) == 0 {
		return true
	}
	parent := parents[0]
	widget, ok := graph[parent.WidgetID]
	if !ok || widget.Title != parent.Title {
		return false
	}
	fields := make(map[int]string)
	for _, f := range d.ModelFields {
		if f.WidgetID == parent.WidgetID {
			fields[f.Position] = f.Name
		}
	}
	if len(fields) != len(d.ExportFields) {
		return false
	}
	for _, f := range d.UnnamedConfigurationEntries {
		if f.WidgetID == parent.WidgetID {
			return false
		}
	}
	for _, f := range d.ExportFields {
		if fields[f.Position] != f.Name {
			return false
		}
	}
	return true
}

func validatePlatformDictionary(c platformDictionaryCatalog) error {
	invalid := dictionaryInvalid()
	if c.SchemaVersion != 2 || c.PlatformID != "tencent-youshu" || c.PlatformName != "腾讯有数" || !platformDictionaryVersion(c.CatalogVersion) || c.Status != "evidence_and_gaps_verified" || c.Scope != "current_authorized_visible_scope" || c.Sources == nil || c.Definitions == nil || len(c.Datasets) == 0 || c.Coverage.UniqueFieldCount != nil || c.Coverage.PlatformComplete {
		return invalid
	}
	sources := map[string]platformDictionarySource{}
	for _, s := range c.Sources {
		if !dictionarySource(s) {
			return invalid
		}
		if _, exists := sources[s.ID]; exists {
			return invalid
		}
		sources[s.ID] = s
	}
	if sources[c.BaselineSourceID].Kind != "frozen_baseline" || sources[c.AssessmentSourceID].Kind != "source_assessment" {
		return invalid
	}
	definitions := map[string]platformDictionaryDefinition{}
	for _, d := range c.Definitions {
		if !platformDictionaryID.MatchString(d.ID) || !dictionaryText(d.Label) || len(d.DocumentPath) == 0 || sources[d.SourceID].Kind != "official_document" || d.Location.HTMLTag != "p" || d.Location.HTMLLine < 1 || d.Location.HTMLColumn < 0 || d.Location.GlobalParagraphOrdinal < 1 || d.Location.SectionParagraphOrdinal < 1 {
			return invalid
		}
		if _, exists := definitions[d.ID]; exists {
			return invalid
		}
		definitions[d.ID] = d
	}
	counts := platformDictionaryCoverage{Candidates: len(c.Datasets)}
	exportSources := map[string]bool{}
	ids := map[string]bool{}
	locators := map[string]bool{}
	for pi, d := range c.Datasets {
		if !platformDictionaryID.MatchString(d.ID) || ids[d.ID] || !dictionaryText(d.Name) || !dictionaryText(d.Section) || d.Locator.Origin != "https://youshu.tencent.com" || !strings.HasPrefix(d.Locator.Path, "/dc/auto/") || !dictionaryPath(d.Locator.Path) || d.SourceStandardness != "unverified" || d.CoverageStatus != "partial" || len(d.Gaps) == 0 || d.UIFields == nil || d.ModelFields == nil || d.UnnamedConfigurationEntries == nil || d.Widgets == nil || d.ReferenceSourceIDs == nil {
			return invalid
		}
		ids[d.ID] = true
		for _, v := range []*string{d.Locator.ReportID, d.Locator.ApplicationID} {
			if v != nil && !platformDictionaryDigits.MatchString(*v) {
				return invalid
			}
		}
		locator := d.Section + "/" + d.NavigationGroup + "/" + d.Name
		if locators[locator] {
			return invalid
		}
		locators[locator] = true
		for _, sid := range d.ReferenceSourceIDs {
			if sources[sid].Kind != "official_document" {
				return invalid
			}
		}
		if d.EvidenceStatus != "observed" && d.EvidenceStatus != "datasource_not_configured" {
			return invalid
		}
		graph, ok := dictionaryGraph(d.Widgets)
		if !ok {
			return invalid
		}
		switch d.ConfigurationStatus {
		case "complete_single_response":
			if d.EvidenceStatus != "observed" || d.CompleteConfigurationSourceID == nil || sources[*d.CompleteConfigurationSourceID].Kind != "model_configuration" || len(d.Widgets) == 0 {
				return invalid
			}
			counts.CompleteConfigurationReports++
		case "unverified":
			if d.CompleteConfigurationSourceID != nil || len(d.Widgets) > 0 || len(d.ModelFields) > 0 || len(d.UnnamedConfigurationEntries) > 0 || d.EvidenceStatus != "observed" {
				return invalid
			}
		case "datasource_not_configured":
			if d.EvidenceStatus != "datasource_not_configured" || d.CompleteConfigurationSourceID != nil || len(d.Widgets) > 0 || len(d.ModelFields) > 0 || len(d.UnnamedConfigurationEntries) > 0 {
				return invalid
			}
			counts.DatasourceUnconfiguredReports++
		default:
			return invalid
		}
		occurrenceIDs := map[string]bool{}
		for fi, f := range d.UIFields {
			if f.ID != fmt.Sprintf("ui-%03d", fi) || occurrenceIDs[f.ID] || !dictionaryText(f.Name) || f.RawLabel != f.Name || f.Position != fi || f.GroupOrder < 0 || sources[f.SourceID].Kind != "ui_observation" || f.SourcePointer != fmt.Sprintf("/records/%d/fields/%d", pi, fi) || !platformDictionaryUIPointer.MatchString(f.SourcePointer) {
				return invalid
			}
			occurrenceIDs[f.ID] = true
			switch f.Role {
			case "metric_card", "metric_switch", "table_header", "filter", "metric_switch_candidate", "metric_card_candidate", "ui_label_role_unverified":
			default:
				return invalid
			}
			if f.RawPosition != nil && (f.RawPosition.Array != "raw_metadata.filter_labels" || f.RawPosition.Index < 0) {
				return invalid
			}
			if f.ParentCandidates == nil {
				return invalid
			}
			parents := map[int64]bool{}
			for _, parent := range f.ParentCandidates {
				w, ok := graph[parent.WidgetID]
				if !ok || parents[parent.WidgetID] || w.Title != parent.Title {
					return invalid
				}
				parents[parent.WidgetID] = true
			}
			if !dictionaryAttributes(f.Attributes, f.VerifiedAttributes, f.SemanticStatus, f.Name, f.References, definitions, false) {
				return invalid
			}
			if f.SemanticStatus == "document_matched" {
				if len(f.ParentCandidates) != 1 {
					return invalid
				}
				for _, ref := range f.References {
					if ref.Relation == "matched" {
						doc := definitions[ref.ReferenceID]
						if len(doc.DocumentPath) < 3 || doc.DocumentPath[0] != d.Section || doc.DocumentPath[1] != d.Name || doc.DocumentPath[len(doc.DocumentPath)-1] != f.ParentCandidates[0].Title {
							return invalid
						}
					}
				}
			}
		}
		for fi, f := range d.ExportFields {
			if f.ID != fmt.Sprintf("export-%03d", fi) || f.Role != "export_column" || !dictionaryText(f.Name) || f.RawLabel != f.Name || f.Position != fi || f.GroupLabel == nil || !dictionaryText(*f.GroupLabel) || f.GroupOrder != 1 || sources[f.SourceID].Kind != "provided_export_schema" || f.SourcePointer != fmt.Sprintf("/sheets/0/columns/%d", fi) || f.RawPosition != nil || f.ParentCandidates == nil || len(f.ParentCandidates) > 1 || f.SemanticStatus != "unknown" || f.VerifiedAttributes == nil || len(f.VerifiedAttributes) != 0 || f.References == nil || len(f.References) != 0 {
				return invalid
			}
			for _, value := range dictionaryAttributeMap(f.Attributes) {
				if value != nil {
					return invalid
				}
			}
			exportSources[f.SourceID] = true
		}
		modelIDs := map[string]bool{}
		sourcePositions := map[string]bool{}
		widgetFieldIDs := map[int64]bool{}
		validateModel := func(f platformDictionaryModelField, named bool) bool {
			if !platformDictionaryID.MatchString(f.ID) || modelIDs[f.ID] || f.Position < 0 || (strings.TrimSpace(f.Name) != "") != named || f.ID != fmt.Sprintf("model-%d-%d", f.WidgetID, f.Position) || f.PhysicalColumnName != nil || f.PhysicalType != nil || f.APIKey != nil || d.CompleteConfigurationSourceID == nil || f.SourceID != *d.CompleteConfigurationSourceID || !platformDictionaryModelPointer.MatchString(f.SourcePointer) || sourcePositions[f.SourcePointer] {
				return false
			}
			if _, ok := graph[f.WidgetID]; !ok {
				return false
			}
			for _, id := range []*int64{f.ModelFieldID, f.WidgetFieldID} {
				if id != nil && *id <= 0 {
					return false
				}
			}
			if f.WidgetFieldID != nil {
				if widgetFieldIDs[*f.WidgetFieldID] {
					return false
				}
				widgetFieldIDs[*f.WidgetFieldID] = true
			}
			if !dictionaryAttributes(f.Attributes, f.VerifiedAttributes, f.SemanticStatus, f.Name, f.References, definitions, true) {
				return false
			}
			modelIDs[f.ID] = true
			sourcePositions[f.SourcePointer] = true
			return true
		}
		for _, f := range d.ModelFields {
			if !validateModel(f, true) {
				return invalid
			}
		}
		for _, f := range d.UnnamedConfigurationEntries {
			if !validateModel(f, false) {
				return invalid
			}
		}
		if !dictionaryExportParent(d, graph) {
			return invalid
		}
		for ni, note := range d.ReportNotes {
			if note.ID != fmt.Sprintf("note-%03d", ni) || d.CompleteConfigurationSourceID == nil || note.SourceID != *d.CompleteConfigurationSourceID || sources[note.SourceID].Kind != "model_configuration" || note.SourcePointer != fmt.Sprintf("/notes/%d/note", ni) || !utf8.ValidString(note.Content) || strings.TrimSpace(note.Content) == "" || utf8.RuneCountInString(note.Content) > 16384 || strings.ContainsRune(note.Content, '\x00') || note.Warnings == nil {
				return invalid
			}
			if _, exists := graph[note.WidgetID]; !exists {
				return invalid
			}
			for _, warning := range note.Warnings {
				if !dictionaryText(warning) {
					return invalid
				}
			}
		}
		counts.UIOccurrences += len(d.UIFields)
		counts.ExportColumnOccurrences += len(d.ExportFields)
		counts.NamedConfigurationOccurrences += len(d.ModelFields)
		counts.UnnamedConfigurationOccurrences += len(d.UnnamedConfigurationEntries)
	}
	for id, source := range sources {
		if source.Kind == "provided_export_schema" && !exportSources[id] {
			return invalid
		}
	}
	conventions := map[string]bool{}
	for _, notice := range c.Conventions {
		if !platformDictionaryID.MatchString(notice.ID) || conventions[notice.ID] || !ids[notice.ObservedAtCandidateID] || !dictionaryText(notice.Name) || !dictionaryText(notice.AnnouncementTitle) || !dictionaryText(notice.EntryLabel) || sources[notice.SourceID].Kind != "platform_notice" || !strings.HasPrefix(notice.SourcePointer, "/verified_definition_rows/") || !platformDictionaryDigits.MatchString(strings.TrimPrefix(notice.SourcePointer, "/verified_definition_rows/")) || notice.Status != "source_text_observed" || notice.Scope != "transaction_concepts_only_no_automatic_field_mapping" || !dictionaryText(notice.OrderBasis) || !dictionaryText(notice.AmountBasis) || !dictionaryText(notice.Applicability) || notice.Unit != nil || notice.Grain != nil || notice.RefreshFrequency != nil {
			return invalid
		}
		conventions[notice.ID] = true
	}
	if counts != c.Coverage {
		return invalid
	}
	return nil
}
