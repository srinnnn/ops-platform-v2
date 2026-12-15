package core

import (
	"encoding/json"
	"errors"
	"testing"

	"gorm.io/gorm"
)

func assertDictionaryError(t *testing.T, err error, code string) {
	t.Helper()
	var apiErr *APIError
	if !errors.As(err, &apiErr) || apiErr.Code != code {
		t.Fatalf("expected %s, got %v", code, err)
	}
}

func TestFieldDictionaryVersionLifecycle(t *testing.T) {
	base := testApp(t)
	verifyDictionaryVersionLifecycle(t, base, base.DB)
}

func verifyDictionaryVersionLifecycle(t *testing.T, base *App, replicaDB *gorm.DB) {
	t.Helper()
	if err := MigrateFieldDictionary(base.DB); err != nil {
		t.Fatal(err)
	}
	if err := MigrateFieldDictionary(base.DB); err != nil {
		t.Fatalf("migration replay: %v", err)
	}
	id := mgSeed(t, base)
	mgWrite(t, base, "PATCH", "/applications/daily", map[string]any{"expected_revision": 1, "actions": []string{"view", "execute", "dictionary.read"}, "reason": "allow reading"}, 200)
	mgAllow(t, base, id, 1, nil, []string{"dictionary.read"})

	c := base.Config
	c.FieldDictionary = &FieldDictionaryConfig{Storage: "postgresql"}
	firstReplica, err := NewApp(c, base.DB, base.Vault, base.Identity)
	if err != nil {
		t.Fatal(err)
	}
	secondReplica, err := NewApp(c, replicaDB, base.Vault, base.Identity)
	if err != nil {
		t.Fatal(err)
	}

	rows := dictionaryTestCatalog()
	raw, err := json.Marshal(rows)
	if err != nil {
		t.Fatal(err)
	}
	source := dictionaryTestConfig(t, raw, map[string]string{id: "Catalog A"})
	path := "/brands/" + id + "/field-dictionary?application_id=daily"
	mgRequest(t, firstReplica, "GET", path, "user", "", nil, 404)
	_, err = ImportFieldDictionary(base.DB, "user", "one", *source)
	assertDictionaryError(t, err, "PERMISSION_DENIED")
	missing := *source
	missing.Brands = map[string]string{"missing": "Catalog A"}
	_, err = ImportFieldDictionary(base.DB, "admin", "one", missing)
	assertDictionaryError(t, err, "FIELD_DICTIONARY_BINDING_INVALID")

	one, err := ImportFieldDictionary(base.DB, "admin", "one", *source)
	if err != nil || one.PublishedAt != nil || one.CatalogSHA256 != source.CatalogSHA256 {
		t.Fatalf("unexpected import result: %+v %v", one, err)
	}
	again, err := ImportFieldDictionary(base.DB, "admin", "one", *source)
	if err != nil || !again.ImportedAt.Equal(one.ImportedAt) {
		t.Fatalf("unexpected duplicate import result: %+v %v", again, err)
	}
	mgRequest(t, firstReplica, "GET", path+"&catalog_version=one", "user", "", nil, 404)
	_, err = PublishFieldDictionary(base.DB, "user", "one", "", "publish")
	assertDictionaryError(t, err, "PERMISSION_DENIED")
	one, err = PublishFieldDictionary(base.DB, "admin", "one", "", "first publication")
	if err != nil || one.PublishedAt == nil {
		t.Fatalf("unexpected publication result: %+v %v", one, err)
	}
	again, err = PublishFieldDictionary(base.DB, "admin", "one", "", "retry first publication")
	if err != nil || again.PublishedAt == nil || !again.PublishedAt.Equal(*one.PublishedAt) {
		t.Fatalf("unexpected duplicate publication result: %+v %v", again, err)
	}
	result := mgRequest(t, secondReplica, "GET", path, "user", "", nil, 200)
	if result["catalog_version"] != "one" || result["catalog_sha256"] != source.CatalogSHA256 || len(result["mappings"].([]any)) != 2 {
		t.Fatal(result)
	}
	auto, err := secondReplica.fieldDictionaryResult(replicaDB, id, "Daily", "one", true)
	if err != nil || len(auto["mappings"].([]fieldMapping)) != 0 {
		t.Fatalf("draft field was exposed to automatic consumption: %v %v", auto, err)
	}
	auto, err = secondReplica.fieldDictionaryResult(replicaDB, id, "Weekly", "", true)
	if err != nil {
		t.Fatal(err)
	}
	mappings := auto["mappings"].([]fieldMapping)
	var reads []AuditEvent
	if err := replicaDB.Where("action = ?", "field_dictionary.read").Find(&reads).Error; err != nil {
		t.Fatal(err)
	}
	if len(reads) != 1 || reads[0].Details["catalog_version"] != "one" || reads[0].Details["catalog_sha256"] != source.CatalogSHA256 {
		t.Fatal("expected only the employee read of the published version", reads)
	}
	if len(mappings) != 1 || mappings[0].FieldID != "product.name" || mappings[0].MappingID != "b" {
		t.Fatal(mappings)
	}

	rows["Catalog A"][1].Rule = "new rule"
	raw, err = json.Marshal(rows)
	if err != nil {
		t.Fatal(err)
	}
	next := dictionaryTestConfig(t, raw, map[string]string{id: "Catalog A"})
	_, err = ImportFieldDictionary(base.DB, "admin", "one", *next)
	assertDictionaryError(t, err, "FIELD_DICTIONARY_VERSION_CONFLICT")
	if _, err := ImportFieldDictionary(base.DB, "admin", "two", *next); err != nil {
		t.Fatal(err)
	}
	_, err = PublishFieldDictionary(base.DB, "admin", "two", "stale", "expected conflicts")
	assertDictionaryError(t, err, "FIELD_DICTIONARY_VERSION_CONFLICT")
	if _, err := PublishFieldDictionary(base.DB, "admin", "two", "one", "second publication"); err != nil {
		t.Fatal(err)
	}
	result = mgRequest(t, firstReplica, "GET", path, "user", "", nil, 200)
	if result["catalog_version"] != "two" || result["catalog_sha256"] != next.CatalogSHA256 {
		t.Fatal(result)
	}
	result = mgRequest(t, firstReplica, "GET", path+"&catalog_version=one", "user", "", nil, 200)
	if result["catalog_version"] != "one" || result["catalog_sha256"] != source.CatalogSHA256 {
		t.Fatal(result)
	}
	if _, err := PublishFieldDictionary(base.DB, "admin", "one", "two", "rollback"); err != nil {
		t.Fatal(err)
	}
	result = mgRequest(t, secondReplica, "GET", path, "user", "", nil, 200)
	if result["catalog_version"] != "one" {
		t.Fatal(result)
	}
	var audits int64
	if err := base.DB.Model(&AuditEvent{}).Where("action IN ?", []string{"field_dictionary.import", "field_dictionary.publish"}).Count(&audits).Error; err != nil || audits != 5 {
		t.Fatalf("expected five applied-operation audit events, got %d: %v", audits, err)
	}
	mgRequest(t, firstReplica, "GET", path+"&catalog_version=one&catalog_version=two", "user", "", nil, 422)
	if err := base.DB.Model(&fieldDictionaryVersion{}).Where("version = ?", "one").Update("bindings_json", []byte("{}")).Error; err != nil {
		t.Fatal(err)
	}
	result = mgRequest(t, secondReplica, "GET", path, "user", "", nil, 503)
	if result["error"].(map[string]any)["code"] != "FIELD_DICTIONARY_CATALOG_INVALID" {
		t.Fatal(result)
	}
}
