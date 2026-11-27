package core

import (
	"bytes"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"gorm.io/gorm"
)

func TestAutomationLeaseQueryFailureKeepsDependencyClassification(t *testing.T) {
	for _, test := range []struct {
		name, model, missingCode string
		query, missingStatus     int
	}{
		{"claim-execution", "Execution", "LEASE_CONFLICT", 2, 409},
		{"claim-account", "AccountLock", "LEASE_CONFLICT", 1, 409},
		{"renew-execution", "Execution", "RESOURCE_NOT_FOUND", 1, 404},
		{"report-execution", "Execution", "RESOURCE_NOT_FOUND", 1, 404},
		{"enroll-employee", "Employee", "EMPLOYEE_BINDING_REQUIRED", 2, 403},
	} {
		t.Run(test.name, func(t *testing.T) {
			for _, missing := range []bool{false, true} {
				mode := "database-fault"
				if missing {
					mode = "not-found"
				}
				t.Run(mode, func(t *testing.T) {
					app, _, resource, assignment := armAssigned(t)
					execution := assignment["execution_id"].(string)
					path, actor := "/automation/resources/"+resource+"/claims", resource
					body := map[string]any{"resource_generation": 1, "expected_revision": 2, "idempotency_key": "claim"}
					switch test.name {
					case "renew-execution":
						path = "/automation/executions/" + execution + "/lease-renewals"
						body = map[string]any{"resource_id": resource, "resource_generation": 1, "lease_id": assignment["lease_id"],
							"fencing_token": assignment["fencing_token"], "expected_revision": 2, "idempotency_key": "renew"}
					case "report-execution":
						path = "/automation/executions/" + execution + "/events"
						body = copyMap(assignment)
						body["message_type"], body["event_id"], body["event_revision"] = "EXECUTION_REPORT", "synthetic-event", 1
						body["status"], body["progress"], body["result_ref"], body["error_code"] = "RUNNING", 1, nil, nil
					case "enroll-employee":
						path, actor = "/automation/resources", "service"
						app.RuntimePolicy.(*SyntheticRuntimePolicy).Enrollments["agent-approval"] = Enrollment{Subject: actor, EmployeeID: "admin", Kind: "EMPLOYEE_AGENT", Version: "1.0.0", Capabilities: []string{"report"}}
						body = map[string]any{"enrollment_approval_ref": "agent-approval", "resource_kind": "EMPLOYEE_AGENT", "runtime_version": "1.0.0",
							"capabilities": []string{"report"}, "idempotency_key": "agent-enrollment"}
					}
					table := app.DB.NamingStrategy.TableName(test.model)
					queries := 0
					if err := app.DB.Callback().Query().Before("gorm:query").Register("test:lease_lookup_failure", func(tx *gorm.DB) {
						if tx.Statement.Table != table {
							return
						}
						queries++
						if queries != test.query {
							return
						}
						if missing {
							tx.AddError(gorm.ErrRecordNotFound)
						} else {
							tx.AddError(errors.New("synthetic-private-driver-detail"))
						}
					}); err != nil {
						t.Fatal(err)
					}
					req := httptest.NewRequest(http.MethodPost, "/api/core/v1"+path, bytes.NewReader(mustJSON(body)))
					req.Header.Set("X-Synthetic-Identity", actor)
					response := httptest.NewRecorder()
					app.ServeHTTP(response, req)
					if queries != test.query {
						t.Fatalf("expected %d %s lookups, got %d", test.query, table, queries)
					}
					status, code := http.StatusServiceUnavailable, "DEPENDENCY_UNAVAILABLE"
					if missing {
						status, code = test.missingStatus, test.missingCode
					}
					if response.Code != status {
						t.Fatalf("got %d, want %d: %s", response.Code, status, response.Body)
					}
					assertAuthError(t, response, code)
				})
			}
		})
	}
}

func TestAutomationManagementLookupClassifiesMissingDeniedAndFault(t *testing.T) {
	for _, endpoint := range []struct {
		name, method, model, suffix string
	}{
		{"resource-get", http.MethodGet, "Resource", ""},
		{"resource-revoke", http.MethodPost, "Resource", "/revocations"},
		{"execution-get", http.MethodGet, "Execution", ""},
		{"execution-evidence", http.MethodGet, "Execution", "/coordination-evidence"},
		{"execution-cancel", http.MethodPost, "Execution", "/cancellations"},
		{"execution-recover", http.MethodPost, "Execution", "/reconciliations"},
	} {
		t.Run(endpoint.name, func(t *testing.T) {
			app, brand, resource, assignment := armAssigned(t)
			execution := assignment["execution_id"].(string)
			prefix, id := "/automation/executions/", execution
			if endpoint.model == "Resource" {
				prefix, id = "/automation/resources/", resource
			}
			var body map[string]any
			switch endpoint.name {
			case "resource-revoke":
				body = map[string]any{"expected_revision": 3, "reason_code": "security", "idempotency_key": "revoke"}
			case "execution-cancel":
				body = map[string]any{"brand_id": brand, "expected_revision": 2, "reason_code": "requested", "idempotency_key": "cancel"}
			case "execution-recover":
				body = map[string]any{"brand_id": brand, "expected_revision": 2, "verified_outcome_ref": "approved", "idempotency_key": "recovery"}
			}
			check := func(t *testing.T, target, actor string, status int, code string) {
				t.Helper()
				path := "/api/core/v1" + prefix + target + endpoint.suffix + "?brand_id=" + brand
				req := httptest.NewRequest(endpoint.method, path, bytes.NewReader(mustJSON(body)))
				req.Header.Set("X-Synthetic-Identity", actor)
				response := httptest.NewRecorder()
				app.ServeHTTP(response, req)
				if response.Code != status {
					t.Fatalf("got %d, want %d: %s", response.Code, status, response.Body)
				}
				assertAuthError(t, response, code)
			}
			t.Run("not-found", func(t *testing.T) {
				check(t, newID(), "admin", http.StatusNotFound, "RESOURCE_NOT_FOUND")
			})
			t.Run("permission-denied", func(t *testing.T) {
				check(t, id, "user", http.StatusForbidden, "PERMISSION_DENIED")
			})
			t.Run("database-fault", func(t *testing.T) {
				const callback = "test:automation_management_lookup_fault"
				table := app.DB.NamingStrategy.TableName(endpoint.model)
				hits := 0
				if err := app.DB.Callback().Query().Before("gorm:query").Register(callback, func(tx *gorm.DB) {
					if tx.Statement.Table == table {
						hits++
						tx.AddError(errors.New("synthetic-private-driver-detail"))
					}
				}); err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() {
					if err := app.DB.Callback().Query().Remove(callback); err != nil {
						t.Error(err)
					}
				})
				check(t, id, "admin", http.StatusServiceUnavailable, "DEPENDENCY_UNAVAILABLE")
				if hits != 1 {
					t.Fatalf("expected one failing %s lookup, got %d", table, hits)
				}
			})
		})
	}
}

