package core

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/url"
	"os"
	"strings"
	"testing"
)

func TestOwnerReviewCollectionAcceptsP4ProducerFixtures(t *testing.T) {
	for _, name := range []string{"public_collection_v1.json", "public_collection_details_v1.json"} {
		encoded, err := os.ReadFile("testdata/" + name)
		if err != nil {
			t.Fatal(err)
		}
		// Company Core is built independently; keep its fixture self-contained.
		// In the monorepo also verify exact producer provenance, never silently drift.
		producer, err := os.ReadFile("../../../functions/p4/tests/fixtures/" + name)
		if err == nil && !bytes.Equal(producer, encoded) {
			t.Fatal("P4 producer/Core fixture drift: " + name)
		}
		if err != nil && !os.IsNotExist(err) {
			t.Fatal(err)
		}
		facts := collectionSchemaValue(t, string(encoded))
		actual := publicReviewCollection(facts, true)
		if actual["source_state"] != "AVAILABLE" {
			t.Fatal(actual)
		}
		delete(actual, "source_state")
		want, _ := json.Marshal(facts)
		got, _ := json.Marshal(actual)
		if string(want) != string(got) {
			t.Fatalf("producer/Core drift: %s != %s", want, got)
		}
	}
}

const collectionSchemaFixture = `{"schema_version":1,"state":"RUNNING","phase":"PRODUCTS","updated_at":"2026-12-07T00:05:00+08:00","started_at":"2026-12-06T23:59:00+08:00","finished_at":null,"source":"DATA_QUERY","error_code":null,"products":{"records":200,"total":350,"pages":2,"complete":false},"activities":{"records":0,"total":null,"details_read":0,"details_total":null,"complete":false}}`

func collectionSchemaValue(t *testing.T, text string) map[string]any {
	t.Helper()
	var value map[string]any
	decoder := json.NewDecoder(bytes.NewBufferString(text))
	decoder.UseNumber()
	if err := decoder.Decode(&value); err != nil {
		t.Fatal(err)
	}
	return value
}

func TestOwnerReviewCollectionFactsRetainUnknownAndStripPrivateData(t *testing.T) {
	value := collectionSchemaValue(t, collectionSchemaFixture)
	value["browser_url"] = "synthetic-private-url"
	value["products"].(map[string]any)["credentials"] = "synthetic-secret"
	out := publicReviewCollection(value, true)
	if out["source_state"] != "AVAILABLE" || out["state"] != "RUNNING" {
		t.Fatal(out)
	}
	activity := out["activities"].(map[string]any)
	if activity["records"] != int64(0) || activity["total"] != nil || activity["details_total"] != nil || activity["complete"] != false {
		t.Fatal(activity)
	}
	encoded, _ := json.Marshal(out)
	for _, forbidden := range []string{"credentials", "browser_url", "synthetic-secret"} {
		if strings.Contains(string(encoded), forbidden) {
			t.Fatal(string(encoded))
		}
	}
	if publicReviewCollection(nil, false)["source_state"] != "NOT_CONNECTED" || publicReviewCollection(nil, true)["source_state"] != "UNAVAILABLE" {
		t.Fatal("missing and invalid must remain distinct")
	}
}

func TestOwnerReviewCollectionDetailsFailedPreservesUnknownAndRejectsContradictions(t *testing.T) {
	for _, tc := range []struct {
		name     string
		failed   any
		total    any
		read     any
		complete bool
		valid    bool
	}{
		{"unknown", nil, nil, nil, false, true},
		{"measured-zero", json.Number("0"), json.Number("2"), json.Number("2"), true, true},
		{"failed-one", json.Number("1"), json.Number("3"), json.Number("2"), false, true},
		{"unknown-denominator", json.Number("1"), nil, nil, false, true},
		{"legacy-complete-unknown", nil, json.Number("2"), json.Number("2"), true, true},
		{"negative", json.Number("-1"), nil, nil, false, false},
		{"fraction", json.Number("0.5"), nil, nil, false, false},
		{"unsafe", json.Number("9007199254740992"), nil, nil, false, false},
		{"string", "1", nil, nil, false, false},
		{"over-total", json.Number("3"), json.Number("2"), nil, false, false},
		{"sum-over-total", json.Number("1"), json.Number("2"), json.Number("2"), false, false},
		{"complete-with-failure", json.Number("1"), nil, nil, true, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			value := collectionSchemaValue(t, collectionSchemaFixture)
			activity := value["activities"].(map[string]any)
			activity["details_failed"], activity["details_total"], activity["details_read"], activity["complete"] = tc.failed, tc.total, tc.read, tc.complete
			got := publicReviewCollection(value, true)
			if !tc.valid {
				if got["source_state"] != "UNAVAILABLE" || len(got) != 2 {
					t.Fatal(got)
				}
				return
			}
			if got["source_state"] != "AVAILABLE" {
				t.Fatal(got)
			}
			failed := got["activities"].(map[string]any)["details_failed"]
			if tc.failed == nil && failed != nil || tc.failed != nil && fmt.Sprint(failed) != fmt.Sprint(tc.failed) {
				t.Fatal("failure measurement changed", got)
			}
		})
	}
	legacy := publicReviewCollection(collectionSchemaValue(t, collectionSchemaFixture), true)
	if _, present := legacy["activities"].(map[string]any)["details_failed"]; present {
		t.Fatal("legacy measurement must not be invented", legacy)
	}
}

