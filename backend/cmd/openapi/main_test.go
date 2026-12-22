package main

import (
	"encoding/json"
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestReviewCollectionFiltersAndWorkbenchEntriesStayDocumented(t *testing.T) {
	for _, detail := range []bool{false, true} {
		op := map[string]any{}
		path := "/api/core/v1/admin/review-collections"
		if detail {
			path += "/{task_id}"
		}
		afReviewCollectionOperation(op, map[string]any{}, path, nil)
		for _, field := range []string{"review_result", "review_input", "execution_source", "schedule_status", "collection_source_mode"} {
			if !strings.Contains(op["description"].(string), field) {
				t.Fatal("undocumented review response field", field)
			}
		}
		got := map[string]bool{}
		for _, value := range op["parameters"].([]any) {
			parameter := value.(map[string]any)
			got[parameter["name"].(string)] = true
			if parameter["name"] == "state" {
				states := parameter["schema"].(map[string]any)["enum"].([]string)
				for _, expected := range []string{"SCHEDULED", "BLOCKED"} {
					found := false
					for _, state := range states {
						found = found || state == expected
					}
					if !found {
						t.Fatal("missing schedule filter", expected)
					}
				}
			}
		}
		for _, name := range []string{"brand_id", "application_id", "employee_id", "date_basis"} {
			if !got[name] {
				t.Fatal("missing review parameter", name)
			}
		}
		for _, name := range []string{"from", "to", "state", "cursor", "limit"} {
			if got[name] == detail {
				t.Fatal("list/detail review filter drift", name)
			}
		}
	}
	op, responses := map[string]any{}, map[string]any{}
	workbenchTaskEntryOperation(op, responses, nil)
	entry := responses["200"].(map[string]any)["content"].(map[string]any)["application/json"].(map[string]any)["schema"].(map[string]any)["properties"].(map[string]any)["entry"].(map[string]any)["enum"].([]string)
	want := []string{"", "BIORE_REVIEW", "PLATFORM_VALIDATION", "ANF_HCO_REVIEW", "P4_COLLECTOR_REVIEW", "RITUALS_REVIEW"}
	if len(entry) != len(want) {
		t.Fatal(entry)
	}
	for i := range want {
		if entry[i] != want[i] {
			t.Fatal(entry)
		}
	}
}

func TestReviewCollectionSourceProjectionMachineContracts(t *testing.T) {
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
	for _, path := range []string{"/api/core/v1/me/review-collections", "/api/core/v1/me/review-collections/{task_id}", "/api/core/v1/admin/review-collections", "/api/core/v1/admin/review-collections/{task_id}"} {
		op, responses := map[string]any{}, map[string]any{}
		afReviewCollectionOperation(op, responses, path, nil)
		result := responses["200"].(map[string]any)["content"].(map[string]any)["application/json"].(map[string]any)["schema"].(map[string]any)
		stored := paths[path].(map[string]any)["get"].(map[string]any)["responses"].(map[string]any)["200"].(map[string]any)["content"].(map[string]any)["application/json"].(map[string]any)["schema"]
		if strings.HasPrefix(path, "/api/core/v1/admin/") {
			stored = stored.(map[string]any)["oneOf"].([]any)[1]
		}
		equalJSON(result, stored)
		if !strings.HasSuffix(path, "/{task_id}") {
			result = result["properties"].(map[string]any)["items"].(map[string]any)["items"].(map[string]any)
		}
		properties := result["properties"].(map[string]any)
		if properties["execution_device"].(map[string]any)["const"] != "browser" {
			t.Fatal("missing browser execution marker", path)
		}
		for _, name := range []string{"employee_name", "trace"} {
			if _, present := properties[name]; present != (path == "/api/core/v1/admin/review-collections/{task_id}") {
				t.Fatal("admin detail field in wrong scope", name, path)
			}
		}
		if slices.Contains(result["required"].([]string), "collection_source_mode") || result["properties"].(map[string]any)["collection_source_mode"].(map[string]any)["const"] != "SIT_SYNTHETIC_ACCEPTANCE" {
			t.Fatal("optional projection drift", path, result)
		}
	}
}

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
