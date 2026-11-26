package core

import (
	"net/url"
	"testing"
)

func TestBrandHistoricalNameSearch(t *testing.T) {
	d, _ := candidateDocument(t)
	a := testApp(t)
	ids := map[string]string{}
	for _, raw := range d["brands"].([]any) {
		candidate := raw.(map[string]any)
		name := candidate["display_name"].(string)
		if name != "华润零售" && name != "Columbia" {
			continue
		}
		aliases := []string{}
		for _, alias := range candidate["aliases"].([]any) {
			aliases = append(aliases, alias.(string))
		}
		row := bmCreate(t, a, name, aliases...)
		ids[name] = row["brand_id"].(string)
	}
	for query, name := range map[string]string{"华润": "华润零售", "华润零售": "华润零售", "哥伦比亚": "Columbia", "Columbia": "Columbia"} {
		t.Run(query, func(t *testing.T) {
			got := mgRequest(t, a, "GET", "/admin/brands?q="+url.QueryEscape(query), "admin", "", nil, 200)
			items := got["items"].([]any)
			// 华润 matches display_name and aliases at once; it must still be one row.
			if len(items) != 1 || items[0].(map[string]any)["brand_id"] != ids[name] {
				t.Fatal("name/alias did not resolve to exactly the same brand", query, got)
			}
		})
	}
}
