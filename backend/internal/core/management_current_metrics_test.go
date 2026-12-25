package core

import (
	"encoding/json"
	"net/http/httptest"
	"testing"
	"time"
)

func currentMetricsRead(t *testing.T, a *App, path, actor, header, value string, want int) map[string]any {
	t.Helper()
	r := httptest.NewRequest("GET", "/api/core/v1"+path, nil)
	r.Header.Set("X-Synthetic-Identity", actor)
	if header != "" {
		r.Header.Set(header, value)
	}
	w := httptest.NewRecorder()
	a.ServeHTTP(w, r)
	if w.Code != want {
		t.Fatalf("%s: %d %s", path, w.Code, w.Body.String())
	}
	var out map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	return out
}

func TestCurrentAuthorizedEmployeesUsesFullExplicitChain(t *testing.T) {
	for _, mode := range []string{"valid", "duplicate", "role", "employee_off", "brand_off", "app_off", "opening_off", "brand_unconfirmed", "module_unconfirmed", "old_epoch", "nil_start", "future", "expired", "role_wrong_app"} {
		t.Run(mode, func(t *testing.T) {
			a := testApp(t)
			brand := mgSeed(t, a)
			grant := mgAllow(t, a, brand, 1, nil, []string{"view"})
			want := int64(0)
			switch mode {
			case "valid":
				want = 1
			case "duplicate":
				mgAllow(t, a, brand, 2, nil, []string{"view"})
				want = 1
			case "role", "role_wrong_app":
				app := "daily"
				if mode == "role_wrong_app" {
					app = "other"
				} else {
					want = 1
				}
				role := Role{ID: "metrics-role", Permissions: []Permission{{ModuleID: "P1", ApplicationID: app, Action: "view"}}}
				if err := a.DB.Create(&role).Error; err != nil {
					t.Fatal(err)
				}
				if err := a.DB.Model(&Grant{}).Where("id = ?", grant["grant_id"]).Updates(map[string]any{"actions": "[]", "role_id": role.ID}).Error; err != nil {
					t.Fatal(err)
				}
			case "employee_off":
				a.DB.Model(&Employee{}).Where("id = ?", "user").Update("status", "INACTIVE")
			case "brand_off":
				a.DB.Model(&Brand{}).Where("id = ?", brand).Update("status", "INACTIVE")
			case "app_off":
				a.DB.Model(&Application{}).Where("id = ?", "daily").Update("active", false)
			case "opening_off":
				a.DB.Model(&BrandApplication{}).Where("brand_id = ?", brand).Update("active", false)
			case "brand_unconfirmed":
				a.DB.Model(&BrandMembership{}).Where("brand_id = ?", brand).Update("confirmed", false)
			case "module_unconfirmed":
				a.DB.Model(&ModuleMembership{}).Where("brand_id = ?", brand).Update("confirmed", false)
			case "old_epoch":
				a.DB.Model(&Brand{}).Where("id = ?", brand).Update("epoch", 2)
			case "nil_start":
				a.DB.Model(&Grant{}).Where("id = ?", grant["grant_id"]).Update("starts_at", nil)
			case "future":
				a.DB.Model(&Grant{}).Where("id = ?", grant["grant_id"]).Update("starts_at", now().Add(time.Hour))
			case "expired":
				a.DB.Model(&Grant{}).Where("id = ?", grant["grant_id"]).Update("expires_at", now().Add(-time.Second))
			}
			snapshot, err := currentAuthorizedEmployees(a.DB)
			if err != nil || snapshot.Count != want || snapshot.AsOf.IsZero() {
				t.Fatalf("%s: %+v %v", mode, snapshot, err)
			}
		})
	}
}

func TestCurrentEmployeeMetricsExplicitRequestAndPermission(t *testing.T) {
	a := testApp(t)
	legacy := currentMetricsRead(t, a, "/employees", "admin", "", "", 200)
	if legacy["authorization_snapshot"] != nil {
		t.Fatal(legacy)
	}
	out := currentMetricsRead(t, a, "/employees", "admin", "X-Ops-Employee-Metrics", "authorization", 200)
	snapshot := out["authorization_snapshot"].(map[string]any)
	if snapshot["authorized_employee_count"] != float64(0) || snapshot["state"] != "AVAILABLE" || snapshot["as_of"] == nil {
		t.Fatal(out)
	}
	currentMetricsRead(t, a, "/employees", "user", "X-Ops-Employee-Metrics", "authorization", 403)
}

