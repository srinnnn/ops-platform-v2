package core

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func dictionaryTestCatalog() map[string][]fieldMapping {
	one := fieldMapping{MappingID: "a", FieldID: "product.name", Scope: "shared_candidate", FieldName: "Product name", Report: "Daily",
		Category: "input", SourceField: "Name", Definition: "Product name", TypeUnit: "待确认", SourceLocation: "A1", Status: "draft"}
	two := one
	two.MappingID, two.Report, two.Status, two.TypeUnit = "b", "Weekly", "confirmed", "text"
	other := one
	other.MappingID, other.SourceField = "c", "Title"
	return map[string][]fieldMapping{"Catalog A": {one, two}, "Catalog B": {other}}
}

func dictionaryTestConfig(t *testing.T, raw []byte, brands map[string]string) *FieldDictionaryConfig {
	t.Helper()
	path := filepath.Join(t.TempDir(), "catalog.json")
	if err := os.WriteFile(path, raw, 0600); err != nil {
		t.Fatal(err)
	}
	return &FieldDictionaryConfig{CatalogFile: path, CatalogSHA256: textHash(string(raw)), Brands: brands}
}

func TestFieldDictionaryHTTP(t *testing.T) {
	base := testApp(t)
	id := mgSeed(t, base)
	mgWrite(t, base, "PATCH", "/applications/daily", map[string]any{"expected_revision": 1, "actions": []string{"view", "execute", "dictionary.read"}, "reason": "allow reading"}, 200)
	second := mgWrite(t, base, "POST", "/brands", map[string]any{"name": "Other brand"}, 201)["brand_id"].(string)
	mgWrite(t, base, "PATCH", "/brands/"+second, map[string]any{"status": "ACTIVE", "expected_revision": 1, "reason": "start"}, 200)
	mgWrite(t, base, "PUT", "/brands/"+second+"/applications/daily", map[string]any{"module_id": "P1", "enabled": true, "expected_revision": 0, "reason": "open"}, 200)
	path := func(b string) string { return "/brands/" + b + "/field-dictionary?application_id=daily" }
	mgRequest(t, base, "GET", path(id), "user", "", nil, 403)
	mgAllow(t, base, id, 1, nil, []string{"dictionary.read"})
	missing := mgRequest(t, base, "GET", path(id), "user", "", nil, 404)
	if missing["error"].(map[string]any)["code"] != "FIELD_DICTIONARY_NOT_CONFIGURED" {
		t.Fatal(missing)
	}
	c := base.Config
	raw, err := json.Marshal(dictionaryTestCatalog())
	if err != nil {
		t.Fatal(err)
	}
	c.FieldDictionary = dictionaryTestConfig(t, raw, map[string]string{id: "Catalog A", second: "Catalog B"})
	app, err := NewApp(c, base.DB, base.Vault, base.Identity)
	if err != nil {
		t.Fatal(err)
	}
	// A changed file is consumed only by a new, hash-verified startup.
	if err := os.WriteFile(c.FieldDictionary.CatalogFile, []byte("{}"), 0600); err != nil {
		t.Fatal(err)
	}
	mgRequest(t, app, "GET", path(id), "", "", nil, 401)
	result := mgRequest(t, app, "GET", path(id), "user", "", nil, 200)
	if result["brand_id"] != id || result["catalog_sha256"] != c.FieldDictionary.CatalogSHA256 || result["schema_version"] != "1" || len(result["mappings"].([]any)) != 2 {
		t.Fatal(result)
	}
	result = mgRequest(t, app, "GET", path(id)+"&report=Daily", "user", "", nil, 200)
	rows := result["mappings"].([]any)
	if len(rows) != 1 || rows[0].(map[string]any)["status"] != "draft" || rows[0].(map[string]any)["type_unit"] != "待确认" {
		t.Fatal(rows)
	}
	result = mgRequest(t, app, "GET", path(id)+"&report=absent", "user", "", nil, 200)
	if len(result["mappings"].([]any)) != 0 {
		t.Fatal(result)
	}
	mgRequest(t, app, "GET", path(id)+"&application_id=other", "user", "", nil, 422)
	mgRequest(t, app, "GET", path(second), "user", "", nil, 404)
	result = mgRequest(t, app, "GET", path(second), "admin", "", nil, 200)
	rows = result["mappings"].([]any)
	if len(rows) != 1 || rows[0].(map[string]any)["mapping_id"] != "c" {
		t.Fatal(rows)
	}
	mgWrite(t, app, "PATCH", "/brands/"+id, map[string]any{"status": "INACTIVE", "expected_revision": 2, "reason": "close"}, 200)
	mgRequest(t, app, "GET", path(id), "admin", "", nil, 403)
	for brand, actor := range map[string]string{id: "user", second: "admin"} {
		events := mrItems(t, mgRequest(t, app, "GET", "/audit-events?brand_id="+brand+"&application_id=daily", "admin", "", nil, 200))
		count := 0
		for _, event := range events {
			if event["action"] != "field_dictionary.read" {
				continue
			}
			count++
			details := event["details"].(map[string]any)
			if event["actor_id"] != actor || event["category"] != "MANAGEMENT" || event["status"] != "success" ||
				len(details) != 1 || details["catalog_sha256"] != c.FieldDictionary.CatalogSHA256 {
				t.Fatal(event)
			}
		}
		if brand == id && count != 3 || brand == second && count != 1 {
			t.Fatal("unexpected employee dictionary reads", brand, count)
		}
	}
}

