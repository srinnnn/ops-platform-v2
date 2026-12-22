package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestEmployeeManagementOptInContracts(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "docs", "openapi.json"))
	if err != nil {
		t.Fatal(err)
	}
	var doc struct{ Paths map[string]map[string]fields }
	if err = json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	for path, header := range map[string]string{
		"/api/core/v1/admin/employee-activity":  "X-Ops-Activity-Metrics",
		"/api/core/v1/employees":                "X-Ops-Employee-Metrics",
		"/api/core/v1/statistics/audit-summary": "X-Ops-Audit-Metrics",
	} {
		op := fields{"responses": fields{}}
		sharedIntegrationOperation(op, "get", path, nil)
		auditDashboardOperation(op, path)
		found := false
		for _, item := range op["parameters"].([]any) {
			p := item.(fields)
			if p["in"] == "header" && p["name"] == header && p["required"] != true {
				found = true
			}
		}
		if !found {
			t.Fatal(path, "missing optional header", header)
		}
		schemaOf := func(o fields) fields {
			return o["responses"].(fields)["200"].(fields)["content"].(fields)["application/json"].(fields)["schema"].(fields)
		}
		generated := schemaOf(op)
		actual, _ := json.Marshal(generated)
		tracked, _ := json.Marshal(schemaOf(doc.Paths[path]["get"]))
		if string(actual) != string(tracked) {
			t.Fatal(path, "tracked snapshot differs from generator")
		}
		switch header {
		case "X-Ops-Activity-Metrics":
			variants := generated["oneOf"].([]fields)
			props := variants[1]["properties"].(fields)
			if len(variants) != 2 || props["date_basis"].(fields)["const"] != "business_activity" || len(props["items"].(fields)["items"].(fields)["oneOf"].([]fields)) != 4 {
				t.Fatal("activity coverage variants changed")
			}
		case "X-Ops-Employee-Metrics":
			if generated["properties"].(fields)["authorization_snapshot"].(fields)["additionalProperties"] != false {
				t.Fatal("snapshot schema must be closed")
			}
		case "X-Ops-Audit-Metrics":
			denials := generated["properties"].(fields)["access_denials"].(fields)
			props := denials["properties"].(fields)
			observation := props["observation"].(fields)["properties"].(fields)
			if denials["additionalProperties"] != false || len(denials["oneOf"].([]fields)) != 3 || props["source"].(fields)["const"] != "CORE_HTTP_OBSERVATIONS" || observation["scope"].(fields)["const"] != "CORE_API" {
				t.Fatal("recorded access denials must be scoped to Core HTTP")
			}
			unknown := generated["properties"].(fields)["unknown_operations"].(fields)
			if unknown["properties"].(fields)["time_basis"].(fields)["const"] != "CURRENT" || unknown["else"] == nil {
				t.Fatal("current unknown receipts must remain distinct from historical counts")
			}
		}
	}
}
