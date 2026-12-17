package main

import (
	"go/ast"
	"go/parser"
	"go/token"
	"path/filepath"
	"slices"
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

func TestWorkflowPresetPriceFlagsContract(t *testing.T) {
	parameters := workflowPresetSchema()["properties"].(map[string]any)["parameters"].(map[string]any)
	filters := parameters["properties"].(map[string]any)["filters"].(map[string]any)
	filter := filters["items"].(map[string]any)
	flags := filter["properties"].(map[string]any)["price_flags"].(map[string]any)
	if !slices.Contains(filter["required"].([]string), "price_flags") || flags["type"] != "array" ||
		flags["minItems"] != 0 || flags["maxItems"] != 100 || flags["uniqueItems"] != true {
		t.Fatal("price_flags must be required and allow zero to 100 unique flags", filter)
	}
}

func TestWorkflowPresetAndUnknownRecoveryContracts(t *testing.T) {
	for _, name := range []string{"workflow_templates.go", "workflow_template_presets.go"} {
		file, err := parser.ParseFile(token.NewFileSet(), filepath.Join("..", "..", "internal", "core", name), nil, 0)
		if err != nil {
			t.Fatal(err)
		}
		for _, decl := range file.Decls {
			if group, ok := decl.(*ast.GenDecl); ok {
				for _, spec := range group.Specs {
					if item, ok := spec.(*ast.TypeSpec); ok {
						types[item.Name.Name] = item.Type
					}
				}
			}
		}
	}
	for _, path := range []string{"/api/core/v1/me/workflow-templates/{template_id}", "/api/core/v1/me/workflow-template-submissions/{idempotency_key}"} {
		op, responses := map[string]any{}, map[string]any{}
		workflowTemplateOperation(op, responses, "get", path, nil)
		if op["requestBody"] != nil || len(op["parameters"].([]any)) != 0 {
			t.Fatal("pure read acquired write/query contract", op)
		}
		response := responses["200"].(map[string]any)["content"].(map[string]any)["application/json"].(map[string]any)["schema"].(map[string]any)
		fields := response["properties"].(map[string]any)
		if path == "/api/core/v1/me/workflow-template-submissions/{idempotency_key}" {
			fields = fields["template"].(map[string]any)["anyOf"].([]any)[0].(map[string]any)["properties"].(map[string]any)
		}
		for _, name := range []string{"preset", "archived", "can_use"} {
			if fields[name] == nil {
				t.Fatal("missing current object field", name)
			}
		}
	}
}