func TestOwnerReviewCollectionFactsRejectUnversionedOrMalformedFacts(t *testing.T) {
	for _, change := range []func(map[string]any){
		func(v map[string]any) { v["schema_version"] = json.Number("2") },
		func(v map[string]any) { delete(v, "finished_at") },
		func(v map[string]any) { v["updated_at"] = "2026-12-07T00:05:00" },
		func(v map[string]any) { v["updated_at"] = "2026-02-30T00:00:00Z" },
		func(v map[string]any) { v["state"] = "SUCCESS" },
		func(v map[string]any) { v["error_code"] = "private runtime error" },
		func(v map[string]any) { v["products"].(map[string]any)["records"] = json.Number("1.5") },
		func(v map[string]any) { v["products"].(map[string]any)["records"] = json.Number("-1") },
		func(v map[string]any) { v["products"].(map[string]any)["total"] = json.Number("9007199254740992") },
		func(v map[string]any) { v["activities"].(map[string]any)["complete"] = "true" },
		func(v map[string]any) { delete(v["activities"].(map[string]any), "details_total") },
	} {
		v := collectionSchemaValue(t, collectionSchemaFixture)
		change(v)
		if got := publicReviewCollection(v, true); got["source_state"] != "UNAVAILABLE" || got["state"] != "UNKNOWN" || len(got) != 2 {
			t.Fatal(got)
		}
	}
}

func TestOwnerReviewCollectionDateStateFiltersBeforePaginationAndBindCursor(t *testing.T) {
	a := reviewCollectionFixture(t)
	for _, task := range []string{"first", "second", "outside", "unknown-date"} {
		row := reviewCollectionRow(t, a, "11111111111111111111111111111111", task, "user")
		stored := collectionSchemaValue(t, string(row.Summary))
		facts := collectionSchemaValue(t, collectionSchemaFixture)
		if task == "outside" {
			facts["updated_at"] = "2026-12-07T16:00:00Z" // Shanghai December 8.
		}
		if task == "unknown-date" {
			delete(stored, "collection")
		} else {
			stored["collection"] = facts
		}
		encoded, _ := json.Marshal(stored)
		if err := a.DB.Model(&serviceTaskWorkspace{}).Where("task_key = ?", row.TaskKey).Update("summary", string(encoded)).Error; err != nil {
			t.Fatal(err)
		}
	}
	path := reviewCollectionPath(false, "11111111111111111111111111111111", "") + "&limit=1&from=2026-12-07&to=2026-12-07&state=RUNNING"
	one := mgRequest(t, a, "GET", path, "user", "", nil, 200)
	if items := mrItems(t, one); len(items) != 1 || items[0]["task_id"] != "second" {
		t.Fatal(one)
	}
	cursor := url.QueryEscape(one["next_cursor"].(string))
	mgRequest(t, a, "GET", strings.Replace(path, "state=RUNNING", "state=FAILED", 1)+"&cursor="+cursor, "user", "", nil, 422)
	two := mgRequest(t, a, "GET", path+"&cursor="+cursor, "user", "", nil, 200)
	if items := mrItems(t, two); len(items) != 1 || items[0]["task_id"] != "first" || two["next_cursor"] != nil {
		t.Fatal(two)
	}
	for _, bad := range []string{"&from=2026-02-30&to=2026-12-07", "&from=2026-12-08&to=2026-12-07", "&to=2026-12-07"} {
		mgRequest(t, a, "GET", reviewCollectionPath(false, "11111111111111111111111111111111", "")+bad, "user", "", nil, 422)
	}
	mgRequest(t, a, "GET", reviewCollectionPath(false, "11111111111111111111111111111111", "first")+"&state=RUNNING", "user", "", nil, 422)
}
