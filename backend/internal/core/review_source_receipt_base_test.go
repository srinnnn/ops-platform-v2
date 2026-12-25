//go:build baseplatform

package core

import (
	"encoding/json"
	"reflect"
	"testing"
)

func TestReviewAcceptanceSourceReceiptProjectionAndFreeze(t *testing.T) {
	f := newReleasedReviewFixture(t, "11111111111111111111111111111111")
	eid := f.queue(t, "source-receipt")
	row, ok := f.a.releasedReviewWorkspace(f.a.DB, "11111111111111111111111111111111", "p4-paired-review", "source-receipt", "user")
	if !ok {
		t.Fatal("workspace missing")
	}
	sum := textHash("source-original")
	var summary, payload map[string]any
	_ = json.Unmarshal([]byte(row.Summary), &summary)
	_ = json.Unmarshal([]byte(row.Payload), &payload)
	summary["standard_sha256"] = sum
	payload["task"].(map[string]any)["standard_sha256"] = sum
	row.Summary, row.Payload = workspaceJSON(mustJSON(summary)), workspaceJSON(mustJSON(payload))
	if err := f.a.DB.Save(&row).Error; err != nil {
		t.Fatal(err)
	}
	g := reviewSessionGrant{EmployeeID: "user", BrandID: "11111111111111111111111111111111", ApplicationID: "p4-paired-review",
		TaskID: "source-receipt", ExecutionID: eid, ResourceID: "source-resource"}
	source := map[string]any{"mode": reviewAcceptanceMode, "dataset_id": reviewAcceptanceDataset, "standard_sha256": sum}
	if err := rememberReviewSourceReceipt(f.a.DB, g, source); err != nil {
		t.Fatal(err)
	}
	if err := rememberReviewSourceReceipt(f.a.DB, g, source); err != nil {
		t.Fatal("same proof not idempotent", err)
	}
	if err := rememberReviewSourceReceipt(f.a.DB, g, nil); err == nil {
		t.Fatal("issued synthetic source overwritten")
	}
	frozen, err := f.a.frozenReviewSource(f.a.DB, g)
	if err != nil || frozen["mode"] != reviewAcceptanceMode {
		t.Fatal(frozen, err)
	}
	if err := f.a.DB.Model(&Execution{}).Where("id = ?", eid).Update("resource_id", g.ResourceID).Error; err != nil {
		t.Fatal(err)
	}
	if err := f.a.DB.Create(&Resource{ID: g.ResourceID, Kind: "EMPLOYEE_AGENT", EmployeeID: "user", OwnerSubject: "user", Generation: 1, RuntimeVersion: "1.0.0"}).Error; err != nil {
		t.Fatal(err)
	}
	var binding serviceTaskBinding
	if err := f.a.DB.Take(&binding, "execution_id = ?", eid).Error; err != nil {
		t.Fatal(err)
	}
	scope := workspaceScope{service: binding.ServiceID, module: "P4", app: "p4-paired-review", brand: "11111111111111111111111111111111"}
	project := func(hash string, expected bool) {
		t.Helper()
		result := map[string]any{"standard_sha256": hash}
		device, err := reviewExecutionSource(f.a.DB, binding, row, scope)
		if err != nil {
			t.Fatal(err)
		}
		result["execution_source"] = device
		if err := projectReviewSourceMode(f.a.DB, result, binding, row, scope); err != nil {
			if !expected {
				if invalid, ok := err.(*APIError); ok && invalid.Code == "REVIEW_SESSION_SOURCE_UNCONFIRMED" && result["collection_source_mode"] == nil {
					return
				}
			}
			t.Fatal(err)
		}
		if (result["collection_source_mode"] == reviewAcceptanceMode) != expected {
			t.Fatal("wrong source projection", result)
		}
	}
	project(sum, true) // No current acceptance configuration is needed for history.
	query := "/me/review-collections/" + g.TaskID + "?brand_id=" + g.BrandID + "&application_id=" + g.ApplicationID
	public := f.send(t, "GET", query, f.login, "", nil, 200)
	if public["collection_source_mode"] != reviewAcceptanceMode {
		t.Fatal("public projection omitted source", public)
	}
	var saved IdempotencyRecord
	if err := f.a.DB.Take(&saved, "key_hash = ?", reviewSourceKey(g.ResourceID)).Error; err != nil {
		t.Fatal(err)
	}
	if err := f.a.DB.Model(&IdempotencyRecord{}).Where("key_hash = ?", saved.KeyHash).Update("response", "{}").Error; err != nil {
		t.Fatal(err)
	}
	f.send(t, "GET", query, f.login, "", nil, 404)
	list := f.send(t, "GET", "/me/review-collections?brand_id="+g.BrandID+"&application_id="+g.ApplicationID, f.login, "", nil, 200)
	if len(list["items"].([]any)) != 0 {
		t.Fatal("damaged source proof not isolated", list)
	}
	if err := f.a.DB.Model(&IdempotencyRecord{}).Where("key_hash = ?", saved.KeyHash).Update("response", saved.Response).Error; err != nil {
		t.Fatal(err)
	}
	project(textHash("changed-original"), false)
	if err := f.a.DB.Model(&Execution{}).Where("id = ?", eid).Update("resource_id", "other-resource").Error; err != nil {
		t.Fatal(err)
	}
	project(sum, false)
	if err := f.a.DB.Model(&Execution{}).Where("id = ?", eid).Update("resource_id", g.ResourceID).Error; err != nil {
		t.Fatal(err)
	}
	if err := f.a.DB.Model(&Resource{}).Where("id = ?", g.ResourceID).Update("employee_id", "other").Error; err != nil {
		t.Fatal(err)
	}
	project(sum, false)
	if err := f.a.DB.Model(&Resource{}).Where("id = ?", g.ResourceID).Update("employee_id", "user").Error; err != nil {
		t.Fatal(err)
	}
	// Frozen real sources cannot become synthetic when configuration changes.
	real := g
	real.ResourceID = "real-resource"
	if err := rememberReviewSourceReceipt(f.a.DB, real, nil); err != nil {
		t.Fatal(err)
	}
	if s, err := f.a.frozenReviewSource(f.a.DB, real); err != nil || s != nil {
		t.Fatal(s, err)
	}
	bad := g
	bad.EmployeeID = "other"
	if _, err := f.a.frozenReviewSource(f.a.DB, bad); err == nil {
		t.Fatal("source proof accepted wrong employee")
	}
	// A legacy record is never automatically classified or backfilled.
	if err := f.a.DB.Delete(&IdempotencyRecord{}, "key_hash = ?", reviewSourceKey(g.ResourceID)).Error; err != nil {
		t.Fatal(err)
	}
	project(sum, false)
	if _, err := f.a.frozenReviewSource(f.a.DB, g); err != nil {
		t.Fatal("unrelated legacy environment changed", err)
	}
	f.a.Config.PublicOrigin = setTestSITPortalOrigin(t)
	f.a.Config.HA = &HAConfig{DeploymentEnvironment: "sit"}
	if _, err := f.a.frozenReviewSource(f.a.DB, g); err == nil {
		t.Fatal("unknown legacy SIT source guessed")
	}
	g.ApplicationID = "p4-export-price-verification"
	if _, err := f.a.frozenReviewSource(f.a.DB, g); err != nil {
		t.Fatal("unrelated legacy application changed", err)
	}
}

