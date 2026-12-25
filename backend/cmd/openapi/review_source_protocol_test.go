package main

import (
	"encoding/json"
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestReviewStartBoundedCollectionRedemptionSourceContract(t *testing.T) {
	var snapshot map[string]any
	raw, err := os.ReadFile(filepath.Join("..", "..", "docs", "openapi.json"))
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(raw, &snapshot); err != nil {
		t.Fatal(err)
	}
	paths := snapshot["paths"].(map[string]any)
	equalJSON := func(a, b any) {
		t.Helper()
		aa, _ := json.Marshal(a)
		bb, _ := json.Marshal(b)
		if string(aa) != string(bb) {
			t.Fatal("tracked OpenAPI source contract drift", string(aa), string(bb))
		}
	}
	files, err := filepath.Glob(filepath.Join("..", "..", "internal", "core", "*.go"))
	if err != nil {
		t.Fatal(err)
	}
	for _, path := range files {
		if strings.HasSuffix(path, "_test.go") {
			continue
		}
		file, err := parser.ParseFile(token.NewFileSet(), path, nil, 0)
		if err != nil {
			t.Fatal(err)
		}
		for _, declaration := range file.Decls {
			if group, ok := declaration.(*ast.GenDecl); ok {
				for _, specification := range group.Specs {
					if named, ok := specification.(*ast.TypeSpec); ok && named.Name.Name == "reviewSessionRedemption" {
						types[named.Name.Name] = named.Type
					}
				}
			}
		}
	}
	body := schema(types["reviewSessionRedemption"], 0)
	if body["properties"].(map[string]any)["collection_source_protocol"] == nil {
		t.Fatal("actual request field missing")
	}
	responses := map[string]any{}
	op := map[string]any{"responses": responses, "requestBody": map[string]any{"content": map[string]any{"application/json": map[string]any{"schema": body}}}}
	sharedIntegrationOperation(op, "post", "/api/core/v1/automation/review-session-grants/redeem", nil)
	field := body["properties"].(map[string]any)["collection_source_protocol"].(map[string]any)
	redeemSnapshot := paths["/api/core/v1/automation/review-session-grants/redeem"].(map[string]any)["post"].(map[string]any)
	requestSnapshot := redeemSnapshot["requestBody"].(map[string]any)["content"].(map[string]any)["application/json"].(map[string]any)["schema"].(map[string]any)
	equalJSON(field, requestSnapshot["properties"].(map[string]any)["collection_source_protocol"])
	if field["type"] != "string" || !strings.Contains(field["description"].(string), "exact registered protocol") || body["required"] != nil {
		t.Fatal("protocol must remain optional for ordinary sources", body)
	}
	if !strings.Contains(responses["409"].(map[string]any)["description"].(string), "REVIEW_SOURCE_PROTOCOL_REQUIRED") {
		t.Fatal("missing protocol refusal")
	}
	response := responses["200"].(map[string]any)["content"].(map[string]any)["application/json"].(map[string]any)["schema"].(map[string]any)
	for _, required := range response["required"].([]string) {
		if required == "collection_source" {
			t.Fatal("ordinary legacy response made synthetic")
		}
	}
	marker := response["properties"].(map[string]any)["collection_source"].(map[string]any)
	responseSnapshot := redeemSnapshot["responses"].(map[string]any)["200"].(map[string]any)["content"].(map[string]any)["application/json"].(map[string]any)["schema"].(map[string]any)
	equalJSON(marker, responseSnapshot["properties"].(map[string]any)["collection_source"])
	if marker["properties"].(map[string]any)["mode"].(map[string]any)["const"] != "SIT_SYNTHETIC_ACCEPTANCE" {
		t.Fatal(marker)
	}
}
