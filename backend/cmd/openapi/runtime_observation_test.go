package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"testing"
)

func TestAdminRuntimeStatusObservationMachineContract(t *testing.T) {
	data, err := os.ReadFile(filepath.Join("..", "..", "docs", "openapi.json"))
	if err != nil {
		t.Fatal(err)
	}
	var doc struct{ Paths map[string]map[string]fields }
	if err := json.Unmarshal(data, &doc); err != nil {
		t.Fatal(err)
	}
	read := doc.Paths["/api/core/v1/admin/runtime-status"]["get"]
	schema := read["responses"].(fields)["200"].(fields)["content"].(fields)["application/json"].(fields)["schema"].(fields)
	props := schema["properties"].(fields)
	for group, source := range map[string]string{"api_metrics": "CORE_HTTP_OBSERVATIONS", "database_query_metrics": "CORE_GORM_OBSERVATIONS"} {
		metric := props[group].(fields)
		if slices.Contains(metric["required"].([]any), any("observation")) {
			t.Fatalf("%s requires metadata on legacy responses", group)
		}
		obs := metric["properties"].(fields)["observation"].(fields)
		if obs["additionalProperties"] != false || len(obs["required"].([]any)) != 7 || obs["properties"].(fields)["source"].(fields)["const"] != source {
			t.Fatal("invalid observation metadata", group)
		}
		variants := metric["oneOf"].([]any)
		if len(variants) != 4 {
			t.Fatal("missing legacy, observed, empty or unavailable variant", group)
		}
		errorProps := variants[3].(fields)["properties"].(fields)
		for _, name := range metric["required"].([]any) {
			if name != "state" && errorProps[name.(string)].(fields)["type"] != "null" {
				t.Fatalf("%s error response accepts a value for %v", group, name)
			}
		}
		stamps := errorProps["observation"].(fields)["oneOf"].([]any)
		if len(stamps) != 2 {
			t.Fatalf("%s error timestamps must both be null or both supplied", group)
		}
		for i, expected := range []string{"null", "string"} {
			pair := stamps[i].(fields)["properties"].(fields)
			for _, key := range []string{"first_observed_at", "last_observed_at"} {
				if pair[key].(fields)["type"] != expected {
					t.Fatalf("%s error observation accepts mismatched timestamps", group)
				}
			}
		}
		for i, state := range []string{"PARTIAL", "NOT_CONNECTED", "UNAVAILABLE"} {
			branch := variants[i+1].(fields)
			if !slices.Contains(branch["required"].([]any), any("observation")) || branch["properties"].(fields)["state"].(fields)["const"] != state {
				t.Fatal("missing observation discriminator", group, state)
			}
		}
	}
}