func TestReviewSourceSITRealReceiptAndMissingHistory(t *testing.T) {
	f := newReleasedReviewFixture(t, "11111111111111111111111111111111")
	execution := f.queue(t, "real-receipt-history")
	// A grant approved before source tracking must not borrow a later approval.
	legacy := portableTestProof(t)
	scheduledSourceApprove(t, f, "real-receipt-history", legacy)
	f.a.Config.PublicOrigin = setTestSITPortalOrigin(t)
	f.a.Config.HA = &HAConfig{DeploymentEnvironment: "sit"}
	var live HAContract
	if err := f.a.DB.Where("id = ?", "core").FirstOrCreate(&live, HAContract{ID: "core"}).Error; err != nil {
		t.Fatal(err)
	}
	f.a.Config.HA.SourceVersion = live.SourceVersion
	proof := portableTestProof(t)
	scheduledSourceApprove(t, f, "real-receipt-history", proof)
	beforeLegacy := scheduledSourceCounts(t, f)
	f.send(t, "POST", "/automation/review-session-grants/redeem", "", "", map[string]any{"code_verifier": legacy}, 409)
	if !reflect.DeepEqual(beforeLegacy, scheduledSourceCounts(t, f)) {
		t.Fatal("legacy challenge borrowed a newer source approval")
	}
	var approval IdempotencyRecord
	if err := f.a.DB.Take(&approval, "key_hash = ?", reviewSourceKeyFor(reviewSourceApprovalScope, execution)).Error; err != nil {
		t.Fatal("approval did not persist its source reservation", err)
	}
	if err := f.a.DB.Delete(&approval).Error; err != nil {
		t.Fatal(err)
	}
	body := map[string]any{"code_verifier": proof}
	before := scheduledSourceCounts(t, f)
	f.send(t, "POST", "/automation/review-session-grants/redeem", "", "", body, 409)
	if !reflect.DeepEqual(before, scheduledSourceCounts(t, f)) {
		t.Fatal("missing approval history silently backfilled source")
	}
	if err := f.a.DB.Create(&approval).Error; err != nil {
		t.Fatal(err)
	}
	issued := f.send(t, "POST", "/automation/review-session-grants/redeem", "", "", body, 200)
	if issued["collection_source"] != nil {
		t.Fatal("real source was classified synthetic")
	}
	resource := issued["resource_id"].(string)
	saved, found, err := readReviewSourceReceipt(f.a.DB, resource)
	if err != nil || !found || saved.Mode != "" || saved.TaskID != "real-receipt-history" || saved.ExecutionID != execution || saved.ResourceID != resource || saved.EmployeeID != "user" {
		t.Fatal("real source receipt was not readable with exact issued identity", saved, found, err)
	}
	path := "/automation/resources/" + resource
	bearer := issued["device_bearer"].(string)
	f.send(t, "GET", path, "", bearer, nil, 200)
	var receipt IdempotencyRecord
	if err := f.a.DB.Take(&receipt, "key_hash = ?", reviewSourceKey(resource)).Error; err != nil {
		t.Fatal(err)
	}
	if err := f.a.DB.Delete(&receipt).Error; err != nil {
		t.Fatal(err)
	}
	before = scheduledSourceCounts(t, f)
	f.send(t, "GET", path, "", bearer, nil, 409)
	f.send(t, "POST", "/automation/review-session-grants/redeem", "", "", body, 409)
	if !reflect.DeepEqual(before, scheduledSourceCounts(t, f)) {
		t.Fatal("missing issued history silently regenerated source or credential")
	}
	if err := f.a.DB.Create(&receipt).Error; err != nil {
		t.Fatal(err)
	}
	f.send(t, "GET", path, "", bearer, nil, 200)
}
