package main

import (
	"go/ast"
	"go/parser"
	"go/token"
	"path/filepath"
	"testing"
)

func TestPlatformDictionaryGeneratedContract(t *testing.T) {
	file, err := parser.ParseFile(token.NewFileSet(), filepath.Join("..", "..", "internal", "core", "platform_dictionary.go"), nil, 0)
	if err != nil {
		t.Fatal(err)
	}
	for _, decl := range file.Decls {
		if general, ok := decl.(*ast.GenDecl); ok {
			for _, spec := range general.Specs {
				if typ, ok := spec.(*ast.TypeSpec); ok {
					types[typ.Name.Name] = typ.Type
				}
			}
		}
	}
	op := map[string]any{}
	platformDictionaryOperation(op, "get", "/api/core/v1/admin/platform-dictionary")
	params := op["parameters"].([]any)
	if len(params) != 3 {
		t.Fatal(params)
	}
	for i, name := range []string{"platform", "dataset", "version"} {
		param := params[i].(map[string]any)
		if param["name"] != name || param["in"] != "query" || param["required"] != (i == 0) {
			t.Fatal(param)
		}
	}
	responses := op["responses"].(map[string]any)
	for _, status := range []string{"200", "400", "401", "403", "404", "503"} {
		if responses[status] == nil {
			t.Fatalf("missing %s", status)
		}
	}
	result := responses["200"].(map[string]any)["content"].(map[string]any)["application/json"].(map[string]any)["schema"].(map[string]any)
	properties := result["properties"].(map[string]any)
	for _, name := range []string{"platform_id", "platform_name", "catalog_version", "catalog_sha256", "status", "sources", "datasets", "versions"} {
		if properties[name] == nil {
			t.Fatalf("missing response field %s", name)
		}
	}
	required := map[string]bool{}
	for _, key := range result["required"].([]string) {
		required[key] = true
	}
	for key := range properties {
		if !required[key] {
			t.Fatalf("response property %s is always returned but not required", key)
		}
	}
	if properties["brand_id"] != nil || properties["shop_id"] != nil {
		t.Fatal("tenant binding leaked into catalog schema")
	}
	datasets := properties["datasets"].(map[string]any)["items"].(map[string]any)["properties"].(map[string]any)
	ui := datasets["ui_fields"].(map[string]any)["items"].(map[string]any)["properties"].(map[string]any)
	models := datasets["model_fields"].(map[string]any)["items"].(map[string]any)["properties"].(map[string]any)
	exported := datasets["export_fields"].(map[string]any)["items"].(map[string]any)["properties"].(map[string]any)
	notes := datasets["report_notes"].(map[string]any)["items"].(map[string]any)["properties"].(map[string]any)
	coverage := properties["coverage"].(map[string]any)["properties"].(map[string]any)
	if exported["source_pointer"] == nil || exported["group_label"] == nil || exported["position"] == nil || exported["model_field_id"] != nil || exported["api_key"] != nil || coverage["export_column_occurrences"] == nil {
		t.Fatal("provided export structure mixed with model identity or omitted from contract")
	}
	if notes["content"] == nil || notes["source_pointer"] == nil || notes["warnings"] == nil || notes["model_field_id"] != nil || notes["attributes"] != nil {
		t.Fatal("independent report notes lost their provenance or became field definitions")
	}
	if ui["source_pointer"] == nil || ui["model_field_id"] != nil {
		t.Fatal("UI position and model identity domains mixed")
	}
	for _, name := range []string{"model_field_id", "raw_field_type_code", "physical_column_name", "physical_type", "api_key"} {
		if models[name] == nil || models[name].(map[string]any)["anyOf"] == nil {
			t.Fatalf("model identity/unknown attribute %s lost nullability", name)
		}
	}
	attrs := ui["attributes"].(map[string]any)["properties"].(map[string]any)
	if attrs["definition"].(map[string]any)["anyOf"] == nil || attrs["unit"].(map[string]any)["anyOf"] == nil {
		t.Fatal("unknown semantics lost nullability")
	}
	for _, pair := range [][2]string{{"post", "/api/core/v1/admin/platform-dictionary"}, {"get", "/api/core/v1/brands/x/field-dictionary"}} {
		other := map[string]any{}
		platformDictionaryOperation(other, pair[0], pair[1])
		if len(other) != 0 {
			t.Fatal("unrelated route changed")
		}
	}
}
