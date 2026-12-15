// Command openapi extracts the actual Go HTTP paths and JSON request struct fields.
package main

import (
	"encoding/json"
	"flag"
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
)

var types = map[string]ast.Expr{}
var functions = map[string]*ast.BlockStmt{}

// These HTTP handlers now delegate to shared internal implementations. Keep
// their original request contracts instead of silently dropping requestBody.
func handlerBody(name string) *ast.BlockStmt {
	switch name {
	case "armClaim":
		name = "armClaimScoped"
	case "armClose":
		name = "armCloseWithVerifier"
	}
	return functions[name]
}

func schema(t ast.Expr, depth int) map[string]any {
	if depth > 10 {
		return map[string]any{}
	}
	switch v := t.(type) {
	case *ast.Ident:
		switch v.Name {
		case "optionalUACLogin":
			return map[string]any{"type": "string", "minLength": 1, "maxLength": 256, "description": "Optional exact lowercase UAC preferred_username; at most 256 UTF-8 bytes."}
		case "string":
			return map[string]any{"type": "string"}
		case "bool":
			return map[string]any{"type": "boolean"}
		case "int", "int64", "int32":
			return map[string]any{"type": "integer"}
		case "any":
			return map[string]any{}
		}
		if def := types[v.Name]; def != nil {
			return schema(def, depth+1)
		}
	case *ast.StarExpr:
		return map[string]any{"anyOf": []any{schema(v.X, depth+1), map[string]any{"type": "null"}}}
	case *ast.ArrayType:
		return map[string]any{"type": "array", "items": schema(v.Elt, depth+1)}
	case *ast.MapType:
		return map[string]any{"type": "object", "additionalProperties": schema(v.Value, depth+1)}
	case *ast.SelectorExpr:
		if v.Sel.Name == "Time" {
			return map[string]any{"type": "string", "format": "date-time"}
		}
	case *ast.StructType:
		properties := map[string]any{}
		for _, f := range v.Fields.List {
			if len(f.Names) == 0 {
				continue
			}
			name := f.Names[0].Name
			if f.Tag != nil {
				tag, _ := strconv.Unquote(f.Tag.Value)
				n := strings.Split(reflect.StructTag(tag).Get("json"), ",")[0]
				if n == "-" {
					continue
				}
				if n != "" {
					name = n
				}
			}
			properties[name] = schema(f.Type, depth+1)
		}
		return map[string]any{"type": "object", "additionalProperties": false, "properties": properties}
	}
	return map[string]any{}
}
func requestSchema(body *ast.BlockStmt) map[string]any {
	if body == nil {
		return nil
	}
	vars := map[string]ast.Expr{}
	var found ast.Expr
	ast.Inspect(body, func(n ast.Node) bool {
		switch x := n.(type) {
		case *ast.ValueSpec:
			for _, name := range x.Names {
				vars[name.Name] = x.Type
			}
		case *ast.CallExpr:
			if id, ok := x.Fun.(*ast.Ident); ok && id.Name == "decode" && len(x.Args) > 1 {
				if u, ok := x.Args[1].(*ast.UnaryExpr); ok {
					if v, ok := u.X.(*ast.Ident); ok {
						found = vars[v.Name]
					}
				}
			}
		}
		return true
	})
	if found == nil {
		return nil
	}
	return schema(found, 0)
}
func main() {
	output := flag.String("output", "docs/openapi.json", "OpenAPI inventory output")
	flag.Parse()
	files := []*ast.File{}
	_ = filepath.WalkDir("internal/core", func(path string, d os.DirEntry, e error) error {
		if e == nil && !d.IsDir() && strings.HasSuffix(path, ".go") && !strings.HasSuffix(path, "_test.go") {
			f, e := parser.ParseFile(token.NewFileSet(), path, nil, 0)
			if e != nil {
				panic(e)
			}
			files = append(files, f)
			for _, decl := range f.Decls {
				if fn, ok := decl.(*ast.FuncDecl); ok {
					functions[fn.Name.Name] = fn.Body
				}
				if gen, ok := decl.(*ast.GenDecl); ok {
					for _, s := range gen.Specs {
						if t, ok := s.(*ast.TypeSpec); ok {
							types[t.Name.Name] = t.Type
						}
					}
				}
			}
		}
		return e
	})
	protectedRoutes := map[string]bool{}
	for _, file := range files {
		ast.Inspect(file, func(n ast.Node) bool {
			spec, ok := n.(*ast.ValueSpec)
			if !ok || len(spec.Names) != 1 || spec.Names[0].Name != "receiptRoutes" {
				return true
			}
			literal := spec.Values[0].(*ast.CompositeLit)
			for _, item := range literal.Elts {
				route, err := strconv.Unquote(item.(*ast.KeyValueExpr).Key.(*ast.BasicLit).Value)
				if err != nil {
					panic(err)
				}
				protectedRoutes[route] = true
			}
			return false
		})
	}
	paths := map[string]any{}
	for _, f := range files {
		ast.Inspect(f, func(n ast.Node) bool {
			call, ok := n.(*ast.CallExpr)
			if !ok || len(call.Args) < 2 {
				return true
			}
			sel, ok := call.Fun.(*ast.SelectorExpr)
			if !ok || !contains([]string{"Auth", "HandleFunc", "oidcPublic", "managementReadAuth"}, sel.Sel.Name) {
				return true
			}
			lit, ok := call.Args[0].(*ast.BasicLit)
			if !ok {
				return true
			}
			pattern, e := strconv.Unquote(lit.Value)
			if e != nil {
				return true
			}
			parts := strings.SplitN(pattern, " ", 2)
			if len(parts) != 2 {
				return true
			}
			path := parts[1]
			method := strings.ToLower(parts[0])
			op := map[string]any{"responses": map[string]any{"200": map[string]any{"description": "Success; see API_CONTRACT.md for result fields and business semantics"}, "401": map[string]any{"description": "No trusted identity"}, "403": map[string]any{"description": "Permission denied"}, "409": map[string]any{"description": "Revision/idempotency/lease conflict"}, "422": map[string]any{"description": "Invalid input"}, "503": map[string]any{"description": "Dependency unavailable or outcome unknown"}}}
			var body *ast.BlockStmt
			switch h := call.Args[1].(type) {
			case *ast.FuncLit:
				body = h.Body
			case *ast.SelectorExpr:
				body = handlerBody(h.Sel.Name)
			}
			if s := requestSchema(body); s != nil {
				op["requestBody"] = map[string]any{"required": true, "content": map[string]any{"application/json": map[string]any{"schema": s}}}
			}
			if method == "post" && (path == "/api/core/v1/automation/executions" || strings.HasSuffix(path, "/events")) {
				op["requestBody"] = map[string]any{"required": true, "content": map[string]any{"application/json": map[string]any{"schema": map[string]any{"$ref": "./execution-envelope.schema.json"}}}}
			}
			params := []any{}
			for _, segment := range strings.Split(path, "/") {
				if strings.HasPrefix(segment, "{") {
					params = append(params, map[string]any{"name": strings.Trim(segment, "{}"), "in": "path", "required": true, "schema": map[string]any{"type": "string"}})
				}
			}
			if len(params) > 0 {
				op["parameters"] = params
			}
			reviewCollectionOperation(op, method, path, params)
			if method == "get" && path == "/api/core/v1/statistics/usage" {
				for _, name := range []string{"date", "actor_id", "brand_id", "module_id", "application_id", "action"} {
					params = append(params, map[string]any{"name": name, "in": "query", "required": false, "schema": map[string]any{"type": "string"}})
				}
				op["parameters"] = params
			}
			workspaceExecutionOperation(op, method, path)
			if method == "get" && path == "/api/core/v1/brands/{brand_id}/field-dictionary" {
				op["parameters"] = append(params,
					map[string]any{"name": "application_id", "in": "query", "required": true, "schema": map[string]any{"type": "string"}},
					map[string]any{"name": "report", "in": "query", "description": "Exact report or function name; required for a service bearer", "schema": map[string]any{"type": "string"}},
					map[string]any{"name": "catalog_version", "in": "query", "description": "Read this historical published PostgreSQL version", "schema": map[string]any{"type": "string"}},
				)
				result := map[string]any{
					"type":     "object",
					"required": []string{"brand_id", "schema_version", "catalog_sha256", "mappings"},
					"properties": map[string]any{
						"brand_id":        map[string]any{"type": "string"},
						"catalog_version": map[string]any{"type": "string"},
						"schema_version":  map[string]any{"const": "1"},
						"catalog_sha256":  map[string]any{"type": "string", "pattern": "^[0-9a-f]{64}$"},
						"mappings":        map[string]any{"type": "array", "items": schema(types["fieldMapping"], 0)},
					},
				}
				responses := op["responses"].(map[string]any)
				responses["200"] = map[string]any{"description": "P1 field mappings for the authorized brand", "content": map[string]any{"application/json": map[string]any{"schema": result}}}
				responses["404"] = map[string]any{"description": "Brand hidden, missing, or its field dictionary is not configured"}
				delete(responses, "409")
			}
			if method == "get" && path == "/api/core/v1/employees/{employee_id}/uac-registration" {
				responses := op["responses"].(map[string]any)
				status := map[string]any{"type": "string", "enum": []string{"UNREGISTERED", "PENDING", "BOUND"}}
				result := map[string]any{"type": "object", "required": []string{"employee_id", "status"}, "properties": map[string]any{"employee_id": map[string]any{"type": "string"}, "status": status, "uac_id": map[string]any{"type": "string"}, "work_id": map[string]any{"type": "string"}}}
				responses["200"] = map[string]any{"description": "UAC registration status for the employee", "content": map[string]any{"application/json": map[string]any{"schema": result}}}
				responses["404"] = map[string]any{"description": "Employee not found"}
			}
			if method == "get" && (strings.HasSuffix(path, "/application-openings") || strings.HasSuffix(path, "/brand-memberships") || strings.HasSuffix(path, "/module-memberships")) {
				member := schema(types["managementMember"], 0)
				member["required"] = []string{"employee_id", "brand_id", "configured", "active", "brand_epoch", "current_brand_access_epoch", "effective", "revision"}
				var response map[string]any
				if strings.HasSuffix(path, "/brand-memberships") {
					delete(member["properties"].(map[string]any), "module_id")
					response = member
					params = append(params, map[string]any{"name": "brand_id", "in": "query", "required": true, "schema": map[string]any{"type": "string"}})
				} else {
					itemSchema := member
					itemSchema["required"] = append(itemSchema["required"].([]string), "module_id")
					if strings.HasSuffix(path, "/application-openings") {
						itemSchema = schema(types["managementOpening"], 0)
						itemSchema["required"] = []string{"brand_id", "application_id", "module_id", "application_active", "configured", "enabled", "revision", "brand_access_epoch"}
						params = append(params, map[string]any{"name": "application_id", "in": "query", "schema": map[string]any{"type": "string"}})
					}
					response = map[string]any{"type": "object", "properties": map[string]any{"items": map[string]any{"type": "array", "items": itemSchema}, "next_cursor": map[string]any{"anyOf": []any{map[string]any{"type": "string"}, map[string]any{"type": "null"}}}}, "required": []string{"items", "next_cursor"}}
					params = append(params, map[string]any{"name": "module_id", "in": "query", "schema": map[string]any{"type": "string", "enum": []string{"P1", "P2", "P3", "P4"}}}, map[string]any{"name": "limit", "in": "query", "schema": map[string]any{"type": "integer", "default": 20, "minimum": 1, "maximum": 100}}, map[string]any{"name": "cursor", "in": "query", "schema": map[string]any{"type": "string"}})
				}
				op["parameters"] = params
				responses := op["responses"].(map[string]any)
				responses["200"] = map[string]any{"description": "Approved management read projection; delegated ranges fail closed when not representable by existing permissions", "content": map[string]any{"application/json": map[string]any{"schema": response}}}
				responses["404"] = map[string]any{"description": "Resource not found or hidden"}
			}
			item, ok := paths[path].(map[string]any)
			if path == "/api/core/v1/brands" || path == "/api/core/v1/admin/brands" || path == "/api/core/v1/brands/{brand_id}" {
				brandOperation(op, method, path, params)
			}
			if !ok {
				item = map[string]any{}
				paths[path] = item
			}
			if existing, ok := op["parameters"].([]any); ok {
				params = existing
			}
			platformDictionaryOperation(op, method, path)
			receiptOpenAPIOperation(op, method, path, params, types, protectedRoutes[pattern])
			sharedIntegrationOperation(op, method, path, params)
			responses := op["responses"].(map[string]any)
			if strings.Contains(path, "/feishu-identity") {
				if method == "post" {
					input := schema(types["feishuIdentityInput"], 0)
					input["required"] = []string{"expected_revision"}
					if strings.HasSuffix(path, "/revoke") {
						input["required"] = []string{"expected_revision", "binding_id"}
					}
					op["requestBody"] = map[string]any{"required": true, "content": map[string]any{"application/json": map[string]any{"schema": input}}}
				}
				responses["200"] = map[string]any{"description": "Superadmin only. Verified work number and personal binding state without provider identifiers.", "content": map[string]any{"application/json": map[string]any{"schema": schema(types["feishuIdentityView"], 0)}}}
			}
			if strings.HasSuffix(path, "/notifications/history") {
				responses["200"] = map[string]any{"description": "Authorized task owner delivery history", "content": map[string]any{"application/json": map[string]any{"schema": map[string]any{"type": "object", "properties": map[string]any{"items": map[string]any{"type": "array", "items": schema(types["notificationHistoryItem"], 0)}}}}}}
			}
			if method == "get" {
				auditDashboardOperation(op, path)
			}
			item[method] = op
			return true
		})
	}
	doc := map[string]any{"openapi": "3.1.0", "info": map[string]any{"title": "Operations Core Go API", "version": "0.1.0", "description": "Generated Go path and JSON struct inventory. Required-field, permission, idempotency and response semantics are defined in API_CONTRACT.md and behavior tests; external consumers remain pending."}, "paths": paths}
	b, e := json.MarshalIndent(doc, "", "  ")
	if e != nil {
		panic(e)
	}
	if e = os.WriteFile(*output, append(b, '\n'), 0644); e != nil {
		panic(e)
	}
	if envelope, e := os.ReadFile("internal/core/envelope.schema.json"); e == nil {
		if e = os.WriteFile(filepath.Join(filepath.Dir(*output), "execution-envelope.schema.json"), envelope, 0644); e != nil {
			panic(e)
		}
	} else {
		panic(e)
	}
}

