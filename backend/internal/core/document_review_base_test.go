//go:build baseplatform

package core

import (
	"encoding/json"
	"testing"
	"time"
)

func TestTaskNotificationDocumentOutsideFiveBrandScope(t *testing.T) {
	f := newP4RegisteredFixture(t, "document")
	a := seedNotificationFixture(t, f.a)
	ex := Execution{BrandID: f.brand, SourceApplication: "ops-p4-review", Envelope: map[string]any{"application_id": f.app, "task_id": newID()}}
	if notificationReviewPair(f.brand, f.app) || reviewNotificationScope(ex) {
		t.Error("collector enrollment must not grant notification privileges")
	}
	q := "?brand_id=" + f.brand + "&application_id=" + f.app + "&q=target"
	f.send(t, "GET", "/me/task-notification-employees"+q, f.login, "", nil, 403)
	for _, input := range []taskNotificationInput{{IncludeResult: true}, {AdditionalRecipientIDs: []string{peerBinding}}} {
		if err := a.createReviewDeliveries(a.DB, ex, TaskNotificationRecipientBinding{ID: immediateNotificationRecipient, Kind: "person"}, input, &TaskNotification{}); err == nil {
			t.Fatal("Document must not create multi-recipient reminders or result subscriptions")
		}
	}
}

func TestDocumentOnlyEnrolledConfirmedImmediateTask(t *testing.T) {
	f := newP4RegisteredFixture(t, "document")
	history := Config{HistoricalReviewAccess: &HistoricalReviewAccessConfig{ServiceID: "historical", Scopes: []ReviewPilotScope{{f.brand, f.app}}}}
	if history.validateHistoricalReviewAccess() == nil {
		t.Fatal("Document cannot be enabled by historical configuration")
	}
	for _, change := range []string{"wrong-brand", "no-workspace", "no-closure"} {
		cfg, workload := f.a.Config, *f.a.Config.SharedWorkload
		cfg.SharedWorkload = &workload
		switch change {
		case "wrong-brand":
			workload.ReviewPilots = []ReviewPilotScope{{"33333333333333333333333333333333", f.app}}
			cfg.PortableReviewClosureScopes = workload.ReviewPilots
		case "no-workspace":
			workload.WorkspaceScopes = nil
		case "no-closure":
			cfg.PortableReviewClosureScopes = nil
		}
		if cfg.validateSharedWorkload() == nil {
			t.Fatal("invalid enrollment accepted", change)
		}
	}
	for _, change := range []string{"task", "operation", "shop", "producer", "tool", "missing-pilot"} {
		in := f.source(newID())
		if change == "task" {
			in = f.source("not-32-hex")
		}
		var payload, summary map[string]any
		if json.Unmarshal(in.Payload, &payload) != nil || json.Unmarshal(in.Summary, &summary) != nil {
			t.Fatal("invalid fixture")
		}
		switch change {
		case "operation", "shop", "tool":
			field := map[string]string{"operation": "operation", "shop": "shop_id", "tool": "tool"}[change]
			payload["task"].(map[string]any)[field] = "other"
			summary["identity"].(map[string]any)[field] = "other"
			summary[field] = "other"
		case "producer":
			summary["review_result"].(map[string]any)["producer"] = "CLIENT"
		case "missing-pilot":
			f.a.Config.SharedWorkload.ReviewPilots = nil
		}
		in.Payload, in.Summary = mustJSON(payload), mustJSON(summary)
		f.send(t, "POST", f.workspacePath(), "", f.workspace, in, 503)
		f.a.Config.SharedWorkload.ReviewPilots = f.a.Config.PortableReviewClosureScopes
	}
	var count int64
	if err := f.a.DB.Model(&serviceTaskWorkspace{}).Count(&count).Error; err != nil || count != 0 {
		t.Fatal("rejected task persisted")
	}
	task := newID()
	f.send(t, "POST", f.workspacePath(), "", f.workspace, f.source(task), 201)
	envelope := f.envelope(task)
	const dispatch = "/automation/my-review-executions"
	f.send(t, "POST", dispatch, f.login, "", envelope, 503)
	f.prepareOriginal(t, task)
	f.send(t, "POST", dispatch, f.login, "", envelope, 503)
	f.reserveDocument(t, task, envelope)
	for _, field := range []string{"issued_at", "target_account_ref", "task_type", "task_id", "brand_id", "application_id"} {
		bad := copyMap(envelope)
		bad[field] = newID()
		f.send(t, "POST", dispatch, f.login, "", bad, 503)
	}
	f.send(t, "POST", "/automation/my-review-schedules", f.login, "", map[string]any{"due_at": now().Add(time.Minute), "envelope": envelope}, 503)
	if err := f.a.DB.Model(&Execution{}).Count(&count).Error; err != nil || count != 0 {
		t.Fatal("denied request queued execution")
	}
}

