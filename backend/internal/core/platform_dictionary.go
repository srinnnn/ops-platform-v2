package core

import (
	"bytes"
	"crypto/sha256"
	"embed"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"net/url"
	"regexp"
	"sort"
	"strings"
	"time"

	"gorm.io/gorm"
)

//go:embed platform_dictionary_catalogs/*.json
var platformDictionaryFiles embed.FS

// Catalog records preserve observations and configuration identities separately.
// A model ID or raw type code never represents a physical column or API key.
type platformDictionarySource struct {
	ID             string  `json:"id"`
	Kind           string  `json:"kind"`
	EvidenceFile   string  `json:"evidence_file"`
	EvidenceSHA256 string  `json:"evidence_sha256"`
	Origin         *string `json:"origin"`
	Path           *string `json:"path"`
	ArticleID      *int    `json:"article_id"`
	CheckedAt      string  `json:"checked_at"`
}
type platformDictionaryAttributes struct {
	Definition       *string `json:"definition"`
	Unit             *string `json:"unit"`
	Grain            *string `json:"grain"`
	RefreshFrequency *string `json:"refresh_frequency"`
	Formula          *string `json:"formula"`
}
type platformDictionaryLocation struct {
	HTMLTag                 string `json:"html_tag"`
	HTMLLine                int    `json:"html_line"`
	HTMLColumn              int    `json:"html_column"`
	GlobalParagraphOrdinal  int    `json:"global_paragraph_ordinal"`
	SectionParagraphOrdinal int    `json:"section_paragraph_ordinal"`
}
type platformDictionaryDefinition struct {
	ID            string                       `json:"id"`
	SourceID      string                       `json:"source_id"`
	Label         string                       `json:"label"`
	DocumentPath  []string                     `json:"document_path"`
	Location      platformDictionaryLocation   `json:"location"`
	Attributes    platformDictionaryAttributes `json:"attributes"`
	ConflictGroup *string                      `json:"conflict_group"`
	Warnings      []string                     `json:"warnings"`
}
type platformDictionaryReference struct {
	ReferenceID string `json:"reference_id"`
	Relation    string `json:"relation"`
}
type platformDictionaryRawPosition struct {
	Array string `json:"array"`
	Index int    `json:"zero_based_index"`
}
type platformDictionaryParent struct {
	WidgetID int64  `json:"widget_id"`
	Title    string `json:"title"`
}
type platformDictionaryField struct {
	ID                 string                         `json:"id"`
	Name               string                         `json:"name"`
	RawLabel           string                         `json:"raw_label"`
	Role               string                         `json:"role"`
	GroupLabel         *string                        `json:"group_label"`
	GroupOrder         int                            `json:"group_order"`
	Position           int                            `json:"position"`
	RawPosition        *platformDictionaryRawPosition `json:"raw_position"`
	SourceID           string                         `json:"source_id"`
	SourcePointer      string                         `json:"source_pointer"`
	SemanticStatus     string                         `json:"semantic_status"`
	Attributes         platformDictionaryAttributes   `json:"attributes"`
	VerifiedAttributes []string                       `json:"verified_attributes"`
	References         []platformDictionaryReference  `json:"references"`
	ParentCandidates   []platformDictionaryParent     `json:"parent_candidates"`
}
type platformDictionaryModelField struct {
	ID                    string                        `json:"id"`
	Name                  string                        `json:"name"`
	WidgetID              int64                         `json:"widget_id"`
	Position              int                           `json:"position"`
	ModelFieldID          *int64                        `json:"model_field_id"`
	WidgetFieldID         *int64                        `json:"widget_field_id"`
	RawFieldTypeCode      *int64                        `json:"raw_field_type_code"`
	RawTableFieldTypeCode *int64                        `json:"raw_table_field_type_code"`
	PhysicalColumnName    *string                       `json:"physical_column_name"`
	PhysicalType          *string                       `json:"physical_type"`
	APIKey                *string                       `json:"api_key"`
	SourceID              string                        `json:"source_id"`
	SourcePointer         string                        `json:"source_pointer"`
	SemanticStatus        string                        `json:"semantic_status"`
	Attributes            platformDictionaryAttributes  `json:"attributes"`
	VerifiedAttributes    []string                      `json:"verified_attributes"`
	References            []platformDictionaryReference `json:"references"`
}
type platformDictionaryWidget struct {
	ID          int64   `json:"id"`
	Title       string  `json:"title"`
	RawTypeCode *int64  `json:"raw_type_code"`
	ParentID    *int64  `json:"parent_id"`
	Children    []int64 `json:"children"`
}
type platformDictionaryReportNote struct {
	ID            string   `json:"id"`
	WidgetID      int64    `json:"widget_id"`
	Content       string   `json:"content"`
	SourceID      string   `json:"source_id"`
	SourcePointer string   `json:"source_pointer"`
	Warnings      []string `json:"warnings"`
}
type platformDictionaryLocator struct {
	Origin        string  `json:"origin"`
	Path          string  `json:"path"`
	ReportID      *string `json:"report_id"`
	ApplicationID *string `json:"application_id"`
}
type platformDictionaryDataset struct {
	ID                            string                         `json:"id"`
	Name                          string                         `json:"name"`
	Section                       string                         `json:"section"`
	NavigationGroup               string                         `json:"navigation_group"`
	Locator                       platformDictionaryLocator      `json:"locator"`
	SourceStandardness            string                         `json:"source_standardness"`
	EvidenceStatus                string                         `json:"evidence_status"`
	ConfigurationStatus           string                         `json:"configuration_status"`
	CoverageStatus                string                         `json:"coverage_status"`
	Gaps                          []string                       `json:"gaps"`
	UIFields                      []platformDictionaryField      `json:"ui_fields"`
	ExportFields                  []platformDictionaryField      `json:"export_fields,omitempty"`
	ModelFields                   []platformDictionaryModelField `json:"model_fields"`
	UnnamedConfigurationEntries   []platformDictionaryModelField `json:"unnamed_configuration_entries"`
	Widgets                       []platformDictionaryWidget     `json:"widgets"`
	ReportNotes                   []platformDictionaryReportNote `json:"report_notes,omitempty"`
	ReferenceSourceIDs            []string                       `json:"reference_source_ids"`
	CompleteConfigurationSourceID *string                        `json:"complete_configuration_source_id"`
}
type platformDictionaryCoverage struct {
	Candidates                      int  `json:"candidates"`
	UIOccurrences                   int  `json:"ui_occurrences"`
	ExportColumnOccurrences         int  `json:"export_column_occurrences,omitempty"`
	CompleteConfigurationReports    int  `json:"complete_configuration_reports"`
	NamedConfigurationOccurrences   int  `json:"named_configuration_occurrences"`
	UnnamedConfigurationOccurrences int  `json:"unnamed_configuration_occurrences"`
	DatasourceUnconfiguredReports   int  `json:"datasource_unconfigured_reports"`
	UniqueFieldCount                *int `json:"unique_field_count"`
	PlatformComplete                bool `json:"platform_complete"`
}