// Brand wire fields extend the stored model with compatibility projections.
func brandOperation(op map[string]any, method, path string, params []any) {
	brand := schema(types["Brand"], 0)
	props := brand["properties"].(map[string]any)
	props["display_name"] = map[string]any{"type": "string", "minLength": 1, "maxLength": 200}
	props["brand_status"] = map[string]any{"type": "string", "enum": []string{"ENABLED", "DISABLED"}}
	props["status"] = map[string]any{"type": "string", "enum": []string{"ACTIVE", "INACTIVE"}, "deprecated": true}
	props["verification_status"] = map[string]any{"type": "string", "enum": []string{"VERIFIED", "PENDING"}}
	brand["required"] = []string{"brand_id", "name", "display_name", "official_name", "aliases", "brand_status", "status", "verification_status", "access_epoch", "revision"}
	responses := op["responses"].(map[string]any)
	responses["404"] = map[string]any{"description": "Brand not found or hidden by current authorization"}
	response := brand
	code := "200"
	if method == "post" {
		code = "201"
		delete(responses, "200")
	}
	if method == "get" && path != "/api/core/v1/brands/{brand_id}" {
		response = map[string]any{"type": "object", "required": []string{"items", "next_cursor"}, "properties": map[string]any{"items": map[string]any{"type": "array", "items": brand}, "next_cursor": map[string]any{"type": []string{"string", "null"}}}}
		params = append(params, map[string]any{"name": "q", "in": "query", "schema": map[string]any{"type": "string", "maxLength": 200}}, map[string]any{"name": "limit", "in": "query", "schema": map[string]any{"type": "integer", "default": 20, "minimum": 1, "maximum": 100}}, map[string]any{"name": "cursor", "in": "query", "schema": map[string]any{"type": "string"}})
	}
	if method == "post" || method == "patch" {
		params = append(params, map[string]any{"name": "Idempotency-Key", "in": "header", "required": true, "schema": map[string]any{"type": "string"}})
		request := op["requestBody"].(map[string]any)["content"].(map[string]any)["application/json"].(map[string]any)["schema"].(map[string]any)
		p := request["properties"].(map[string]any)
		p["official_name"] = map[string]any{"type": []string{"string", "null"}, "minLength": 1, "maxLength": 200}
		p["aliases"] = map[string]any{"type": "array", "maxItems": 50, "uniqueItems": true, "items": map[string]any{"type": "string", "minLength": 1, "maxLength": 200}}
		p["verification_status"] = props["verification_status"]
		if method == "post" {
			request["anyOf"] = []any{map[string]any{"required": []string{"display_name"}}, map[string]any{"required": []string{"name"}}}
		} else {
			request["required"] = []string{"expected_revision", "reason"}
			p["brand_status"] = props["brand_status"]
			p["status"] = map[string]any{"type": "string", "enum": []string{"ACTIVE", "INACTIVE", "ENABLED", "DISABLED"}}
		}
	}
	op["parameters"] = params
	responses[code] = map[string]any{"description": "Brand master; legacy name/status retained; delegated administration fails closed; see API_CONTRACT.md", "content": map[string]any{"application/json": map[string]any{"schema": response}}}
}
func contains(xs []string, s string) bool {
	for _, v := range xs {
		if v == s {
			return true
		}
	}
	return false
}

