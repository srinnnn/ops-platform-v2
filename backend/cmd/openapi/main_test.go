package main

import (
	"go/ast"
	"go/parser"
	"go/token"
	"path/filepath"
	"testing"
)

func TestDelegatedAutomationHandlersRetainActualRequestFields(t *testing.T) {
	file, err := parser.ParseFile(token.NewFileSet(), filepath.Join("..", "..", "internal", "core", "automation.go"), nil, 0)
	if err != nil {
		t.Fatal(err)
	}
	for _, decl := range file.Decls {
		if fn, ok := decl.(*ast.FuncDecl); ok {
			functions[fn.Name.Name] = fn.Body
		}
		if general, ok := decl.(*ast.GenDecl); ok {
			for _, spec := range general.Specs {
				if typ, ok := spec.(*ast.TypeSpec); ok {
					types[typ.Name.Name] = typ.Type
				}
			}
		}
	}
	for name, required := range map[string][]string{
		"armClaim": {"resource_generation", "expected_revision", "idempotency_key"},
		"armClose": {"resource_id", "resource_generation", "lease_id", "fencing_token", "expected_revision", "idempotency_key", "cleanup_state", "stop_evidence_ref", "cleanup_evidence_ref"},
	} {
		t.Run(name, func(t *testing.T) {
			request := requestSchema(handlerBody(name))
			if request == nil {
				t.Fatal("delegated handler lost request contract")
			}
			fields := request["properties"].(map[string]any)
			for _, key := range required {
				if fields[key] == nil {
					t.Fatalf("missing actual request field %s", key)
				}
			}
		})
	}
}
