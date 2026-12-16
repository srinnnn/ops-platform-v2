//go:build !baseplatform

package core

import (
	"strings"
	"testing"
	"time"
)

func checkExecutionAudit(t *testing.T, a *App, brand string, assignment map[string]any, want ...string) {
	t.Helper()
	events := mgRequest(t, a, "GET", "/audit-events?brand_id="+brand+"&application_id=daily", "admin", "", nil, 200)["items"].([]any)
	counts := map[string]int{}
	for _, item := range events {
		ev := item.(map[string]any)
		action := mapString(ev, "action")
		if !strings.HasPrefix(action, "automation.") {
			continue
		}
		d := ev["details"].(map[string]any)
		if ev["category"] != "MANAGEMENT" || ev["brand_id"] != brand || ev["application_id"] != "daily" || d["module_id"] != "P1" || d["employee_id"] != "admin" || d["execution_id"] != assignment["execution_id"] || d["task_id"] != assignment["task_id"] || d["execution_revision"] == nil {
			t.Fatalf("bad attribution %s", action)
		}
		for _, k := range []string{"payload_ref", "target_account_ref", "lease_id", "fencing_token", "resource_id", "result_ref", "idempotency_key", "stop_evidence_ref", "cleanup_evidence_ref"} {
			if _, found := d[k]; found {
				t.Fatalf("unexpected %s on %s", k, action)
			}
		}
		counts[action]++
	}
	for _, action := range want {
		if counts["automation."+action] != 1 {
			t.Fatal("missing or duplicated", action, counts)
		}
	}
	var global AuditEvent
	if err := a.DB.Where("action = ?", "automation.resource.register").Take(&global).Error; err != nil || global.ApplicationID != "" || global.BrandID != "" || global.Details["task_id"] != nil {
		t.Fatal("global registration acquired an owner", err)
	}
}

func TestAutomationAuditAttribution(t *testing.T) {
	a, brand, rid, assignment := armAssigned(t)
	eid := mapString(assignment, "execution_id")
	path := "/automation/executions/" + eid
	lease := map[string]any{"resource_id": rid, "resource_generation": 1, "lease_id": assignment["lease_id"], "fencing_token": assignment["fencing_token"], "expected_revision": 2, "idempotency_key": "renew"}
	for range 2 {
		mgRequest(t, a, "POST", path+"/lease-renewals", rid, "", lease, 200)
	}
	report := copyMap(assignment)
	report["message_type"], report["event_id"], report["event_revision"], report["status"] = "EXECUTION_REPORT", "reported", 1, "RUNNING"
	report["progress"], report["result_ref"], report["error_code"] = 1, nil, nil
	for range 2 {
		mgRequest(t, a, "POST", path+"/events", rid, "", report, 200)
	}
	cancel := map[string]any{"brand_id": brand, "expected_revision": 4, "reason_code": "USER_REQUEST", "idempotency_key": "cancel"}
	for range 2 {
		mgRequest(t, a, "POST", path+"/cancellations", "admin", "", cancel, 200)
	}
	lease["expected_revision"], lease["idempotency_key"] = 5, "close"
	lease["stop_evidence_ref"], lease["cleanup_evidence_ref"], lease["cleanup_state"] = "stop", "clean", "VERIFIED"
	mgRequest(t, a, "POST", path+"/closure-evidence", rid, "", lease, 200)
	checkExecutionAudit(t, a, brand, assignment, "execution.submit", "execution.claim", "lease.renew", "execution.event", "execution.cancel", "execution.closure")
	mgRequest(t, a, "GET", "/audit-events?application_id=daily", "user", "", nil, 403)
}

func TestAutomationAuditExpiredRecovery(t *testing.T) {
	a, brand, rid, assignment := armAssigned(t)
	eid := mapString(assignment, "execution_id")
	if err := a.DB.Model(&Execution{}).Where("id = ?", eid).Update("lease_expires_at", now().Add(-time.Minute)).Error; err != nil {
		t.Fatal(err)
	}
	mgRequest(t, a, "POST", "/automation/resources/"+rid+"/claims", rid, "", map[string]any{"resource_generation": 1, "expected_revision": 2, "idempotency_key": "claim"}, 503)
	a.RecoveryVerifier = &testRecoveryVerifier{ExecutionID: eid, Reference: "approved", State: "FAILED"}
	mgRequest(t, a, "POST", "/automation/executions/"+eid+"/reconciliations", "admin", "", map[string]any{"brand_id": brand, "expected_revision": 3, "verified_outcome_ref": "approved", "idempotency_key": "recover"}, 200)
	checkExecutionAudit(t, a, brand, assignment, "expiry", "execution.reconciled")
}
