package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"testing"
)

func TestManagementReadContracts(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "docs", "openapi.json"))
	if err != nil {
		t.Fatal(err)
	}
	var snapshot struct{ Paths map[string]map[string]fields }
	if err := json.Unmarshal(raw, &snapshot); err != nil {
		t.Fatal(err)
	}
	for _, route := range []string{"business-outcomes", "brand-business-outcomes", "business-exceptions", "execution-timing", "business-outcome-trend"} {
		t.Run(route, func(t *testing.T) {
			path := "/api/core/v1/admin/" + route
			responses := fields{}
			op := fields{"responses": responses}
			sharedIntegrationOperation(op, "get", path, nil)
			basis := "task_created"
			if route == "business-outcome-trend" {
				basis = "business_completed"
			}
			found := false
			for _, v := range op["parameters"].([]any) {
				param := v.(fields)
				if param["name"] == "date_basis" {
					found = reflect.DeepEqual(param, dateBasisParameter(basis))
				}
			}
			if !found {
				t.Fatal("missing optional date basis", basis)
			}
			responseSchema := func(r fields) fields {
				return r["200"].(fields)["content"].(fields)["application/json"].(fields)["schema"].(fields)
			}
			contract := responseSchema(responses)
			got, _ := json.Marshal(contract)
			stored, _ := json.Marshal(responseSchema(snapshot.Paths[path]["get"]["responses"].(fields)))
			if string(stored) != string(got) {
				t.Fatal("tracked contract differs from generator")
			}
			variants := contract["oneOf"].([]fields)
			if len(variants) != 2 {
				t.Fatal("need legacy and native response")
			}
			old, native := variants[0], variants[1]
			if old["properties"].(fields)["date_basis"] != nil || old["additionalProperties"] != false || native["additionalProperties"] != false {
				t.Fatal("legacy or closed object changed")
			}
			props := native["properties"].(fields)
			if props["source"].(fields)["const"] != "CORE_REVIEW_TASK_PROJECTION" || props["date_basis"].(fields)["const"] != basis || !slices.Contains(native["required"].([]string), "date_basis") {
				t.Fatal("source contract missing")
			}
			cov := props["coverage"]
			if route == "brand-business-outcomes" {
				row := props["items"].(fields)["items"].(fields)
				cov = row["properties"].(fields)["coverage"]
				if !slices.Contains(row["required"].([]string), "pending") || old["properties"].(fields)["items"].(fields)["items"].(fields)["properties"].(fields)["pending"] != nil {
					t.Fatal("brand pending contract drift")
				}
			}
			if route == "business-outcomes" {
				for _, row := range []fields{props["totals"].(fields), props["domains"].(fields)["items"].(fields)} {
					if !slices.Contains(row["required"].([]string), "coverage") || len(row["oneOf"].([]fields)) != 3 {
						t.Fatal("count coverage contract drift")
					}
				}
			}
			coverage := cov.(fields)
			if coverage["additionalProperties"] != false || len(coverage["oneOf"].([]fields)) != 3 || !slices.Contains(coverage["required"].([]string), "covered_scopes") {
				t.Fatal("coverage contract drift")
			}
		})
	}
}
