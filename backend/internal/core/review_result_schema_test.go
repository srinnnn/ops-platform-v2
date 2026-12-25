package core

import (
	"bytes"
	"encoding/json"
	"os"
	"strings"
	"testing"
)

func resultFixture(t *testing.T) map[string]any {
	return resultFixtureFile(t, "public_review_result_v1.json")
}

func resultFixtureFile(t *testing.T, name string) map[string]any {
	t.Helper()
	encoded, err := os.ReadFile("testdata/" + name)
	if err != nil {
		t.Fatal(err)
	}
	producer, err := os.ReadFile("../../../functions/p4/tests/fixtures/" + name)
	if err == nil && !bytes.Equal(producer, encoded) {
		t.Fatal("producer/Core result fixture drift")
	}
	if err != nil && !os.IsNotExist(err) {
		t.Fatal(err)
	}
	return collectionSchemaValue(t, string(encoded))
}

func TestReviewResultVerifiedPassUsesActualProducerFacts(t *testing.T) {
	raw := resultFixtureFile(t, "public_review_result_pass_v1.json")
	if got := publicReviewResult(raw, true, "PASS"); got["source_state"] != "AVAILABLE" || got["outcome"] != "PASS" {
		t.Fatal(got)
	}
	sheet := raw["products"].(map[string]any)["sheets"].([]any)[0].(map[string]any)
	for _, key := range []string{"file_product_rows", "file_unique_count", "backend_record_count", "backend_unique_count", "matched_count", "file_duplicate_count", "backend_duplicate_count"} {
		sheet[key] = json.Number("0")
	}
	for _, key := range []string{"file_duplicates", "backend_duplicates"} {
		sheet[key] = map[string]any{"total": json.Number("0"), "items": []any{}, "truncated": false}
	}
	sheet["stage"] = nil
	if got := publicReviewResult(raw, true, "PASS"); got["source_state"] != "UNAVAILABLE" || got["outcome"] != "UNKNOWN" {
		t.Fatal(got)
	}
}

func TestReviewResultAcceptsActualProducerFixtureAndStripsPrivateData(t *testing.T) {
	raw := resultFixture(t)
	raw["raw_token"] = "private"
	raw["products"].(map[string]any)["merchant_payload"] = "private"
	sheet := raw["products"].(map[string]any)["sheets"].([]any)[0].(map[string]any)
	sheet["credentials"] = "private"
	out := publicReviewResult(raw, true, "FAIL")
	if out["source_state"] != "AVAILABLE" || out["outcome"] != "FAIL" {
		t.Fatal(out)
	}
	delete(out, "source_state")
	expected, _ := json.Marshal(resultFixture(t))
	actual, _ := json.Marshal(out)
	if !bytes.Equal(expected, actual) {
		t.Fatalf("producer/Core result drift: %s != %s", expected, actual)
	}
	if strings.Contains(string(actual), "private") {
		t.Fatal(string(actual))
	}
}

func TestReviewResultUnknownAndInvalidCannotProjectPass(t *testing.T) {
	for _, change := range []func(map[string]any){
		func(v map[string]any) { v["schema_version"] = true },
		func(v map[string]any) { v["outcome"] = "PASS" },
		func(v map[string]any) { delete(v, "complete") },
		func(v map[string]any) { v["products"].(map[string]any)["complete"] = false },
		func(v map[string]any) { v["labels"].(map[string]any)["conflicts_total"] = json.Number("0") },
		func(v map[string]any) { v["products"].(map[string]any)["sheets_total"] = json.Number("0") },
		func(v map[string]any) {
			s := v["products"].(map[string]any)["sheets"].([]any)[0].(map[string]any)
			s["matched_count"] = json.Number("100")
		},
		func(v map[string]any) {
			s := v["products"].(map[string]any)["sheets"].([]any)[0].(map[string]any)
			s["file_duplicates"].(map[string]any)["items"].([]any)[0].(map[string]any)["count"] = json.Number("1")
		},
		func(v map[string]any) {
			v["labels"].(map[string]any)["conflicts"].([]any)[0].(map[string]any)["overlap_start"] = "2026-12-07T01:00:00"
		},
		func(v map[string]any) {
			v["labels"].(map[string]any)["conflicts"].([]any)[0].(map[string]any)["activity_ids"] = []any{map[string]any{}, map[string]any{}}
		},
	} {
		raw := resultFixture(t)
		change(raw)
		got := publicReviewResult(raw, true, "FAIL")
		if got["source_state"] != "UNAVAILABLE" || got["outcome"] != "UNKNOWN" || len(got) != 2 {
			t.Fatal(got)
		}
	}
	if publicReviewResult(nil, false, "PASS")["outcome"] != "UNKNOWN" || publicReviewResult(nil, true, "PASS")["source_state"] != "UNAVAILABLE" {
		t.Fatal("absent is not empty success")
	}
	if publicReviewResult(resultFixture(t), true, "PASS")["source_state"] != "UNAVAILABLE" {
		t.Fatal("trusted conclusion mismatch")
	}
	raw := resultFixture(t)
	raw["complete"] = false
	raw["outcome"] = "UNKNOWN"
	labels := raw["labels"].(map[string]any)
	labels["status"] = "UNKNOWN"
	labels["complete"] = false
	labels["conflicts_total"] = nil
	got := publicReviewResult(raw, true, "UNKNOWN")
	if got["source_state"] != "AVAILABLE" || got["labels"].(map[string]any)["conflicts_total"] != nil {
		t.Fatal(got)
	}
}

func TestReviewResultAllFourReadsRetainScopeAndArchiveIndependence(t *testing.T) {
	a := reviewCollectionFixture(t)
	for _, brand := range []string{"11111111111111111111111111111111", "22222222222222222222222222222222"} {
		row := reviewCollectionRow(t, a, brand, "result-"+brand, "user")
		summary := collectionSchemaValue(t, string(row.Summary))
		summary["review_result"] = resultFixture(t)
		summary["review_outcome"] = "FAIL"
		summary["state"] = "ARCHIVE_PENDING"
		encoded, _ := json.Marshal(summary)
		if err := a.DB.Model(&row).Update("summary", string(encoded)).Error; err != nil {
			t.Fatal(err)
		}
		for _, admin := range []bool{false, true} {
			actor := "user"
			if admin {
				actor = "admin"
			}
			detail := mgRequest(t, a, "GET", reviewCollectionPath(admin, brand, row.TaskID), actor, "", nil, 200)
			if detail["review_outcome"] != "FAIL" || detail["state"] != "ARCHIVE_PENDING" || detail["review_result"].(map[string]any)["source_state"] != "AVAILABLE" {
				t.Fatal(detail)
			}
			items := mrItems(t, mgRequest(t, a, "GET", reviewCollectionPath(admin, brand, ""), actor, "", nil, 200))
			if len(items) != 1 || items[0]["review_result"].(map[string]any)["outcome"] != "FAIL" {
				t.Fatal(items)
			}
		}
		summary["review_result"] = nil
		summary["review_outcome"] = "PASS"
		encoded, _ = json.Marshal(summary)
		if err := a.DB.Model(&row).Update("summary", string(encoded)).Error; err != nil {
			t.Fatal(err)
		}
		detail := mgRequest(t, a, "GET", reviewCollectionPath(false, brand, row.TaskID), "user", "", nil, 200)
		if detail["review_outcome"] != "UNKNOWN" || detail["review_result"].(map[string]any)["source_state"] != "UNAVAILABLE" {
			t.Fatal(detail)
		}
	}
}
