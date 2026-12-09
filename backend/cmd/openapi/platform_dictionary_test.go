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
	if properties["brand_id"] != nil || properties["shop_id"] != nil {
		t.Fatal("tenant binding leaked into catalog schema")
	}
	datasets := properties["datasets"].(map[string]any)["items"].(map[string]any)["properties"].(map[string]any)
	fields := datasets["fields"].(map[string]any)["items"].(map[string]any)["properties"].(map[string]any)
	for _, name := range []string{"key", "name", "definition", "data_type", "unit", "source_url", "unverified_attributes"} {
		if fields[name] == nil {
			t.Fatalf("missing field metadata %s", name)
		}
	}
	if fields["data_type"].(map[string]any)["anyOf"] == nil || fields["unit"].(map[string]any)["anyOf"] == nil {
		t.Fatal("unknown attributes lost nullability")
	}
	for _, pair := range [][2]string{{"post", "/api/core/v1/admin/platform-dictionary"}, {"get", "/api/core/v1/brands/x/field-dictionary"}} {
		other := map[string]any{}
		platformDictionaryOperation(other, pair[0], pair[1])
		if len(other) != 0 {
			t.Fatal("unrelated route changed")
		}
	}
}