func TestDocumentMonitoringVerifiedArchiveAndDistinctOutcomes(t *testing.T) {
	f := newP4RegisteredFixture(t, "document")
	admin := companyMonitorAdmin(t, f.a, "synthetic-csrf")
	s := workspaceScope{service: f.a.Config.SharedWorkload.ServiceID, module: "P4", app: f.app, brand: f.brand}
	stats := func() map[string]any { return f.send(t, "GET", reviewPath(s, "/summary"), admin, "", nil, 200) }
	f.send(t, "GET", reviewPath(s, "/summary"), f.login, "", nil, 403)
	if stats()["source_state"] != "NO_DATA" {
		t.Fatal("expected connected empty scope")
	}
	for _, outcome := range []string{"PASS", "FAIL", "INCOMPLETE", "UNKNOWN"} {
		task := newID()
		f.send(t, "POST", f.workspacePath(), "", f.workspace, f.source(task), 201)
		if outcome == "UNKNOWN" {
			continue
		}
		f.prepareOriginal(t, task)
		envelope := f.envelope(task)
		f.reserveDocument(t, task, envelope)
		eid := f.send(t, "POST", "/automation/my-review-executions", f.login, "", envelope, 202)["execution_id"].(string)
		employeePath := "/automation/my-review-executions/" + task + "?brand_id=" + f.brand + "&application_id=" + f.app
		checkPending := func(state string) {
			t.Helper()
			detail := f.send(t, "GET", reviewPath(s, "/"+task), admin, "", nil, 200)
			if detail["outcome"] != "UNKNOWN" || detail["review_result"] != nil || detail["state"] != state {
				t.Fatal("unverified conclusion", detail)
			}
			if stats()["outcomes"].(map[string]any)[outcome] != float64(0) {
				t.Fatal("pending conclusion counted")
			}
		}
		checkPending("QUEUED")
		device, resource, assignment := f.claimReview(t, task, eid)
		output := f.finishWithServiceReceipt(t, task, eid, resource, device, assignment)
		checkPending("ARCHIVE_PENDING")
		if receipt := f.send(t, "GET", employeePath, f.login, "", nil, 200); receipt["closure_state"] != nil {
			t.Fatal("closure exposed before archive verification")
		}
		var row serviceTaskWorkspace
		if err := f.a.DB.Take(&row, "task_id = ?", task).Error; err != nil {
			t.Fatal(err)
		}
		var payload, summary map[string]any
		if json.Unmarshal([]byte(row.Payload), &payload) != nil || json.Unmarshal([]byte(row.Summary), &summary) != nil {
			t.Fatal("invalid fixture")
		}
		result := reviewFixture(task, s)
		result.ReviewResult.Outcome = outcome
		result.ReviewResult.ResultSHA256 = textHash("synthetic-business-result")
		result.ReviewResult.Complete = outcome == "PASS" // Include a confirmed mismatch with other incomplete rows.
		result.ReviewResult.StandardSHA256 = textHash(task)
		if !result.ReviewResult.Complete {
			result.State = "INCOMPLETE"
		}
		for _, part := range []map[string]any{summary, payload["task"].(map[string]any)} {
			part["execution_id"], part["state"], part["capture_sha256"] = eid, result.State, result.CaptureSHA256
			part["collection"], part["review_result"] = result.Collection, result.ReviewResult
			part["timing"], part["executionFinishedAt"] = result.Timing, result.ExecutionFinishedAt
		}
		archive := summary["file_archive"].(map[string]any)
		archive["state"] = "VERIFIED"
		archive["output"] = map[string]any{"state": "VERIFIED", "files": []any{output}}
		payload["archive"] = archive
		f.send(t, "PUT", f.workspacePath()+"/"+task, "", f.workspace, replaceWorkspaceRequest{ExpectedRevision: row.Revision, Payload: mustJSON(payload), Summary: mustJSON(summary)}, 200)
		checkReceipt := func() {
			t.Helper()
			receipt := f.send(t, "GET", employeePath, f.login, "", nil, 200)
			if receipt["closure_state"] != "RECEIVED" || receipt["result_ref"] != task || receipt["result_sha256"] != result.ReviewResult.ResultSHA256 ||
				receipt["output_file_id"] != output["file_id"] || receipt["output_sha256"] != output["sha256"] {
				t.Fatal("missing closure facts", receipt)
			}
		}
		checkReceipt()
		if outcome == "PASS" {
			setExecution := func(state, closure string) {
				t.Helper()
				if err := f.a.DB.Model(&Execution{}).Where("id = ?", eid).Updates(map[string]any{"state": state, "closure_state": closure}).Error; err != nil {
					t.Fatal(err)
				}
			}
			for _, condition := range []struct{ state, closure, want string }{
				{"RUNNING", "", "RUNNING"}, {"OUTCOME_UNKNOWN", "", "UNKNOWN"}, {"FAILED", "", "FAILED"}, {"EXECUTION_COMPLETED", "", "UNKNOWN"},
			} {
				setExecution(condition.state, condition.closure)
				checkPending(condition.want)
			}
			setExecution("EXECUTION_COMPLETED", "RECEIVED")
			updateSummary := func() {
				t.Helper()
				if err := f.a.DB.Model(&serviceTaskWorkspace{}).Where("task_id = ?", task).Update("summary", string(mustJSON(summary))).Error; err != nil {
					t.Fatal(err)
				}
			}
			archive["state"] = "PENDING"
			updateSummary()
			checkPending("ARCHIVE_PENDING")
			archive["state"] = "VERIFIED"
			result.ReviewResult.ResultSHA256 = textHash("unrelated")
			updateSummary()
			checkPending("UNKNOWN")
			result.ReviewResult.ResultSHA256 = textHash("synthetic-business-result")
			updateSummary()
			binding := f.a.DB.Model(&serviceTaskBinding{}).Where("task_id = ?", task)
			if err := binding.Update("expires_at", now().Add(-time.Hour)).Error; err != nil {
				t.Fatal(err)
			}
			checkReceipt()
			f.send(t, "GET", employeePath, admin, "", nil, 404)
			setExecution("RUNNING", "")
			f.send(t, "GET", employeePath, f.login, "", nil, 403)
			setExecution("EXECUTION_COMPLETED", "RECEIVED")
			if err := binding.Update("revoked", true).Error; err != nil {
				t.Fatal(err)
			}
			f.send(t, "GET", employeePath, f.login, "", nil, 403)
			if err := binding.Update("revoked", false).Error; err != nil {
				t.Fatal(err)
			}
			checkReceipt()
		}
		item := f.send(t, "GET", reviewPath(s, "/"+task), admin, "", nil, 200)
		if item["outcome"] != outcome || item["file_archive"].(map[string]any)["state"] != "VERIFIED" || item["timing"].(map[string]any)["executionMs"] != float64(23) || item["payload"] != nil {
			t.Fatal(item)
		}
	}
	list := f.send(t, "GET", reviewPath(s, "")+"&limit=1", admin, "", nil, 200)
	if len(mrItems(t, list)) != 1 || list["next_cursor"] == nil {
		t.Fatal(list)
	}
	counts := stats()
	for key, want := range map[string]int{"total": 4, "result_count": 3, "collection_complete": 3, "archive_verified": 3, "exception_count": 2} {
		if counts[key] != float64(want) {
			t.Fatal(counts)
		}
	}
	for _, outcome := range []string{"PASS", "FAIL", "INCOMPLETE", "UNKNOWN"} {
		if counts["outcomes"].(map[string]any)[outcome] != float64(1) {
			t.Fatal(counts)
		}
	}
	f.a.Config.SharedWorkload.ReviewPilots = nil
	if result := stats(); result["source_state"] != "NOT_CONNECTED" || result["total"] != nil {
		t.Fatal(result)
	}
}

