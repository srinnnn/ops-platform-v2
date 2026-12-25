//go:build baseplatform

package core

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

func TestChromeExportExportRejection(t *testing.T) {
	for _, reason := range []string{"INVENTORY_CHANGED", "CAPTURE_REJECTED"} {
		t.Run(reason, func(t *testing.T) {
			c := newChromeClient(t, newP4RegisteredFixture(t, "export"), false)
			proof := portableTestProof(t)
			c.poll(t, proof, "")
			in := c.createAt(t, "price_review", time.Time{}, now().Add(-time.Minute))
			c.send(t, "POST", startPath, c.login, "", in, 200)
			token, rid, assignment := c.claim(t, in, proof)
			events := "/automation/executions/" + in.ExecutionID + "/events"
			c.send(t, "POST", events, "", token, chromeExportEvent(assignment, "RUNNING", 1), 200)
			service := c.exportService(t, in.TaskID)
			closure := "/service-review-closures/" + in.TaskID
			readPath := "/automation/my-review-executions/" + in.TaskID + "?brand_id=" + in.BrandID + "&application_id=" + in.ApplicationID
			read := func() map[string]any { return c.send(t, "GET", readPath, c.login, "", nil, 200) }
			intent, snapshot, stop := textHash("frozen export"), textHash("original snapshot"), textHash("P4 verified rejection")
			receipt := map[string]any{"brand_id": c.brand, "application_id": c.app, "execution_id": in.ExecutionID, "resource_id": rid, "resource_generation": 1, "lease_id": assignment["lease_id"], "fencing_token": assignment["fencing_token"], "failure": exportRejectedCode, "proof_sha256": stop}
			write := func(state string, edit func(map[string]any), code int) {
				t.Helper()
				var row serviceTaskWorkspace
				if err := c.a.DB.Take(&row, "task_id = ?", in.TaskID).Error; err != nil {
					t.Fatal(err)
				}
				var payload, summary map[string]any
				if json.Unmarshal([]byte(row.Payload), &payload) != nil || json.Unmarshal([]byte(row.Summary), &summary) != nil {
					t.Fatal("invalid workspace")
				}
				raw := payload["task"].(map[string]any)
				raw["state"], summary["state"] = state, state
				raw["execution_id"], summary["execution_id"] = in.ExecutionID, in.ExecutionID
				edit(raw)
				c.send(t, "PUT", c.workspacePath()+"/"+in.TaskID, "", c.workspace, replaceWorkspaceRequest{ExpectedRevision: row.Revision, Payload: mustJSON(payload), Summary: mustJSON(summary)}, code)
			}
			freeze := func(raw map[string]any) {
				raw["_chrome_export_binding"] = chromeBinding{in.TaskID, c.binding.EmployeeID, in.ExecutionID, in.BrandID, in.ApplicationID, in.BindingID, in.Generation, rid, 1, mapString(assignment, "lease_id"), mapInt(assignment, "fencing_token")}
				raw["export_export_started"], raw["export_intent_sha256"], raw["export_inventory_sha256"] = true, intent, textHash("inventory")
				raw["export_snapshot_sha256"] = snapshot
				ids := []string{"9283"}
				raw["_chrome_export_baseline"] = map[string]any{"ids": ids, "sha256": digest([]any{intent, ids})}
				raw["export_submitted_after"] = now().Add(-30 * time.Second).Format(time.RFC3339Nano)
				raw["export_intent_registered_at"] = now().Add(-29 * time.Second).Format(time.RFC3339Nano)
			}
			after := textHash("same count, different items")
			if reason == "CAPTURE_REJECTED" {
				after = ""
			}
			evidence := map[string]any{"reason": reason, "intent_sha256": intent, "export_id": "9284", "export_sha256": textHash("original packet"), "after_sha256": after}
			record := func(raw map[string]any) {
				raw["failure_reason"], raw["_chrome_export_stop"], raw["_chrome_export_rejection"] = exportRejectedCode, stop, copyMap(evidence)
			}
			failure := chromeExportEvent(assignment, "FAILED", 2)
			failure["error_code"] = exportRejectedCode
			write("FAILED", func(raw map[string]any) { freeze(raw); record(raw) }, 409)
			write("RUNNING", freeze, 200)
			write("RUNNING", func(raw map[string]any) { delete(raw, "_chrome_export_baseline") }, 409)
			write("RUNNING", func(raw map[string]any) {
				ids := []string{"9001"}
				raw["_chrome_export_baseline"] = map[string]any{"ids": ids, "sha256": digest([]any{intent, ids})}
			}, 409)
			c.send(t, "POST", events, "", token, failure, 409)
			c.send(t, "POST", closure, "", service, receipt, 409)
			if reason == "CAPTURE_REJECTED" {
				write("FAILED", record, 409)
				write("RUNNING", func(raw map[string]any) { raw["_chrome_export_upload_started"] = true }, 200)
				write("FAILED", record, 409)
				p := map[string]any{"binding": textHash("processing"), "at": now().Format(time.RFC3339Nano)}
				write("RUNNING", func(raw map[string]any) { raw["_chrome_export_processing"] = p }, 200)
				write("FAILED", record, 409)
				p["rejected"], p["export_id"], p["export_sha256"] = true, evidence["export_id"], evidence["export_sha256"]
				write("FAILED", func(raw map[string]any) { raw["_chrome_export_processing"] = p; record(raw) }, 409)
				write("UNKNOWN", func(raw map[string]any) { raw["_chrome_export_processing"] = p }, 200)
				write("FAILED", func(raw map[string]any) {
					record(raw)
					raw["_chrome_export_processing"].(map[string]any)["rejected"] = false
				}, 409)
				write("FAILED", func(raw map[string]any) {
					record(raw)
					raw["_chrome_export_processing"].(map[string]any)["binding"] = textHash("another")
				}, 409)
			} else {
				write("FAILED", func(raw map[string]any) { record(raw); raw["_chrome_export_upload_started"] = true }, 409)
				write("FAILED", func(raw map[string]any) {
					record(raw)
					raw["_chrome_export_rejection"].(map[string]any)["after_sha256"] = snapshot
				}, 409)
			}
			for _, field := range []string{"reason", "intent_sha256", "export_id", "export_sha256", "after_sha256"} {
				write("FAILED", func(raw map[string]any) { record(raw); delete(raw["_chrome_export_rejection"].(map[string]any), field) }, 409)
			}
			for _, field := range []string{"export_snapshot_sha256", "export_intent_sha256", "no_export_proof", "export_not_sent_proof", "result", "result_receipt", "capture_sha256", "collection", "export_capture_binding", "timing"} {
				write("FAILED", func(raw map[string]any) { record(raw); raw[field] = textHash("unexpected") }, 409)
			}
			c.checkAccount(t, in.ExecutionID)
			write("FAILED", func(raw map[string]any) {
				record(raw)
				raw["_chrome_export_rejection"].(map[string]any)["export_id"] = "9283"
			}, 409)
			write("FAILED", record, 200)
			write("FAILED", record, 200)
			write("FAILED", func(raw map[string]any) {
				record(raw)
				raw["_chrome_export_rejection"].(map[string]any)["export_id"] = "9596"
			}, 409)
			archiveTestRequest(t, c.a, "PUT", "/service-file-uploads/"+newID(), service, strings.NewReader("late"), map[string]string{
				"Content-Type": "application/octet-stream", "Content-Disposition": "attachment; filename=" + exportResultFilename, "X-File-Role": "result", "X-File-SHA256": textHash("late"), "X-File-Size": "4"}, 409)
			wrong := copyMap(receipt)
			wrong["failure"] = "EXPORT_UNAVAILABLE"
			c.send(t, "POST", closure, "", service, wrong, 409)
			wrong["failure"], wrong["proof_sha256"] = exportRejectedCode, textHash("different proof")
			c.send(t, "POST", closure, "", service, wrong, 409)
			for range 2 {
				c.send(t, "POST", closure, "", service, receipt, 200)
			}
			c.checkAccount(t, in.ExecutionID)
			if read()["closure_state"] != nil {
				t.Fatal("stop alone did not release store")
			}
			wrong = copyMap(failure)
			wrong["error_code"] = "EXPORT_UNAVAILABLE"
			c.send(t, "POST", events, "", token, wrong, 409)
			for range 2 {
				out := c.send(t, "POST", events, "", token, failure, 200)
				if out["closure_state"] != "RECEIVED" || out["lease_current"] != false || out["dispatch_state"] != "FAILED" {
					t.Fatal("missing release receipt", out)
				}
			}
			c.checkAccount(t, "")
			history := read()
			if history["export_rejection_reason"] != reason || history["dispatch_state"] != "FAILED" || history["closure_state"] != "RECEIVED" || history["error_code"] != exportRejectedCode || history["result_ref"] != nil || history["result_sha256"] != nil {
				t.Fatal("wrong history", history)
			}
			c.assertExportTerminal(t, in, proof, "FAILED", exportRejectedCode)
			c.checkExportStatusConflicts(t, in, proof)
			if digest(history) != digest(read()) {
				t.Fatal("late read replaced failure history")
			}
		})
	}
}