// Conventions are observed source text, never executable formulas or automatic
// mappings to same-named UI/configuration occurrences.
type platformDictionaryConvention struct {
	AnnouncementTitle     string  `json:"announcement_title"`
	EntryLabel            string  `json:"entry_label"`
	ID                    string  `json:"id"`
	Name                  string  `json:"name"`
	SourceID              string  `json:"source_id"`
	SourcePointer         string  `json:"source_pointer"`
	ObservedAtCandidateID string  `json:"observed_at_candidate_id"`
	Status                string  `json:"status"`
	Scope                 string  `json:"scope"`
	OrderBasis            string  `json:"order_basis"`
	AmountBasis           string  `json:"amount_basis"`
	Unit                  *string `json:"unit"`
	Grain                 *string `json:"grain"`
	RefreshFrequency      *string `json:"refresh_frequency"`
	Applicability         string  `json:"applicability"`
}

type platformDictionaryCatalog struct {
	Conventions        []platformDictionaryConvention `json:"conventions"`
	SchemaVersion      int                            `json:"schema_version"`
	PlatformID         string                         `json:"platform_id"`
	PlatformName       string                         `json:"platform_name"`
	CatalogVersion     string                         `json:"catalog_version"`
	Status             string                         `json:"status"`
	Scope              string                         `json:"scope"`
	BaselineSourceID   string                         `json:"baseline_source_id"`
	AssessmentSourceID string                         `json:"assessment_source_id"`
	Coverage           platformDictionaryCoverage     `json:"coverage"`
	Sources            []platformDictionarySource     `json:"sources"`
	Definitions        []platformDictionaryDefinition `json:"definitions"`
	Datasets           []platformDictionaryDataset    `json:"datasets"`
}
type platformDictionaryResponse struct {
	platformDictionaryCatalog
	CatalogSHA256 string   `json:"catalog_sha256"`
	Versions      []string `json:"versions"`
}

