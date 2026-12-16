package core

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"strings"
	"unicode/utf8"

	"gorm.io/gorm"
)

// Brands binds immutable Core brand IDs to catalog keys. Keys are never
// inferred from editable display names or aliases.
type FieldDictionaryConfig struct {
	Storage       string            `json:"storage,omitempty"`
	CatalogFile   string            `json:"catalog_file"`
	CatalogSHA256 string            `json:"catalog_sha256"`
	Brands        map[string]string `json:"brands"`
}

type fieldMapping struct {
	MappingID       string `json:"mapping_id"`
	FieldID         string `json:"field_id"`
	Scope           string `json:"scope"`
	FieldName       string `json:"field_name"`
	Report          string `json:"report"`
	Category        string `json:"category"`
	SourceField     string `json:"source_field"`
	Definition      string `json:"definition"`
	TypeUnit        string `json:"type_unit"`
	Rule            string `json:"rule"`
	SourceLocation  string `json:"source_location"`
	Status          string `json:"status"`
	PhysicalTable   string `json:"physical_table,omitempty"`
	PhysicalColumn  string `json:"physical_column,omitempty"`
	NullMeaning     string `json:"null_meaning,omitempty"`
	BrandDifference string `json:"brand_difference,omitempty"`
}

// Require every original v1 key. Published catalogs may additionally document warehouse lineage. An explicitly empty source
// rule is meaningful and must survive a round trip without being synthesized.
func (m *fieldMapping) UnmarshalJSON(raw []byte) error {
	var values map[string]*string
	if err := json.Unmarshal(raw, &values); err != nil {
		return err
	}
	dest := map[string]*string{
		"mapping_id": &m.MappingID, "field_id": &m.FieldID, "scope": &m.Scope,
		"field_name": &m.FieldName, "report": &m.Report, "category": &m.Category,
		"source_field": &m.SourceField, "definition": &m.Definition, "type_unit": &m.TypeUnit,
		"rule": &m.Rule, "source_location": &m.SourceLocation, "status": &m.Status,
	}
	for key, output := range map[string]*string{
		"physical_table": &m.PhysicalTable, "physical_column": &m.PhysicalColumn,
		"null_meaning": &m.NullMeaning, "brand_difference": &m.BrandDifference,
	} {
		if value, present := values[key]; present {
			if value == nil || strings.TrimSpace(*value) == "" {
				return errDictionaryFile
			}
			*output = *value
			delete(values, key)
		} else {
			*output = ""
		}
	}
	if len(values) != len(dest) {
		return errDictionaryFile
	}
	for key, output := range dest {
		value := values[key]
		if value == nil {
			return errDictionaryFile
		}
		*output = *value
	}
	return nil
}

const maxCatalogBytes = 32 << 20

var errDictionaryFile = errors.New("FIELD_DICTIONARY_FILE_INVALID")
var errDictionaryConfig = errors.New("FIELD_DICTIONARY_CONFIG_INVALID")

func (c *FieldDictionaryConfig) postgresStore() bool {
	return c != nil && c.Storage == "postgresql"
}

func (c Config) validateFieldDictionary() error {
	if c.FieldDictionary.postgresStore() && c.DatabaseDriver != "postgres" && !(c.Mode == "test" && c.DatabaseDriver == "sqlite") {
		return errDictionaryConfig
	}
	return c.FieldDictionary.validate()
}

type fieldDictionary struct {
	sha256  string
	byBrand map[string][]fieldMapping
}

func (c *FieldDictionaryConfig) validate() error {
	if c == nil {
		return nil
	}
	if c.postgresStore() {
		if c.CatalogFile != "" || c.CatalogSHA256 != "" || len(c.Brands) != 0 {
			return errDictionaryConfig
		}
		return nil
	}
	if c.Storage != "" {
		return errDictionaryConfig
	}
	hash, err := hex.DecodeString(c.CatalogSHA256)
	if err != nil || len(hash) != sha256.Size || strings.ToLower(c.CatalogSHA256) != c.CatalogSHA256 || strings.TrimSpace(c.CatalogFile) == "" || len(c.Brands) == 0 {
		return errDictionaryConfig
	}
	if !validDictionaryBindings(c.Brands) {
		return errDictionaryConfig
	}
	return nil
}

func validDictionaryBindings(bindings map[string]string) bool {
	if len(bindings) == 0 {
		return false
	}
	bound := make(map[string]bool, len(bindings))
	for id, key := range bindings {
		if !validID(id) || !utf8.ValidString(key) || strings.TrimSpace(key) == "" || bound[key] {
			return false
		}
		bound[key] = true
	}
	return true
}

func loadFieldDictionary(c *FieldDictionaryConfig) (*fieldDictionary, error) {
	if c == nil || c.postgresStore() {
		return nil, nil
	}
	raw, err := readFieldDictionarySource(c.CatalogFile)
	if err != nil {
		return nil, err
	}
	return decodeFieldDictionary(raw, c.CatalogSHA256, c.Brands)
}

func readFieldDictionarySource(path string) ([]byte, error) {
	file, err := os.Open(path)
	if err != nil {
		return nil, errors.New("FIELD_DICTIONARY_FILE_UNAVAILABLE")
	}
	defer file.Close()
	raw, err := io.ReadAll(io.LimitReader(file, maxCatalogBytes+1))
	if err != nil || len(raw) > maxCatalogBytes {
		return nil, errDictionaryFile
	}
	return raw, nil
}