func TestAutomationResourceReadConcealsOtherResource(t *testing.T) {
	app, _, resource, _ := armAssigned(t)
	other := armReady(t, app)
	req := httptest.NewRequest(http.MethodGet, "/api/core/v1/automation/resources/"+resource, nil)
	req.Header.Set("X-Synthetic-Identity", other)
	response := httptest.NewRecorder()
	app.ServeHTTP(response, req)
	if response.Code != http.StatusNotFound {
		t.Fatalf("got %d, want 404: %s", response.Code, response.Body)
	}
	assertAuthError(t, response, "RESOURCE_NOT_FOUND")
}

func TestAutomationExpiredLeaseReconciliationRollsBackOnResourceLookupFault(t *testing.T) {
	app, brand, resource, assignment := armAssigned(t)
	execution := assignment["execution_id"].(string)
	if err := app.DB.Model(&Execution{}).Where("id = ?", execution).Update("lease_expires_at", now().Add(-time.Second)).Error; err != nil {
		t.Fatal(err)
	}
	older := mgRequest(t, app, "POST", "/automation/executions", "service", "", armBody(brand, "older"), 202)["execution_id"].(string)
	// Include a queued execution eligible for this same reconciliation batch.
	if err := app.DB.Model(&Execution{}).Where("id = ?", older).Updates(map[string]any{
		"created_at": now().Add(-time.Minute), "expires_at": now().Add(-time.Second),
	}).Error; err != nil {
		t.Fatal(err)
	}
	const callback = "test:reconciliation_resource_lookup_failure"
	hits := 0
	table := app.DB.NamingStrategy.TableName("Resource")
	if err := app.DB.Callback().Query().Before("gorm:query").Register(callback, func(tx *gorm.DB) {
		if tx.Statement.Table == table && hits == 0 {
			hits++
			tx.AddError(errors.New("synthetic-private-driver-detail"))
		}
	}); err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodPost, "/api/core/v1/automation/reconciliations", bytes.NewReader(mustJSON(map[string]any{"limit": 100})))
	req.Header.Set("X-Synthetic-Identity", "admin")
	response := httptest.NewRecorder()
	app.ServeHTTP(response, req)
	if err := app.DB.Callback().Query().Remove(callback); err != nil {
		t.Fatal(err)
	}
	var row Execution
	if err := app.DB.First(&row, "id = ?", execution).Error; err != nil {
		t.Fatal(err)
	}
	var worker Resource
	if err := app.DB.First(&worker, "id = ?", resource).Error; err != nil {
		t.Fatal(err)
	}
	var queued Execution
	if err := app.DB.First(&queued, "id = ?", older).Error; err != nil {
		t.Fatal(err)
	}
	if row.State != "CLAIMED" || worker.State != "BUSY" || queued.State != "QUEUED" {
		t.Errorf("partial reconciliation persisted: execution=%s worker=%s earlier execution=%s", row.State, worker.State, queued.State)
	}
	if hits != 1 || response.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected one injected fault and 503, got hits=%d status=%d: %s", hits, response.Code, response.Body)
	}
	assertAuthError(t, response, "DEPENDENCY_UNAVAILABLE")
	if t.Failed() {
		return
	}
	mgRequest(t, app, "POST", "/automation/reconciliations", "admin", "", map[string]any{"limit": 100}, 200)
	if err := app.DB.First(&row, "id = ?", execution).Error; err != nil || row.State != "OUTCOME_UNKNOWN" {
		t.Fatalf("reconciliation did not transition execution: %s, %v", row.State, err)
	}
	if err := app.DB.First(&worker, "id = ?", resource).Error; err != nil || worker.State != "QUARANTINED" {
		t.Fatalf("reconciliation did not quarantine worker: %s, %v", worker.State, err)
	}
	if err := app.DB.First(&queued, "id = ?", older).Error; err != nil || queued.State != "EXPIRED" {
		t.Fatalf("reconciliation did not expire the earlier execution: %s, %v", queued.State, err)
	}
}