func TestRegisteredP4ReceiptChecksOriginalShopAndAccount(t *testing.T) {
	f := newP4RegisteredFixtureAt(t, "document", "first-shop")
	task := newID()
	f.send(t, "POST", f.workspacePath(), "", f.workspace, f.source(task), 201)
	f.prepareOriginal(t, task)
	request := f.envelope(task)
	f.reserveDocument(t, task, request)
	dispatch := "/automation/my-review-executions"
	exID := f.send(t, "POST", dispatch, f.login, "", request, 202)["execution_id"]
	path := dispatch + "/" + task + "?brand_id=" + f.brand + "&application_id=" + f.app
	if got := f.send(t, "GET", path, f.login, "", nil, 200); got["execution_id"] != exID {
		t.Fatal("original receipt lost")
	}
	cfg := f.a.Config.withReviewSnapshot()
	cfg.SharedWorkload.ReviewRegistrations[0].ShopID = "second-shop"
	app, err := NewApp(cfg, f.a.DB, f.a.Vault, f.a.Identity)
	if err != nil {
		t.Fatal(err)
	}
	other := f
	other.a = app
	t.Run("shop", func(t *testing.T) { other.send(t, "GET", path, f.login, "", nil, 403) })
	if err := f.a.DB.Model(&Execution{}).Where("id = ?", exID).Update("account_ref", digest([]string{f.brand, "second-shop"})).Error; err != nil {
		t.Fatal(err)
	}
	t.Run("account", func(t *testing.T) { f.send(t, "GET", path, f.login, "", nil, 403) })
}