func receiptOpenAPIOperation(op map[string]any, method, path string, params []any, types map[string]ast.Expr, protected bool) {
	if protected {
		required := path != "/api/core/v1/files"
		params = append(params, map[string]any{
			"name": "Operation-Id", "in": "header", "required": false,
			"description": "Required on every client when the matching receipt route is enabled.",
			"x-required-when-operation-receipts-enabled": true,
			"schema": map[string]any{"type": "string", "format": "uuid"},
		})
		if path != "/api/core/v1/brands" && path != "/api/core/v1/brands/{brand_id}" {
			params = append(params, map[string]any{
				"name": "Idempotency-Key", "in": "header", "required": true, "schema": map[string]any{"type": "string"},
			})
		}
		if required {
			op["x-receipt-configuration"] = "operation_receipts"
		} else {
			op["x-receipt-configuration"] = "operation_receipt_uploads"
		}
		op["parameters"] = params
		return
	}
	if path != "/api/core/v1/operations" && !strings.HasPrefix(path, "/api/core/v1/operations/") {
		return
	}
	op["x-receipt-configuration"] = "operation_receipts"
	responses := op["responses"].(map[string]any)
	responses["404"] = map[string]any{"description": "Operation does not exist or is not visible to the authenticated employee"}
	response := schema(types["operationReceiptView"], 0)
	if path == "/api/core/v1/operations" {
		response = schema(types["operationReceiptPage"], 0)
		params = append(params,
			map[string]any{"name": "view", "in": "query", "schema": map[string]any{"type": "string", "enum": []string{"pending", "recent"}}},
			map[string]any{"name": "limit", "in": "query", "schema": map[string]any{"type": "integer", "default": 20, "minimum": 1, "maximum": 100}},
			map[string]any{"name": "cursor", "in": "query", "schema": map[string]any{"type": "string"}},
		)
	}
	op["parameters"] = params
	responses["200"] = map[string]any{"description": "Authenticated employee's operation receipt projection", "content": map[string]any{"application/json": map[string]any{"schema": response}}}
	if method == "put" {
		mode := map[string]any{"type": "string", "enum": []string{"OBJECT_VERIFIED", "OUTCOME_ACKNOWLEDGED"}}
		body := map[string]any{"type": "object", "required": []string{"mode"}, "additionalProperties": false, "properties": map[string]any{"mode": mode}}
		op["requestBody"] = map[string]any{"required": true, "content": map[string]any{"application/json": map[string]any{"schema": body}}}
	}
}