func TestChromeExportBaselineCannotBeBackfilled(t *testing.T) {
	before := exportChromeTask{registeredPilotTask: registeredPilotTask{ExportConfirmed: true}}
	started := before
	started.Started, started.Intent, started.Snapshot = true, textHash("intent"), textHash("snapshot")
	baseline := func(ids []string) exportChromeTask {
		n := started
		n.Baseline = mustJSON(map[string]any{"ids": ids, "sha256": digest([]any{n.Intent, ids})})
		return n
	}
	empty := baseline([]string{})
	if !exportBaselineTransition(before, empty) || !exportBaselineTransition(empty, empty) || empty.baselineDigest("100") == "" {
		t.Fatal("verified empty list rejected")
	}
	if exportBaselineTransition(started, empty) || exportBaselineTransition(empty, started) || exportBaselineTransition(before, started) {
		t.Fatal("missing list accepted or backfilled")
	}
	for _, ids := range [][]string{nil, {"1", "1"}, {"0"}, {"0001"}, {"other"}} {
		if exportBaselineTransition(before, baseline(ids)) {
			t.Fatal("invalid baseline accepted", ids)
		}
	}
	bad := baseline([]string{"100"})
	if bad.baselineDigest("100") != "" {
		t.Fatal("previous export attributed to new task")
	}
	bad.Intent = textHash("different intent")
	if exportBaselineTransition(before, bad) {
		t.Fatal("wrong digest accepted")
	}
}
