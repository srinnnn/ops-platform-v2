package core

import (
	"go/ast"
	"go/parser"
	"go/token"
	"testing"
)

func TestExistingPresetSchemaCompatibilityOnlyValidates(t *testing.T) {
	a := testApp(t)
	if err := MigrateWorkflowTemplates(a.DB); err != nil {
		t.Fatal(err)
	}
	if err := validateWorkflowTemplatePresetSchema(a.DB); err == nil {
		t.Fatal("a ledger without its existing column was silently accepted")
	}
	// Construct only the isolated representation of the company's already deployed
	// column. Reading its ledger during base migration must remain validation only.
	if err := a.DB.Migrator().AddColumn(&workflowTemplatePresetStorage{}, "Preset"); err != nil {
		t.Fatal(err)
	}
	if err := a.DB.Create(&SchemaMigration{Version: workflowTemplatePresetSchema, AppliedAt: now()}).Error; err != nil {
		t.Fatal(err)
	}
	if err := validateWorkflowTemplatePresetSchema(a.DB); err != nil {
		t.Fatal(err)
	}
	before, err := a.DB.Migrator().GetTables()
	if err != nil {
		t.Fatal(err)
	}
	if err := migrateCoreBase(a.DB); err != nil {
		t.Fatal("existing 0026 ledger was rejected", err)
	}
	after, err := a.DB.Migrator().GetTables()
	if err != nil || len(before) != len(after) {
		t.Fatal("read compatibility added a table", err)
	}
	file, err := parser.ParseFile(token.NewFileSet(), "workflow_template_presets.go", nil, 0)
	if err != nil {
		t.Fatal(err)
	}
	var validator *ast.FuncDecl
	for _, declaration := range file.Decls {
		if fn, ok := declaration.(*ast.FuncDecl); ok && fn.Name.Name == "validateWorkflowTemplatePresetSchema" {
			validator = fn
		}
	}
	if validator == nil {
		t.Fatal("existing ledger validator missing")
	}
	ast.Inspect(validator, func(n ast.Node) bool {
		if call, ok := n.(*ast.SelectorExpr); ok && (call.Sel.Name == "AddColumn" || call.Sel.Name == "AutoMigrate" || call.Sel.Name == "Exec" || call.Sel.Name == "Create" || call.Sel.Name == "Find") {
			t.Errorf("compatibility must not install or read preset data: %s", call.Sel.Name)
		}
		return true
	})
}