func decodeFieldDictionary(raw []byte, checksum string, bindings map[string]string) (*fieldDictionary, error) {
	if len(raw) > maxCatalogBytes || !utf8.Valid(raw) || len(bindings) == 0 {
		return nil, errDictionaryFile
	}
	hash := sha256.Sum256(raw)
	if hex.EncodeToString(hash[:]) != checksum {
		return nil, errors.New("FIELD_DICTIONARY_HASH_MISMATCH")
	}
	var catalog map[string][]fieldMapping
	if !strictReceiptJSON(raw) || json.Unmarshal(raw, &catalog) != nil || len(catalog) == 0 {
		return nil, errDictionaryFile
	}
	mappingIDs := make(map[string]bool)
	type fieldIdentity struct{ name, scope, owner, report string }
	fields := make(map[string]fieldIdentity)
	confirmedUnits := make(map[string]string)
	for key, rows := range catalog {
		if strings.TrimSpace(key) == "" || len(rows) == 0 {
			return nil, errDictionaryFile
		}
		for _, row := range rows {
			if !validID(row.MappingID) || mappingIDs[row.MappingID] || !validID(row.FieldID) ||
				strings.TrimSpace(row.FieldName) == "" || strings.TrimSpace(row.Report) == "" ||
				strings.TrimSpace(row.Category) == "" || strings.TrimSpace(row.SourceField) == "" ||
				strings.TrimSpace(row.Definition) == "" || strings.TrimSpace(row.SourceLocation) == "" ||
				(row.Scope != "scoped" && row.Scope != "shared_candidate") ||
				(row.Status != "draft" && row.Status != "confirmed") ||
				(row.Status == "confirmed" && (strings.TrimSpace(row.TypeUnit) == "" || strings.Contains(row.TypeUnit, "待确认"))) {
				return nil, errDictionaryFile
			}
			mappingIDs[row.MappingID] = true
			identity := fieldIdentity{name: row.FieldName, scope: row.Scope}
			if row.Scope == "scoped" {
				identity.owner = key
				identity.report = row.Report
			}
			if previous, ok := fields[row.FieldID]; ok && previous != identity {
				return nil, errors.New("FIELD_DICTIONARY_FIELD_CONFLICT")
			}
			fields[row.FieldID] = identity
			if row.Status == "confirmed" {
				if unit, ok := confirmedUnits[row.FieldID]; ok && unit != row.TypeUnit {
					return nil, errors.New("FIELD_DICTIONARY_FIELD_CONFLICT")
				}
				confirmedUnits[row.FieldID] = row.TypeUnit
			}
		}
	}
	d := &fieldDictionary{sha256: checksum, byBrand: make(map[string][]fieldMapping)}
	for id, key := range bindings {
		rows, ok := catalog[key]
		if !ok {
			return nil, errors.New("FIELD_DICTIONARY_BINDING_INVALID")
		}
		d.byBrand[id] = rows
	}
	return d, nil
}

func (a *App) readFieldDictionary(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	if p.Kind != "employee" {
		return nil, fail("PERMISSION_DENIED", 403)
	}
	query, err := managementQuery(r, "application_id", "report", "catalog_version")
	brandID := r.PathValue("brand_id")
	if err != nil || !validID(brandID) || query.Application == "" {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	if err := authorize(tx, p, brandID, "P1", query.Application, "dictionary.read"); err != nil {
		return nil, err
	}
	params := r.URL.Query()
	result, err := a.fieldDictionaryResult(tx, brandID, params.Get("report"), params.Get("catalog_version"), false)
	if err != nil {
		return nil, err
	}
	details := map[string]any{"catalog_sha256": result["catalog_sha256"]}
	if version, ok := result["catalog_version"]; ok {
		details["catalog_version"] = version
	}
	if err := audit(tx, p, "field_dictionary.read", brandID, query.Application, "success", details); err != nil {
		return nil, err
	}
	return result, nil
}

func (a *App) fieldDictionaryResult(tx *gorm.DB, brandID, report, version string, confirmedOnly bool) (map[string]any, error) {
	if version != "" && !validID(version) {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	d := a.fieldDictionary
	if a.Config.FieldDictionary.postgresStore() {
		var stored fieldDictionaryVersion
		q := tx.Where("published_at IS NOT NULL")
		if version == "" {
			q = q.Where("version = (?)", tx.Model(&fieldDictionaryHead{}).Select("active_version").Where("id = ?", fieldDictionaryHeadID))
		} else {
			q = q.Where("version = ?", version)
		}
		if err := q.Take(&stored).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return nil, fail("FIELD_DICTIONARY_NOT_CONFIGURED", 404)
			}
			return nil, fail("DEPENDENCY_UNAVAILABLE", 503)
		}
		var err error
		d, err = stored.dictionary()
		if err != nil {
			return nil, fail("FIELD_DICTIONARY_CATALOG_INVALID", 503)
		}
		version = stored.Version
	} else if version != "" || confirmedOnly {
		return nil, fail("FIELD_DICTIONARY_NOT_CONFIGURED", 404)
	}
	if d == nil {
		return nil, fail("FIELD_DICTIONARY_NOT_CONFIGURED", 404)
	}
	rows, ok := d.byBrand[brandID]
	if !ok {
		return nil, fail("FIELD_DICTIONARY_NOT_CONFIGURED", 404)
	}
	mappings := make([]fieldMapping, 0, len(rows))
	for _, row := range rows {
		if (report == "" || row.Report == report) && (!confirmedOnly || row.Status == "confirmed") {
			mappings = append(mappings, row)
		}
	}
	result := map[string]any{"schema_version": "1", "catalog_sha256": d.sha256, "brand_id": brandID, "mappings": mappings}
	if version != "" {
		result["catalog_version"] = version
	}
	return result, nil
}