func TestFieldDictionaryRejectsInvalidStartup(t *testing.T) {
	base := testApp(t)
	for _, tc := range []struct {
		name, code string
		change     func(map[string][]fieldMapping)
	}{
		{"duplicate mapping", "FIELD_DICTIONARY_FILE_INVALID", func(rows map[string][]fieldMapping) { rows["Catalog B"][0].MappingID = "a" }},
		{"incompatible shared name", "FIELD_DICTIONARY_FIELD_CONFLICT", func(rows map[string][]fieldMapping) { rows["Catalog B"][0].FieldName = "Another meaning" }},
		{"scope collision", "FIELD_DICTIONARY_FIELD_CONFLICT", func(rows map[string][]fieldMapping) { rows["Catalog B"][0].Scope = "scoped" }},
		{"scoped report collision", "FIELD_DICTIONARY_FIELD_CONFLICT", func(rows map[string][]fieldMapping) {
			rows["Catalog A"][0].Scope = "scoped"
			rows["Catalog A"][1].Scope = "scoped"
			delete(rows, "Catalog B")
		}},
		{"confirmed unit collision", "FIELD_DICTIONARY_FIELD_CONFLICT", func(rows map[string][]fieldMapping) {
			rows["Catalog B"][0].Status = "confirmed"
			rows["Catalog B"][0].TypeUnit = "integer"
		}},
		{"confirmed unknown unit", "FIELD_DICTIONARY_FILE_INVALID", func(rows map[string][]fieldMapping) { rows["Catalog A"][0].Status = "confirmed" }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			rows := dictionaryTestCatalog()
			tc.change(rows)
			raw, err := json.Marshal(rows)
			if err != nil {
				t.Fatal(err)
			}
			c := base.Config
			c.FieldDictionary = dictionaryTestConfig(t, raw, map[string]string{"a": "Catalog A"})
			if _, err = NewApp(c, base.DB, base.Vault, base.Identity); err == nil || err.Error() != tc.code {
				t.Fatalf("got %v", err)
			}
		})
	}
	for _, raw := range []string{`{"Catalog A":[{}]}`, `{"Catalog A":[{"rule":null}]}`, `{"Catalog A":[],"Catalog A":[]}`} {
		c := dictionaryTestConfig(t, []byte(raw), map[string]string{"a": "Catalog A"})
		if _, err := loadFieldDictionary(c); err != errDictionaryFile {
			t.Fatalf("invalid catalog accepted: %v", err)
		}
	}
	raw, _ := json.Marshal(dictionaryTestCatalog())
	d := dictionaryTestConfig(t, raw, map[string]string{"a": "Catalog A", "b": "Catalog A"})
	if d.validate() == nil {
		t.Fatal("ambiguous brand binding accepted")
	}
	d.Brands = map[string]string{"a": "missing"}
	if _, err := loadFieldDictionary(d); err == nil || err.Error() != "FIELD_DICTIONARY_BINDING_INVALID" {
		t.Fatal(err)
	}
	d.CatalogSHA256 = textHash("other")
	if _, err := loadFieldDictionary(d); err == nil || err.Error() != "FIELD_DICTIONARY_HASH_MISMATCH" {
		t.Fatal(err)
	}
}
