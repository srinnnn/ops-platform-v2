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
		boundedReviewCollectionOperation(op, map[string]any{}, path, nil)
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
	want := []string{"", "PLATFORM_VALIDATION", "P1_REPORT_WORKSPACE", "P3_CONFIG_WORKSPACE", "P4_COLLECTOR_REVIEW"}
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
		boundedReviewCollectionOperation(op, responses, path, nil)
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

func TestProjectOperationsAreSeparateFromSharedRoutes(t *testing.T) {
	for _, tc := range []struct {
		method, path string
		project      bool
	}{
		{"get", "sample-pdf/{task_id}/{file_id}/content", true},
		{"get", "sample-evidence/{task_id}/{file_id}/content", true},
		{"post", "service-task-workspaces/{module_id}/{application_id}/{brand_id}/sample-promotions/{operation}", true},
		{"get", "files/{file_id}/content", false},
		{"get", "service-file-uploads/{operation_id}/content", false},
		{"get", "service-task-workspaces/{module_id}/{application_id}/{brand_id}/tasks/{task_id}/files/{operation_id}/content", false},
		{"get", "evidence/{task_id}/{file_id}/content", false},
		{"post", "service-task-workspaces/{module_id}/{application_id}/{brand_id}/tasks/{operation}", false},
	} {
		if projectOnlyOperation(tc.method, "/api/core/v1/"+tc.path) != tc.project {
			t.Fatal(tc)
		}
	}
}

func TestCommonReviewStatusAndOfferScope(t *testing.T) {
	const prefix = "/api/core/v1/automation/"
	responses := map[string]any{}
	op := map[string]any{"responses": responses}
	params := []any{map[string]any{"name": "execution_id", "in": "path", "required": true}}
	sharedIntegrationOperation(op, "get", prefix+"my-review-starts/{execution_id}", params)
	if p := op["parameters"].([]any); len(p) != 1 || p[0].(map[string]any)["in"] != "path" {
		t.Fatal("device approval query advertised as ordinary status", p)
	}
	response := func() map[string]any {
		return responses["200"].(map[string]any)["content"].(map[string]any)["application/json"].(map[string]any)["schema"].(map[string]any)
	}
	status := response()
	if status["oneOf"] != nil || !slices.Equal(status["required"].([]string), []string{"execution_id", "task_id", "start_status"}) {
		t.Fatal("ordinary status must not promise a project approval", status)
	}
	props := map[string]any{"code_challenge": true, "enabled": true, "pilot_auto": true, "private_flag": true}
	body := map[string]any{"type": "object", "additionalProperties": false, "properties": props}
	op["requestBody"] = map[string]any{"content": map[string]any{"application/json": map[string]any{"schema": body}}}
	sharedIntegrationOperation(op, "post", prefix+"resources/{resource_id}/review-starts", nil)
	offer := response()
	if len(props) != 3 || props["private_flag"] != nil || body["additionalProperties"] != false || responses["410"] == nil ||
		!slices.Equal(offer["then"].(map[string]any)["required"].([]string), []string{"brand_id", "application_id", "task_id", "execution_id"}) {
		t.Fatal("public poll fields, offer scope or expiration receipt changed")
	}
}

func TestRetiredRoutesCannotAdvertiseDownloadsOrRuleAccess(t *testing.T) {
	for _, path := range []string{
		"/api/core/v1/application-toolkits/{brand_id}/{application_id}",
		"/api/core/v1/application-toolkits/{brand_id}/{application_id}/{component}/content",
		"/api/core/v1/application-toolkits/{brand_id}/{application_id}/{component}/content/{sha256}",
		"/api/core/v1/brand-toolkits/{brand_id}",
		"/api/core/v1/brand-toolkits/{brand_id}/{component}/content",
		"/api/core/v1/service-task-workspaces/{module_id}/{application_id}/{brand_id}/tasks/{task_id}/report-rules",
	} {
		responses := map[string]any{"200": "old", "401": "requires login", "409": "old", "422": "old"}
		op := map[string]any{"responses": responses}
		sharedIntegrationOperation(op, "get", path, nil)
		if op["deprecated"] != true || len(responses) != 4 {
			t.Fatalf("%s still offers business operations: %v", path, op)
		}
		for _, code := range []string{"401", "403", "404", "503"} {
			if responses[code] == nil {
				t.Fatalf("%s missing denial %s", path, code)
			}
		}
	}
}
