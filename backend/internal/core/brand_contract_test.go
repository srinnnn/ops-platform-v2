package core

import (
	"encoding/json"
	"os"
	"testing"
)

func TestBrandMasterHASchemaChainRemainsFailClosed(t *testing.T) {
	for _, mode := range []string{"complete", "missing-0001", "missing-0002", "missing-0003", "missing-0004", "unknown", "missing-brand-column", "missing-claims"} {
		t.Run(mode, func(t *testing.T) {
			a := testApp(t)
			switch mode {
			case "missing-0001":
				if err := a.DB.Where("version = ?", "0001_core_go").Delete(&SchemaMigration{}).Error; err != nil {
					t.Fatal(err)
				}
			case "missing-0002":
				a.DB.Where("version = ?", haSchemaVersion).Delete(&SchemaMigration{})
			case "missing-0003":
				a.DB.Where("version = ?", brandSchemaVersion).Delete(&SchemaMigration{})
			case "missing-0004":
				a.DB.Where("version = ?", CurrentSchemaVersion).Delete(&SchemaMigration{})
			case "unknown":
				a.DB.Create(&SchemaMigration{Version: "0004_unknown", AppliedAt: now()})
			case "missing-brand-column":
				if e := a.DB.Migrator().DropColumn(&Brand{}, "Aliases"); e != nil {
					t.Fatal(e)
				}
			case "missing-claims":
				if e := a.DB.Migrator().DropTable(&BrandSearchClaim{}); e != nil {
					t.Fatal(e)
				}
			}
			e := checkHASchema(a.DB)
			if (e == nil) != (mode == "complete") {
				t.Fatal(mode, e)
			}
		})
	}
}
func TestBrandMasterOpenAPIContract(t *testing.T) {
	raw, e := os.ReadFile("../../docs/openapi.json")
	if e != nil {
		t.Fatal(e)
	}
	var doc struct {
		Paths map[string]map[string]json.RawMessage
	}
	if e = json.Unmarshal(raw, &doc); e != nil {
		t.Fatal(e)
	}
	for _, route := range []struct{ path, method, field string }{{"/api/core/v1/brands", "post", "display_name"}, {"/api/core/v1/brands/{brand_id}", "patch", "expected_revision"}, {"/api/core/v1/brands/{brand_id}", "get", "brand_status"}, {"/api/core/v1/admin/brands", "get", "q"}} {
		op := doc.Paths[route.path][route.method]
		if len(op) == 0 {
			t.Fatal("missing route", route)
		}
		var fields any
		if e = json.Unmarshal(op, &fields); e != nil {
			t.Fatal(e)
		}
		if !jsonContainsKey(fields, route.field) {
			t.Fatal("missing field", route)
		}
	}
}
func jsonContainsKey(value any, key string) bool {
	switch x := value.(type) {
	case map[string]any:
		for k, v := range x {
			if k == key || v == key {
				return true
			}
			if jsonContainsKey(v, key) {
				return true
			}
		}
	case []any:
		for _, v := range x {
			if jsonContainsKey(v, key) {
				return true
			}
		}
	}
	return false
}
