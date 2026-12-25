//go:build baseplatform

package core

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestBaseDeliveryTwoCoreReplicasRequireSharedStorageWithoutWorkerIdentity(t *testing.T) {
	cfg := Config{HA: &HAConfig{DeploymentEnvironment: "sit", Replicas: 2}}
	if err := cfg.validateHATopology(); err == nil {
		t.Fatal("two replicas accepted without shared file storage")
	}
	cfg.SharedNASRoot = "/fixture/shared-storage"
	if err := cfg.validateHATopology(); err != nil {
		t.Fatalf("shared file storage should suffice for two base Core replicas: %v", err)
	}
	cfg.HA.Replicas = 3
	if err := cfg.validateHATopology(); err == nil {
		t.Fatal("unsupported replica count accepted")
	}
}

func TestBaseDeliveryReadinessRequiresFeedbackAndWorkflowTemplateMigrations(t *testing.T) {
	base, cfg, _ := haFixture(t)
	cfg.Mode = "production"
	if err := MigrateEmployeeFeedback(base.DB); err != nil {
		t.Fatal(err)
	}
	if err := checkDeploymentSchema(cfg, base.DB, false); err == nil || err.Error() != "BASE_PLATFORM_SCHEMA_NOT_READY" {
		t.Fatalf("unexpected result before workflow template migration: %v", err)
	}
	if err := MigrateWorkflowTemplates(base.DB); err != nil {
		t.Fatal(err)
	}
	if err := checkDeploymentSchema(cfg, base.DB, false); err != nil {
		t.Fatalf("migrated base profile rejected: %v", err)
	}
	if err := base.DB.Delete(&SchemaMigration{}, "version = ?", feedbackScopeSchema).Error; err != nil {
		t.Fatal(err)
	}
	if err := checkDeploymentSchema(cfg, base.DB, false); err == nil || err.Error() != "BASE_PLATFORM_SCHEMA_NOT_READY" {
		t.Fatalf("unexpected result without feedback scope migration: %v", err)
	}
}

func TestBaseDeliveryRejectsCompanyBusinessRelays(t *testing.T) {
	for _, path := range []string{"/p1/brand/application/", "/api/core/v1/export/pilot-shops", "/api/core/v1/export/price-workspaces/shop/batches", "/api/core/v1/paired-daily/combined-reports"} {
		for _, method := range []string{"GET", "POST", "PUT", "PATCH"} {
			if !blocksHistoricalExecution(httptest.NewRequest(method, path, nil)) {
				t.Fatalf("allowed %s %s", method, path)
			}
		}
	}
}

func TestBaseDeliveryRejectsAuthorizedCompanyBusinessWrites(t *testing.T) {
	a := testApp(t)
	t.Run("public resource ID overlapping a retired route", func(t *testing.T) {
		const id = "workbench-images"
		if err := a.DB.Create(&Employee{ID: id, Name: "fixture", Status: "ACTIVE", Superadmin: true, Revision: 1}).Error; err != nil {
			t.Fatal(err)
		}
		path := "/employees/" + id + "/superadmin"
		body := map[string]any{"enabled": false, "expected_revision": 1, "reason": "fixture"}
		mgRequest(t, a, "PUT", path, "user", newID(), body, 403)
		mgWrite(t, a, "PUT", path, body, 200)
		var saved Employee
		if err := a.DB.First(&saved, "id = ?", id).Error; err != nil || saved.Superadmin || saved.Revision != 2 {
			t.Fatal("administrator could not revoke privilege", err)
		}
		for _, route := range []struct{ method, path string }{
			{"POST", "/employees/workbench-images/grants/grant/revoke"},
			{"POST", "/files/workbench-images/access-authorizations"},
			{"PUT", "/brands/workbench-images/applications/fixture"},
		} {
			req := httptest.NewRequest(route.method, "/api/core/v1"+route.path, nil)
			if _, pattern := a.Mux.Handler(req); pattern == "" || blocksHistoricalExecution(req) {
				t.Errorf("public route incorrectly closed: %s %s", route.method, route.path)
			}
		}
	})
	for _, path := range []string{"/p3-sort-collections/brand/ticket/request", "/p3-sort-collections/brand/ticket/capture", "/p3-sort-collections/brand/ticket/execution/claim", "/fixture/workbench-images/image"} {
		for _, method := range []string{"POST", "PUT", "PATCH", "DELETE"} {
			mgRequest(t, a, method, path, "admin", "fixture", map[string]any{}, 503)
		}
	}
	if !blocksHistoricalExecution(httptest.NewRequest("GET", "/api/core/v1/p3-sort-collections/brand/ticket/collection-request", nil)) {
		t.Fatal("worker collection request allowed")
	}
	for _, path := range []string{"/api/core/v1/brand-toolkits/brand", "/api/core/v1/application-toolkits/brand/app", "/api/core/v1/service-task-workspaces/P1/app/brand/tasks/task/report-rules"} {
		mgRequest(t, a, "GET", strings.TrimPrefix(path, "/api/core/v1"), "admin", "", nil, 503)
	}
	for _, path := range []string{"/api/core/v1/p3-sort-collections/brand/ticket", "/api/core/v1/fixture/workbench-images/image/content"} {
		if blocksHistoricalExecution(httptest.NewRequest("GET", path, nil)) {
			t.Fatalf("historical read blocked: %s", path)
		}
	}
}

