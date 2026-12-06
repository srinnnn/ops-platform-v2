package core

import "testing"

func TestBusinessOutcomesReadContract(t *testing.T) {
	a := platformTaskFixture(t)
	const path = "/admin/business-outcomes?from=2025-01-01&to=2025-01-02"
	requestIDCall(t, a, "GET", path, "user", "test", nil, 403)
	requestIDCall(t, a, "GET", path, "", "test", nil, 401)
	for _, suffix := range []string{"&brand_id=", "&from=2025-01-01", "&application_id=x&application_id=y", "&module_id=P1"} {
		requestIDCall(t, a, "GET", path+suffix, "admin", "test", nil, 422)
	}
	requestIDCall(t, a, "GET", "/admin/business-outcomes?to=2025-02-30", "admin", "test", nil, 422)
	for _, brand := range []string{"", "b"} {
		url := path
		if brand != "" {
			url += "&brand_id=" + brand
		}
		_, v := requestIDCall(t, a, "GET", url, "admin", "test", nil, 200)
		if v["from"] != "2025-01-01" || v["to"] != "2025-01-02" || v["brand_id"] != brand {
			t.Fatal(v)
		}
		rows := v["domains"].([]any)
		if len(rows) != 4 {
			t.Fatal(rows)
		}
		for i, id := range []string{"P1", "P2", "P3", "P4"} {
			if rows[i].(map[string]any)["module_id"] != id {
				t.Fatal(rows)
			}
		}
		for _, v := range append(rows, v["totals"]) {
			row := v.(map[string]any)
			if row["state"] != "NOT_CONNECTED" {
				t.Fatal(row)
			}
			for _, k := range []string{"total", "completed", "pending", "failed", "unknown", "confirmed_terminal_count"} {
				if value, ok := row[k]; !ok || value != nil {
					t.Fatal(row)
				}
			}
		}
	}
}
