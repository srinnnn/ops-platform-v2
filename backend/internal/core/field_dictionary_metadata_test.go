package core

import (
	"encoding/json"
	"testing"
)

func TestDictionaryOptionalWarehouseMetadata(t *testing.T) {
	old := dictionaryTestCatalog()["Catalog A"][0]
	raw, _ := json.Marshal(old)
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	if _, ok := doc["physical_column"]; ok {
		t.Fatal("fabricated legacy metadata")
	}
	doc["physical_column"] = "amount"
	doc["physical_table"] = "sample_orders"
	doc["null_meaning"] = "unavailable"
	doc["brand_difference"] = "specific operating day"
	raw, _ = json.Marshal(doc)
	var m fieldMapping
	if err := json.Unmarshal(raw, &m); err != nil || m.PhysicalTable != "sample_orders" || m.NullMeaning != "unavailable" || m.BrandDifference != "specific operating day" || m.PhysicalColumn != "amount" {
		t.Fatal(m, err)
	}
	doc["null_meaning"] = nil
	raw, _ = json.Marshal(doc)
	if json.Unmarshal(raw, &m) == nil {
		t.Fatal("accepted null metadata")
	}
}