var platformDictionaryID = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$`)
var platformDictionarySHA = regexp.MustCompile(`^[a-f0-9]{64}$`)
var platformDictionaryUIPointer = regexp.MustCompile(`^/records/[0-9]+/fields/[0-9]+$`)
var platformDictionaryModelPointer = regexp.MustCompile(`^/widgets/[0-9]+(/children/[0-9]+)*/fields/[0-9]+$`)
var platformDictionaryDigits = regexp.MustCompile(`^[0-9]+$`)

func platformDictionaryVersion(version string) bool {
	if !platformDictionaryID.MatchString(version) || len(version) < 10 || len(version) > 10 && version[10] != '-' {
		return false
	}
	_, err := time.Parse(time.DateOnly, version[:10])
	return err == nil
}

func decodePlatformDictionary(raw []byte) (platformDictionaryResponse, error) {
	var result platformDictionaryResponse
	invalid := fmt.Errorf("invalid platform dictionary catalog")
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&result.platformDictionaryCatalog); err != nil {
		return result, invalid
	}
	if decoder.Decode(new(any)) != io.EOF {
		return result, invalid
	}
	if err := validatePlatformDictionary(result.platformDictionaryCatalog); err != nil {
		return result, err
	}
	sha := sha256.Sum256(raw)
	result.CatalogSHA256 = hex.EncodeToString(sha[:])
	return result, nil
}

// Pins are append-only. Published version bytes must never be overwritten.
var platformDictionaryDigests = map[string]string{
	"2026-12-11-evidence-v1": "1ebdaa3fb499a49cfced4eea1b278e88a692290b15d704ef6a9e1a60a25ff61a",
	"2026-12-11-evidence-v2": "fd6ea165681dfd4c009c0870342684187852ed6f38b57697fc1cf32dd9e2059d",
	"2026-12-11-evidence-v3": "b212ba8a14aec861a6225216ae062d4396dc334cddeadc0fab760f3c1fa68bf8",
}

func loadPlatformDictionaries(files fs.FS) (map[string]platformDictionaryResponse, []string, error) {
	entries, err := fs.ReadDir(files, "platform_dictionary_catalogs")
	if err != nil {
		return nil, nil, err
	}
	catalogs := map[string]platformDictionaryResponse{}
	versions := []string{}
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			return nil, nil, fmt.Errorf("invalid catalog file")
		}
		raw, err := fs.ReadFile(files, "platform_dictionary_catalogs/"+entry.Name())
		if err != nil {
			return nil, nil, err
		}
		c, err := decodePlatformDictionary(raw)
		if err != nil {
			return nil, nil, err
		}
		if entry.Name() != c.PlatformID+"."+c.CatalogVersion+".json" || platformDictionaryDigests[c.CatalogVersion] != c.CatalogSHA256 {
			return nil, nil, fmt.Errorf("catalog version or digest mismatch")
		}
		if _, exists := catalogs[c.CatalogVersion]; exists {
			return nil, nil, fmt.Errorf("duplicate catalog version")
		}
		catalogs[c.CatalogVersion] = c
		versions = append(versions, c.CatalogVersion)
	}
	if len(versions) == 0 || len(catalogs) != len(platformDictionaryDigests) {
		return nil, nil, fmt.Errorf("missing catalogs")
	}
	sort.Sort(sort.Reverse(sort.StringSlice(versions)))
	return catalogs, versions, nil
}

func (a *App) registerPlatformDictionary() error {
	catalogs, versions, err := loadPlatformDictionaries(platformDictionaryFiles)
	if err != nil {
		return err
	}
	a.Auth("GET /api/core/v1/admin/platform-dictionary", func(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
		if err := requireAdmin(tx, p); err != nil {
			return nil, err
		}
		query, err := url.ParseQuery(r.URL.RawQuery)
		if err != nil {
			return nil, fail("VALIDATION_ERROR", 400)
		}
		for key, values := range query {
			if key != "platform" && key != "dataset" && key != "version" || len(values) != 1 {
				return nil, fail("VALIDATION_ERROR", 400)
			}
		}
		if query.Get("platform") != "tencent-youshu" {
			return nil, fail("VALIDATION_ERROR", 400)
		}
		dataset, version := query.Get("dataset"), query.Get("version")
		if dataset != "" && !platformDictionaryID.MatchString(dataset) || version != "" && !platformDictionaryID.MatchString(version) {
			return nil, fail("VALIDATION_ERROR", 400)
		}
		if version == "" {
			version = versions[0]
		}
		result, ok := catalogs[version]
		if !ok {
			return nil, fail("PLATFORM_DICTIONARY_VERSION_NOT_FOUND", 404)
		}
		result.Versions = versions
		if dataset != "" {
			found := false
			for _, item := range result.Datasets {
				if item.ID == dataset {
					result.Datasets = []platformDictionaryDataset{item}
					found = true
					break
				}
			}
			if !found {
				return nil, fail("PLATFORM_DICTIONARY_DATASET_NOT_FOUND", 404)
			}
		}
		details := map[string]any{"platform_id": result.PlatformID, "catalog_version": result.CatalogVersion}
		if dataset != "" {
			details["dataset_id"] = dataset
		}
		if err := audit(tx, p, "platform_dictionary.read", "", "", "success", details); err != nil {
			return nil, err
		}
		return result, nil
	})
	return nil
}
