package core

import (
	"net/url"
	"testing"
)

func TestBrandHistoricalNameSearch(t *testing.T) {
	a := testApp(t)
	ids := map[string]string{}
	for name, alias := range map[string]string{"示例零售": "示例", "Sample Store": "样本商店"} {
		row := bmCreate(t, a, name, alias)
		ids[name] = row["brand_id"].(string)
	}
	for query, name := range map[string]string{"示例": "示例零售", "示例零售": "示例零售", "样本商店": "Sample Store", "Sample Store": "Sample Store"} {
		t.Run(query, func(t *testing.T) {
			got := mgRequest(t, a, "GET", "/admin/brands?q="+url.QueryEscape(query), "admin", "", nil, 200)
			items := got["items"].([]any)
			// The prefix matches display_name and aliases at once; it must still be one row.
			if len(items) != 1 || items[0].(map[string]any)["brand_id"] != ids[name] {
				t.Fatal("name/alias did not resolve to exactly the same brand", query, got)
			}
		})
	}
}
