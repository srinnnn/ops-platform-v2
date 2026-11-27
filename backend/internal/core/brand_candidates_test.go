package core

import (
	"encoding/json"
	"os"
	"strings"
	"testing"

	"github.com/santhosh-tekuri/jsonschema/v6"
)

func candidateDocument(t *testing.T) (map[string]any, *jsonschema.Schema) {
	t.Helper()
	var document, schemaDoc map[string]any
	for path, target := range map[string]*map[string]any{
		"../../data/brand_master_candidates_v1.json":        &document,
		"../../data/brand_master_candidates_v1.schema.json": &schemaDoc,
	} {
		b, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		if err = json.Unmarshal(b, target); err != nil {
			t.Fatal(err)
		}
	}
	c := jsonschema.NewCompiler()
	const location = "https://ops.invalid/brand-master-candidates-v1.schema.json"
	if err := c.AddResource(location, schemaDoc); err != nil {
		t.Fatal(err)
	}
	s, err := c.Compile(location)
	if err != nil {
		t.Fatal(err)
	}
	return document, s
}

func TestBrandCandidatesOwnerConfirmedSet(t *testing.T) {
	d, s := candidateDocument(t)
	if err := s.Validate(d); err != nil {
		t.Fatal(err)
	}
	rows := d["brands"].([]any)
	if len(rows) != 26 {
		t.Fatal("candidate count", len(rows))
	}
	expected := []string{
		"Abercrombie & Fitch", "Hollister", "华润零售", "爱茉莉", "Calvin Klein", "Nike", "Rituals", "碧柔", "罗森", "Coach", "Columbia", "Nespresso", "Swisse", "BAPE", "Rapido", "Vans", "AAPE", "Crocs", "香港迪士尼", "博世", "Thom Browne", "Loro Piana", "Armani", "PNS", "Tommy Hilfiger", "DESCENTE（迪桑特）",
	}
	seen := map[string]bool{}
	aliasOwners := map[string][]string{}
	for i, raw := range rows {
		row := raw.(map[string]any)
		name := row["display_name"].(string)
		if name != expected[i] || seen[name] {
			t.Fatal("unexpected or duplicate candidate", name)
		}
		seen[name] = true
		if _, ok := row["brand_id"]; ok {
			t.Fatal("candidate allocated production ID")
		}
		if row["official_name"] != nil || row["verification_status"] != "VERIFIED" {
			t.Fatal("candidate invents official verification", name)
		}
		for _, a := range row["aliases"].([]any) {
			key := strings.ToLower(strings.Join(strings.Fields(a.(string)), " "))
			aliasOwners[key] = append(aliasOwners[key], name)
		}
	}
	for alias, owners := range aliasOwners {
		if len(owners) > 1 && alias != "af&hco" && alias != "爱茉莉&coach" {
			t.Fatal("unexpected shared alias", alias, owners)
		}
	}
	for alias, want := range map[string][]string{"af&hco": {"Abercrombie & Fitch", "Hollister"}, "爱茉莉&coach": {"爱茉莉", "Coach"}} {
		got := aliasOwners[alias]
		if len(got) != 2 || got[0] != want[0] || got[1] != want[1] {
			t.Fatal("combination relationship lost", alias, got)
		}
		if seen[alias] {
			t.Fatal("combination became independent brand", alias)
		}
	}
	if seen["妮维雅"] {
		t.Fatal("deleted entry included")
	}
	if d["automatic_database_write"] != false || d["data_kind"] != "CANDIDATE_ONLY" || d["verification_basis"] != "PROJECT_OWNER_CONFIRMED" || d["third_party_official_verification"] != "NOT_PERFORMED" {
		t.Fatal("unsafe candidate metadata")
	}
}

func TestBrandCandidatesSchemaRejectsInvalidData(t *testing.T) {
	cases := map[string]func(map[string]any){
		"missing_display_name":           func(r map[string]any) { delete(r, "display_name") },
		"empty_display_name":             func(r map[string]any) { r["display_name"] = " " },
		"duplicate_display_name":         func(r map[string]any) { r["display_name"] = "Hollister" },
		"case_changed_display_name":      func(r map[string]any) { r["display_name"] = "abercrombie & fitch" },
		"extra_unconfirmed_alias":        func(r map[string]any) { r["aliases"] = []any{"AF&HCO", "new alias"} },
		"duplicate_alias":                func(r map[string]any) { r["aliases"] = []any{"AF&HCO", "AF&HCO"} },
		"conflicting_alias":              func(r map[string]any) { r["aliases"] = []any{"CK"} },
		"case_space_alias_conflict":      func(r map[string]any) { r["aliases"] = []any{"  ck  "} },
		"independent_combination":        func(r map[string]any) { r["display_name"] = "AF&HCO" },
		"independent_second_combination": func(r map[string]any) { r["display_name"] = "爱茉莉&coach" },
		"deleted_entry":                  func(r map[string]any) { r["display_name"] = "妮维雅" },
		"production_brand_id":            func(r map[string]any) { r["brand_id"] = "not-authorized" },
		"invented_official_name":         func(r map[string]any) { r["official_name"] = "unconfirmed" },
	}
	for name, change := range cases {
		t.Run(name, func(t *testing.T) {
			d, s := candidateDocument(t)
			change(d["brands"].([]any)[0].(map[string]any))
			if s.Validate(d) == nil {
				t.Fatal("invalid candidate accepted", name)
			}
		})
	}
	for _, name := range []string{"count_25", "count_27", "lost_relationship", "wrong_relationship", "automatic_write"} {
		t.Run(name, func(t *testing.T) {
			d, s := candidateDocument(t)
			rows := d["brands"].([]any)
			switch name {
			case "count_25":
				d["brands"] = rows[:25]
			case "count_27":
				d["brands"] = append(rows, rows[0])
			case "lost_relationship":
				delete(d, "alias_relationships")
			case "wrong_relationship":
				d["alias_relationships"].([]any)[0].(map[string]any)["related_display_names"] = []any{"Coach", "Hollister"}
			case "automatic_write":
				d["automatic_database_write"] = true
			}
			if s.Validate(d) == nil {
				t.Fatal("invalid candidate accepted", name)
			}
		})
	}
}

func TestBrandCandidatesRequiredHistoricalAliases(t *testing.T) {
	for name, alias := range map[string]string{"华润零售": "华润", "Columbia": "哥伦比亚"} {
		t.Run(name, func(t *testing.T) {
			d, schema := candidateDocument(t)
			var target map[string]any
			for _, raw := range d["brands"].([]any) {
				row := raw.(map[string]any)
				if row["display_name"] == name {
					target = row
					break
				}
			}
			if target == nil {
				t.Fatal("required candidate missing", name)
			}
			found := false
			for _, raw := range target["aliases"].([]any) {
				if raw == alias {
					found = true
				}
			}
			if !found {
				t.Error("required historical alias missing", alias)
			}
			if err := schema.Validate(d); err != nil {
				t.Fatal("current candidate invalid", err)
			}
			remaining := []any{}
			for _, raw := range target["aliases"].([]any) {
				if raw != alias {
					remaining = append(remaining, raw)
				}
			}
			target["aliases"] = remaining
			if schema.Validate(d) == nil {
				t.Error("schema accepted missing required historical alias", alias)
			}
		})
	}
}
