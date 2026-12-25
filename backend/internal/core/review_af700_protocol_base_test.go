//go:build baseplatform

package core

import (
	"encoding/json"
	"reflect"
	"testing"
	"time"
)

// Wire keys come from 70066dc functions/p4/portable_review.py _session.
// Every task, workbook digest and credential below is an isolated test fixture.
func af700Approve(t *testing.T, f releasedReviewFixture, task, proof string) {
	t.Helper()
	f.send(t, "POST", "/automation/my-review-session-grants", f.login, "", map[string]any{
		"brand_id": f.brand, "application_id": anfHcoToolkitApp, "task_id": task,
		"code_challenge": reviewProofDigest(proof),
	}, 200)
}

func af700Counts(t *testing.T, f releasedReviewFixture) []int64 {
	t.Helper()
	var counts []int64
	for _, table := range []string{"p4_review_session_grants", "resources", "executions", "audit_events", "idempotency_records"} {
		var count int64
		if err := f.a.DB.Table(table).Count(&count).Error; err != nil {
			t.Fatal(err)
		}
		counts = append(counts, count)
	}
	return counts
}

func TestScheduledCollectionRealSourceApprovalAndReplay(t *testing.T) {
	for _, brand := range []string{anfToolkitBrand, hcoToolkitBrand} {
		t.Run(brand, func(t *testing.T) {
			f := newReleasedReviewFixture(t, brand)
			proof := portableTestProof(t)
			// Advertising support must not itself select synthetic collection.
			body := map[string]any{"code_verifier": proof, "collection_source_protocol": "af-hco-synthetic-v1"}
			before := af700Counts(t, f)
			for range 2 {
				out := f.send(t, "POST", "/automation/review-session-grants/redeem", "", "", body, 404)
				if out["error"].(map[string]any)["code"] != "REVIEW_SESSION_NOT_APPROVED" {
					t.Fatal("unapproved polling was not a wait", out)
				}
			}
			if !reflect.DeepEqual(before, af700Counts(t, f)) {
				t.Fatal("unapproved polling wrote persistent state")
			}
			f.queue(t, "af700-real")
			af700Approve(t, f, "af700-real", proof)
			first := f.send(t, "POST", "/automation/review-session-grants/redeem", "", "", body, 200)
			if _, exists := first["collection_source"]; exists {
				t.Fatal("client protocol advertisement forged a synthetic source", first)
			}
			issued := af700Counts(t, f)
			for _, request := range []map[string]any{body, {"code_verifier": proof}} {
				replay := f.send(t, "POST", "/automation/review-session-grants/redeem", "", "", request, 200)
				if replay["resource_id"] != first["resource_id"] || replay["device_bearer"] != first["device_bearer"] || replay["collection_source"] != nil {
					t.Fatal("real-source replay changed identity or source")
				}
			}
			if !reflect.DeepEqual(issued, af700Counts(t, f)) {
				t.Fatal("replay allocated or audited another credential")
			}
			f.send(t, "GET", "/automation/resources/"+first["resource_id"].(string), "", first["device_bearer"].(string), nil, 200)
		})
	}
}

func TestScheduledCollectionSyntheticSourceRequiresExplicitProtocol(t *testing.T) {
	f := newReleasedReviewFixture(t, anfToolkitBrand)
	execution := f.queue(t, "af700-synthetic")
	row, ok := f.a.releasedReviewWorkspace(f.a.DB, f.brand, anfHcoToolkitApp, "af700-synthetic", "user")
	if !ok {
		t.Fatal("missing fixture workspace")
	}
	var summary, payload map[string]any
	if err := json.Unmarshal([]byte(row.Summary), &summary); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal([]byte(row.Payload), &payload); err != nil {
		t.Fatal(err)
	}
	sum := textHash("synthetic-af700-workbook")
	summary["standard_sha256"] = sum
	payload["task"].(map[string]any)["standard_sha256"] = sum
	row.Summary, row.Payload = workspaceJSON(mustJSON(summary)), workspaceJSON(mustJSON(payload))
	if err := f.a.DB.Save(&row).Error; err != nil {
		t.Fatal(err)
	}
	f.a.Config.PublicOrigin = reviewAcceptanceOrigin
	f.a.Config.HA = &HAConfig{DeploymentEnvironment: "sit"}
	var live HAContract
	if err := f.a.DB.Where("id = ?", "core").FirstOrCreate(&live, HAContract{ID: "core"}).Error; err != nil {
		t.Fatal(err)
	}
	f.a.Config.HA.SourceVersion = live.SourceVersion
	f.a.Config.ReviewAcceptanceTasks = []ReviewAcceptanceTask{{TaskID: "af700-synthetic", ExecutionID: execution, EmployeeID: "user", BrandID: f.brand, StandardSHA256: sum, ExpiresAt: now().Add(time.Hour)}}
	proof := portableTestProof(t)
	af700Approve(t, f, "af700-synthetic", proof)
	before := af700Counts(t, f)
	for _, request := range []map[string]any{{"code_verifier": proof}, {"code_verifier": proof, "collection_source_protocol": "wrong"}} {
		out := f.send(t, "POST", "/automation/review-session-grants/redeem", "", "", request, 409)
		if out["error"].(map[string]any)["code"] != "REVIEW_SOURCE_PROTOCOL_REQUIRED" {
			t.Fatal(out)
		}
	}
	if !reflect.DeepEqual(before, af700Counts(t, f)) {
		t.Fatal("protocol rejection wrote a source or credential")
	}
	body := map[string]any{"code_verifier": proof, "collection_source_protocol": "af-hco-synthetic-v1"}
	issued := f.send(t, "POST", "/automation/review-session-grants/redeem", "", "", body, 200)
	source, ok := issued["collection_source"].(map[string]any)
	if !ok || source["mode"] != reviewAcceptanceMode || source["standard_sha256"] != sum || source["execution_id"] != execution {
		t.Fatal("wrong issued source", source)
	}
	// A config change after issuance must not relabel a frozen synthetic source as real.
	f.a.Config.ReviewAcceptanceTasks = nil
	f.send(t, "POST", "/automation/review-session-grants/redeem", "", "", map[string]any{"code_verifier": proof}, 409)
	replay := f.send(t, "POST", "/automation/review-session-grants/redeem", "", "", body, 200)
	if !reflect.DeepEqual(replay["collection_source"], source) || replay["device_bearer"] != issued["device_bearer"] {
		t.Fatal("frozen source changed")
	}
}

func TestScheduledCollectionUnknownSourceFieldsCannotIssueCredentials(t *testing.T) {
	f := newReleasedReviewFixture(t, anfToolkitBrand)
	f.queue(t, "af700-unknown")
	proof := portableTestProof(t)
	af700Approve(t, f, "af700-unknown", proof)
	before := af700Counts(t, f)
	for _, field := range []string{"collection_source", "source_mode", "collection_source_protoco1"} {
		body := map[string]any{"code_verifier": proof, "collection_source_protocol": "af-hco-synthetic-v1", field: "SYNTHETIC"}
		f.send(t, "POST", "/automation/review-session-grants/redeem", "", "", body, 422)
	}
	if !reflect.DeepEqual(before, af700Counts(t, f)) {
		t.Fatal("unknown source fields allocated a credential")
	}
}
