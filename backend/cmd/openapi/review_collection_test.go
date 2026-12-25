package main

import (
	"go/ast"
	"go/parser"
	"go/token"
	"path/filepath"
	"testing"
)

func TestReviewCollectionContractKeepsUnknownScopesAndHidesInternalExecution(t *testing.T) {
	for _, name := range []string{"review_collection_schema.go", "review_collection_trace.go"} {
		file, err := parser.ParseFile(token.NewFileSet(), filepath.Join("..", "..", "internal", "core", name), nil, 0)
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
	}
	op := map[string]any{"responses": map[string]any{}}
	reviewCollectionOperation(op, "get", "/api/core/v1/admin/review-collections/{task_id}", nil)
	response := op["responses"].(map[string]any)["200"].(map[string]any)["content"].(map[string]any)["application/json"].(map[string]any)["schema"].(map[string]any)
	variants := response["oneOf"].([]any)
	if len(variants) != 2 {
		t.Fatal("shared admin URL lost a response contract")
	}
	props := variants[0].(map[string]any)["properties"].(map[string]any)
	if props["executionID"] != nil {
		t.Fatal("private execution join key documented as public")
	}
	capture := props["collection"].(map[string]any)["anyOf"].([]any)[0].(map[string]any)["properties"].(map[string]any)
	for _, field := range []string{"coupon_shop_scope", "coupon_brand_scope"} {
		values := capture[field].(map[string]any)["enum"].([]string)
		if len(values) != 1 || values[0] != "UNKNOWN" {
			t.Fatal("coupon scope uncertainty was promoted to an approved scope")
		}
	}
	bounded := variants[1].(map[string]any)["properties"].(map[string]any)
	if bounded["application_id"].(map[string]any)["minLength"] != 1 || bounded["review_input"] == nil || bounded["review_result"] == nil || bounded["execution_source"] == nil {
		t.Fatal("original bounded input contract was replaced")
	}
}
