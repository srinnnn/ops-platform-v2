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

// These catalogs describe a platform, never a tenant, brand, shop or application binding.
type platformDictionarySource struct {
	Title     string `json:"title"`
	URL       string `json:"url"`
	CheckedAt string `json:"checked_at"`
}
type platformDictionaryField struct {
	Key                  string   `json:"key"`
	Name                 string   `json:"name"`
	Definition           string   `json:"definition"`
	DataType             *string  `json:"data_type"`
	Unit                 *string  `json:"unit"`
	SourceURL            string   `json:"source_url"`
	UnverifiedAttributes []string `json:"unverified_attributes"`
}
type platformDictionaryDataset struct {
	ID                   string                    `json:"id"`
	Name                 string                    `json:"name"`
	Description          *string                   `json:"description"`
	Grain                *string                   `json:"grain"`
	SourceURL            string                    `json:"source_url"`
	Fields               []platformDictionaryField `json:"fields"`
	UnverifiedAttributes []string                  `json:"unverified_attributes"`
}
type platformDictionaryCatalog struct {
	PlatformID     string                      `json:"platform_id"`
	PlatformName   string                      `json:"platform_name"`
	CatalogVersion string                      `json:"catalog_version"`
	Status         string                      `json:"status"`
	Sources        []platformDictionarySource  `json:"sources"`
	Datasets       []platformDictionaryDataset `json:"datasets"`
}
type platformDictionaryResponse struct {
	platformDictionaryCatalog
	CatalogSHA256 string   `json:"catalog_sha256"`
	Versions      []string `json:"versions"`
}

var platformDictionaryID = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$`)

func platformDictionaryVersion(version string) bool {
	if !platformDictionaryID.MatchString(version) || len(version) < 10 {
		return false
	}
	if len(version) > 10 && version[10] != '-' {
		return false
	}
	_, err := time.Parse(time.DateOnly, version[:10])
	return err == nil
}

func platformDictionaryOfficialURL(raw string) bool {
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "https" || u.User != nil || u.Port() != "" || u.Fragment != "" || u.Path == "" {
		return false
	}
	switch u.Host {
	case "mp.zhls.qq.com":
		return strings.HasPrefix(u.Path, "/youshu-docs/")
	}
	return false
}

// Null is the only representation of an unverified optional attribute; the list
// makes that uncertainty explicit to consumers and reviewers.
func platformDictionaryUnknown(values map[string]*string, unknown []string) bool {
	if unknown == nil {
		return false
	}
	marked := map[string]bool{}
	for _, key := range unknown {
		value, exists := values[key]
		if !exists || value != nil || marked[key] {
			return false
		}
		marked[key] = true
	}
	for key, value := range values {
		if value == nil && !marked[key] || value != nil && strings.TrimSpace(*value) == "" {
			return false
		}
	}
	return true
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
	c := result.platformDictionaryCatalog
	if c.PlatformID != "tencent-youshu" || c.PlatformName != "腾讯有数" || !platformDictionaryVersion(c.CatalogVersion) || c.Sources == nil || c.Datasets == nil {
		return result, invalid
	}
	sources := map[string]bool{}
	for _, source := range c.Sources {
		if strings.TrimSpace(source.Title) == "" || !platformDictionaryOfficialURL(source.URL) || sources[source.URL] {
			return result, invalid
		}
		if _, err := time.Parse(time.DateOnly, source.CheckedAt); err != nil {
			return result, invalid
		}
		sources[source.URL] = true
	}
	switch c.Status {
	case "awaiting_source":
		if len(c.Datasets) != 0 {
			return result, invalid
		}
	case "verified":
		if len(c.Datasets) == 0 || len(c.Sources) == 0 {
			return result, invalid
		}
	default:
		return result, invalid
	}
	datasets := map[string]bool{}
	for _, dataset := range c.Datasets {
		if !platformDictionaryID.MatchString(dataset.ID) || datasets[dataset.ID] || strings.TrimSpace(dataset.Name) == "" || !sources[dataset.SourceURL] || len(dataset.Fields) == 0 || !platformDictionaryUnknown(map[string]*string{"description": dataset.Description, "grain": dataset.Grain}, dataset.UnverifiedAttributes) {
			return result, invalid
		}
		datasets[dataset.ID] = true
		fields := map[string]bool{}
		for _, field := range dataset.Fields {
			if strings.TrimSpace(field.Key) == "" || len(field.Key) > 256 || strings.ContainsAny(field.Key, "\r\n\t") || fields[field.Key] || strings.TrimSpace(field.Name) == "" || strings.TrimSpace(field.Definition) == "" || !sources[field.SourceURL] || !platformDictionaryUnknown(map[string]*string{"data_type": field.DataType, "unit": field.Unit}, field.UnverifiedAttributes) {
				return result, invalid
			}
			fields[field.Key] = true
		}
	}
	digest := sha256.Sum256(raw)
	result.CatalogSHA256 = hex.EncodeToString(digest[:])
	return result, nil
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
			return nil, nil, fmt.Errorf("invalid platform dictionary file")
		}
		raw, err := fs.ReadFile(files, "platform_dictionary_catalogs/"+entry.Name())
		if err != nil {
			return nil, nil, err
		}
		catalog, err := decodePlatformDictionary(raw)
		if err != nil {
			return nil, nil, err
		}
		if entry.Name() != catalog.PlatformID+"."+catalog.CatalogVersion+".json" {
			return nil, nil, fmt.Errorf("platform dictionary filename mismatch")
		}
		if _, exists := catalogs[catalog.CatalogVersion]; exists {
			return nil, nil, fmt.Errorf("duplicate platform dictionary version")
		}
		catalogs[catalog.CatalogVersion] = catalog
		versions = append(versions, catalog.CatalogVersion)
	}
	if len(versions) == 0 {
		return nil, nil, fmt.Errorf("missing platform dictionary catalogs")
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
		return result, nil
	})
	return nil
}