func TestBaseDeliveryRejectsNewBusinessWorkAndRetainsRecovery(t *testing.T) {
	a := &App{Mux: http.NewServeMux()}
	a.Mux.HandleFunc("/", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) })
	checks := []struct {
		method, path string
		want         int
	}{
		{"POST", "/api/core/v1/automation/executions", 503},
		{"POST", "/api/core/v1/automation/resources", 503},
		{"POST", "/api/core/v1/automation/resources/worker-1/claims", 503},
		{"POST", "/api/core/v1/automation/my-review-schedules", 503},
		{"POST", "/api/core/v1/automation/my-review-executions", 503},
		{"POST", "/api/core/v1/automation/my-review-session-grants", 503},
		{"POST", "/api/core/v1/automation/review-session-grants/redeem", 503},
		{"POST", "/api/core/v1/service-credentials", 503},
		{"POST", "/api/core/v1/service-task-intents", 503},
		{"PUT", "/api/core/v1/service-task-bindings/task-1", 503},
		{"POST", "/api/core/v1/service-task-workspaces/P1/app/brand/tasks", 503},
		{"PUT", "/api/core/v1/service-task-workspaces/P1/app/brand/tasks/task-1", 503},
		{"GET", "/api/core/v1/automation/executions/task-1", 204},
		{"GET", "/api/core/v1/automation/my-review-schedules", 204},
		{"POST", "/api/core/v1/automation/executions/task-1/events", 204},
		{"POST", "/api/core/v1/automation/executions/task-1/closure-evidence", 204},
		{"PUT", "/api/core/v1/service-task-workspaces/P1/app/brand/tasks/task-1/files/file-1", 204},
		{"POST", "/api/core/v1/files", 204},
		{"POST", "/api/core/v1/me/feedback", 204},
	}
	for _, check := range checks {
		t.Run(check.method+" "+check.path, func(t *testing.T) {
			w := httptest.NewRecorder()
			a.ServeHTTP(w, httptest.NewRequest(check.method, check.path, nil))
			if w.Code != check.want {
				t.Fatalf("got %d, want %d", w.Code, check.want)
			}
			if check.want == 503 && !strings.Contains(w.Body.String(), "BUSINESS_FUNCTION_NOT_RELEASED") {
				t.Fatalf("missing rejection code: %s", w.Body.String())
			}
		})
	}
}

func TestBaseDeliveryNeverStartsReviewDispatch(t *testing.T) {
	a := &App{}
	if a.ReviewScheduleDispatchEnabled() {
		t.Fatal("base platform must not start the historical dispatcher")
	}
	if err := a.DispatchReviewSchedules(context.Background()); err != nil {
		t.Fatalf("base dispatcher must not touch historical schedules: %v", err)
	}
}

func TestBaseDeliveryDoesNotCreateOrClaimHistoricalExecutions(t *testing.T) {
	a, brand := armSeed(t)
	queued := Execution{ID: "existing", SourceApplication: "ops-p1-data", EmployeeID: "admin", BrandID: brand,
		Kind: "SERVER_WORKER", State: "QUEUED", Revision: 1, ExpiresAt: time.Now().Add(time.Hour),
		Envelope: map[string]any{"application_id": "daily", "task_id": "existing-task"}}
	if err := a.DB.Create(&queued).Error; err != nil {
		t.Fatal(err)
	}
	mgRequest(t, a, "POST", "/automation/executions", "service", "", armBody(brand, "new"), 503)
	mgRequest(t, a, "POST", "/automation/resources/worker/claims", "service", "", map[string]any{}, 503)
	if err := a.DispatchReviewSchedules(context.Background()); err != nil {
		t.Fatal(err)
	}
	var got []Execution
	if err := a.DB.Find(&got).Error; err != nil {
		t.Fatal(err)
	}
	if len(got) != 1 || got[0].ID != queued.ID || got[0].State != "QUEUED" || got[0].Revision != 1 {
		t.Fatalf("historical execution changed: %#v", got)
	}
}

func TestBaseDeliveryEncodedPathsCannotReachHistoricalHandler(t *testing.T) {
	a := &App{Mux: http.NewServeMux()}
	reached := false
	a.Mux.HandleFunc("POST /api/core/v1/automation/resources/{resource_id}/claims", func(http.ResponseWriter, *http.Request) { reached = true })
	for _, path := range []string{
		"/api/core/v1/automation/resources/worker%2Fclaims",
		"/api/core/v1/automation/resources//worker/claims",
		"/api/core/v1/automation/resources/other/../worker/claims",
	} {
		w := httptest.NewRecorder()
		a.ServeHTTP(w, httptest.NewRequest(http.MethodPost, path, nil))
		if reached || (w.Code != http.StatusServiceUnavailable && w.Code != http.StatusMovedPermanently) {
			t.Fatalf("%s reached=%v status=%d", path, reached, w.Code)
		}
	}
}