func TestCurrentUnknownOperationsIsCurrentNotHistoricalOrGuessedScope(t *testing.T) {
	a := auditDashboardTestApp(t, false)
	a.Config.OperationReceipts = true
	for i, state := range []string{receiptUnknown, receiptUnknown, receiptPending, receiptCommitted, receiptNotApplied} {
		owner := "admin"
		if i == 1 {
			owner = "user"
		}
		row := OperationReceipt{OperationIDHash: textHash(state + owner), EmployeeID: owner, State: state, CreatedAt: now().Add(-time.Hour), UpdatedAt: now()}
		if err := a.DB.Create(&row).Error; err != nil {
			t.Fatal(err)
		}
	}
	path := "/statistics/audit-summary?date=2020-01-01"
	out := currentMetricsRead(t, a, path, "admin", "X-Ops-Audit-Metrics", "management", 200)
	s := out["unknown_operations"].(map[string]any)
	if s["count"] != float64(2) || s["time_basis"] != "CURRENT" || s["state"] != "AVAILABLE" || s["as_of"] == nil {
		t.Fatal(out)
	}
	if out["totals"].(map[string]any)["audit_event_count"] != float64(0) {
		t.Fatal(out)
	}
	out = currentMetricsRead(t, a, path+"&actor_id=user", "admin", "X-Ops-Audit-Metrics", "management", 200)
	if out["unknown_operations"].(map[string]any)["count"] != float64(1) {
		t.Fatal(out)
	}
	for _, filter := range []string{"&brand_id=brand", "&application_id=app"} {
		out = currentMetricsRead(t, a, path+filter, "admin", "X-Ops-Audit-Metrics", "management", 200)
		s = out["unknown_operations"].(map[string]any)
		if s["state"] != "UNATTRIBUTABLE" || s["count"] != nil {
			t.Fatal(out)
		}
	}
	if currentMetricsRead(t, a, path, "admin", "", "", 200)["unknown_operations"] != nil {
		t.Fatal("旧请求被隐式扩展")
	}
	a.Config.OperationReceipts = false
	out = currentMetricsRead(t, a, path, "admin", "X-Ops-Audit-Metrics", "management", 200)
	if out["unknown_operations"].(map[string]any)["state"] != "NOT_CONNECTED" {
		t.Fatal(out)
	}
}

func activityAudit(t *testing.T, a *App, id, task, action, state, actor string, at time.Time) {
	t.Helper()
	row := AuditEvent{ID: id, EventID: id, Source: "ops-core", Category: "MANAGEMENT", Status: "success", ActorID: actor, BrandID: "11111111111111111111111111111111",
		Action: action, Details: map[string]any{"execution_id": "ex-" + task, "state": state}, OccurredAt: at.UTC(), ReceivedAt: now()}
	if err := a.DB.Create(&row).Error; err != nil {
		t.Fatal(err)
	}
}

func TestCoreBusinessActivityUsesOperationTimeAndExcludesSyntheticAndNonBusiness(t *testing.T) {
	a := reviewCollectionFixture(t)
	today := now().In(auditShanghai)
	start := time.Date(today.Year(), today.Month(), today.Day(), 0, 0, 0, 0, auditShanghai)
	created := start.Add(-time.Hour)
	managementReviewFact(t, a, "11111111111111111111111111111111", "actual", "", "RUNNING", created, time.Time{})
	managementReviewFact(t, a, "11111111111111111111111111111111", "synthetic", "", "RUNNING", created, time.Time{})
	grant := reviewSessionGrant{EmployeeID: "user", BrandID: "11111111111111111111111111111111", ApplicationID: "p4-paired-review", TaskID: "synthetic", ExecutionID: "ex-synthetic"}
	proof := reviewSourceReceipt{Version: 1, EmployeeID: grant.EmployeeID, BrandID: grant.BrandID,
		ApplicationID: grant.ApplicationID, TaskID: grant.TaskID, ExecutionID: grant.ExecutionID,
		ResourceID: grant.ResourceID, Mode: reviewAcceptanceMode, DatasetID: reviewAcceptanceDataset, StandardSHA256: textHash("synthetic")}
	raw, _ := json.Marshal(proof)
	if err := a.DB.Create(&IdempotencyRecord{KeyHash: reviewSourceKeyFor(reviewSourceApprovalScope, grant.ExecutionID), RequestHash: digest(proof), Response: string(raw)}).Error; err != nil {
		t.Fatal(err)
	}
	activityAudit(t, a, "synthetic", "synthetic", "automation.execution.event", "RUNNING", "user", start)
	activityAudit(t, a, "login", "actual", "identity.login", "", "user", start)
	activityAudit(t, a, "management", "actual", "role.create", "", "user", start)
	activityAudit(t, a, "missing-state", "actual", "automation.execution.event", "", "user", start)
	activityAudit(t, a, "not-executed", "actual", "automation.execution.event", "CLAIMED", "user", start)
	activityAudit(t, a, "wrong-actor", "actual", "automation.execution.event", "RUNNING", "admin", start)
	activityAudit(t, a, "before", "actual", "automation.execution.event", "RUNNING", "user", start.Add(-time.Nanosecond))
	path := "/admin/employee-activity?from=" + start.Format(time.DateOnly) + "&to=" + start.Format(time.DateOnly)
	read := func() map[string]any {
		return currentMetricsRead(t, a, path, "admin", "X-Ops-Activity-Metrics", "business", 200)
	}
	if row := mrItems(t, read())[0]; row["active_employee_count"] != float64(0) || row["state"] != "PARTIAL" {
		t.Fatal(row)
	}
	activityAudit(t, a, "run", "actual", "automation.execution.event", "RUNNING", "user", start)
	activityAudit(t, a, "operation", "actual", "automation.execution.submit", "", "user", start.Add(time.Nanosecond))
	row := mrItems(t, read())[0]
	if row["active_employee_count"] != float64(1) || row["coverage"].(map[string]any)["missing_scope"] != true {
		t.Fatal(row)
	}
	other := currentMetricsRead(t, a, path+"&application_id=other", "admin", "X-Ops-Activity-Metrics", "business", 200)
	if row := mrItems(t, other)[0]; row["active_employee_count"] != nil || row["state"] != "NOT_CONNECTED" {
		t.Fatal(row)
	}
	currentMetricsRead(t, a, path, "user", "X-Ops-Activity-Metrics", "business", 403)
}
