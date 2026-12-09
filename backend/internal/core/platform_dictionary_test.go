package core

import (
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/fstest"
)

func TestPlatformDictionaryHTTP(t *testing.T) {
	a := testApp(t)
	path := "/admin/platform-dictionary?platform=tencent-youshu"
	result := mgRequest(t, a, "GET", path, "admin", "", nil, 200)
	if result["status"] != "verified" || len(result["datasets"].([]any)) != 2 || len(result["versions"].([]any)) != 2 || len(result["catalog_sha256"].(string)) != 64 {
		t.Fatalf("catalog: %v", result)
	}
	first := result["datasets"].([]any)[0].(map[string]any)
	field := first["fields"].([]any)[0].(map[string]any)
	if field["key"] != "PV" || field["data_type"] != nil || field["unit"] != nil || len(field["unverified_attributes"].([]any)) != 2 {
		t.Fatalf("unverified field: %v", field)
	}
	selected := mgRequest(t, a, "GET", path+"&dataset=overview-today&version="+result["catalog_version"].(string), "admin", "", nil, 200)
	if len(selected["datasets"].([]any)) != 1 || selected["catalog_sha256"] != result["catalog_sha256"] {
		t.Fatal("filtered hash changed")
	}
	again := mgRequest(t, a, "GET", path, "admin", "", nil, 200)
	if len(again["datasets"].([]any)) != 2 {
		t.Fatal("filter mutated catalog")
	}
	empty := mgRequest(t, a, "GET", path+"&version=2026-12-09-awaiting-source", "admin", "", nil, 200)
	if empty["status"] != "awaiting_source" || len(empty["datasets"].([]any)) != 0 || empty["catalog_sha256"] == result["catalog_sha256"] {
		t.Fatalf("historical empty: %v", empty)
	}
	mgRequest(t, a, "GET", path+"&dataset=&version=", "admin", "", nil, 200)
	mgRequest(t, a, "GET", path, "user", "", nil, 403)
	mgRequest(t, a, "GET", path, "", "", nil, 401)
	for _, q := range []string{"", "?platform=other", "?platform=tencent-youshu&brand_id=x", "?platform=tencent-youshu&platform=tencent-youshu", "?platform=tencent-youshu&version=../old", "?platform=tencent-youshu&dataset=%ZZ"} {
		mgRequest(t, a, "GET", "/admin/platform-dictionary"+q, "admin", "", nil, 400)
	}
	mgRequest(t, a, "GET", path+"&version=missing", "admin", "", nil, 404)
	mgRequest(t, a, "GET", path+"&dataset=missing", "admin", "", nil, 404)
	if err := a.DB.Model(&Employee{}).Where("id = ?", "admin").Update("superadmin", false).Error; err != nil {
		t.Fatal(err)
	}
	mgRequest(t, a, "GET", path, "admin", "", nil, 403)
	req := httptest.NewRequest("POST", "/api/core/v1"+path, nil)
	req.Header.Set("X-Synthetic-Identity", "admin")
	w := httptest.NewRecorder()
	a.ServeHTTP(w, req)
	if w.Code != 405 {
		t.Fatalf("write route: %d", w.Code)
	}
}

func TestPlatformDictionaryCatalogValidation(t *testing.T) {
	raw, err := platformDictionaryFiles.ReadFile("platform_dictionary_catalogs/tencent-youshu.2026-12-09-official-overview-v1.json")
	if err != nil {
		t.Fatal(err)
	}
	catalog, err := decodePlatformDictionary(raw)
	if err != nil || catalog.CatalogSHA256 != textHash(string(raw)) {
		t.Fatalf("load: %v", err)
	}
	// Protect two easily confused definitions in the source: the overview includes
	// unpaid submitted orders, whereas the realtime section describes paid orders.
	if catalog.Datasets[0].Fields[2].Key != "下单次数" || !strings.Contains(catalog.Datasets[0].Fields[2].Definition, "包含未支付") || catalog.Datasets[1].Fields[2].Key != "下单数量" {
		t.Fatal("overview definitions mixed with realtime")
	}
	tests := []struct {
		name   string
		mutate func(map[string]any)
	}{
		{"brand binding", func(c map[string]any) { c["brand_id"] = "forbidden" }},
		{"shop binding", func(c map[string]any) { c["shop_id"] = "forbidden" }},
		{"platform", func(c map[string]any) { c["platform_id"] = "other" }},
		{"non-date version", func(c map[string]any) { c["catalog_version"] = "zzz-latest" }},
		{"invalid date version", func(c map[string]any) { c["catalog_version"] = "2026-99-99-invalid" }},
		{"source", func(c map[string]any) { c["sources"].([]any)[0].(map[string]any)["url"] = "http://mp.zhls.qq.com/docs" }},
		{"awaiting populated", func(c map[string]any) { c["status"] = "awaiting_source" }},
		{"missing source", func(c map[string]any) {
			c["datasets"].([]any)[0].(map[string]any)["fields"].([]any)[0].(map[string]any)["source_url"] = ""
		}},
		{"unknown not marked", func(c map[string]any) {
			c["datasets"].([]any)[0].(map[string]any)["fields"].([]any)[0].(map[string]any)["unverified_attributes"] = []string{}
		}},
		{"nested brand", func(c map[string]any) { c["datasets"].([]any)[0].(map[string]any)["brand_id"] = "forbidden" }},
		{"checked at", func(c map[string]any) { c["sources"].([]any)[0].(map[string]any)["checked_at"] = "unverified" }},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			var c map[string]any
			json.Unmarshal(raw, &c)
			tt.mutate(c)
			changed, _ := json.Marshal(c)
			if _, err := decodePlatformDictionary(changed); err == nil {
				t.Fatal("accepted invalid catalog")
			}
		})
	}
	for _, u := range []string{"https://mp.zhls.qq.com.evil.test/docs", "https://mp.zhls.qq.com:443/docs", "https://x@mp.zhls.qq.com/docs", "https://mp.zhls.qq.com/docs#fragment", "https://evil.test/docs"} {
		if platformDictionaryOfficialURL(u) {
			t.Fatalf("accepted %s", u)
		}
	}
	if _, err := decodePlatformDictionary(append(raw, []byte(` {}`)...)); err == nil {
		t.Fatal("accepted trailing JSON")
	}
	files := fstest.MapFS{"platform_dictionary_catalogs/wrong.json": &fstest.MapFile{Data: raw}}
	if _, _, err := loadPlatformDictionaries(files); err == nil {
		t.Fatal("accepted wrong filename")
	}
	if _, _, err := loadPlatformDictionaries(fstest.MapFS{}); err == nil {
		t.Fatal("accepted missing catalogs")
	}
}

// Published versions are append-only. Do not update these historical digests; add a new version.
func TestPlatformDictionaryPublishedVersionDigests(t *testing.T) {
	expected := map[string]string{
		"tencent-youshu.2026-12-09-awaiting-source.json":      "a8c8a20df771abf6ca486b4c3f9c8f6f425a1bb06d01776f3815278a6664e480",
		"tencent-youshu.2026-12-09-official-overview-v1.json": "0dd622f829b4db309e26d577bac4d41606362081ebc901d5b7b0463cac4e4f14",
	}
	for name, want := range expected {
		raw, err := platformDictionaryFiles.ReadFile("platform_dictionary_catalogs/" + name)
		if err != nil {
			t.Fatal(err)
		}
		if got := textHash(string(raw)); got != want {
			t.Fatalf("published version %s changed: create a new catalog version instead", name)
		}
	}
}
