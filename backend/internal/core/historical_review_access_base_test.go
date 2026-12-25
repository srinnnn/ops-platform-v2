//go:build baseplatform

package core

import (
	"net/http"
	"testing"
	"time"
)

func TestBaseHistoricalReviewReadRetainsExistingAuthorization(t *testing.T) {
	a := testApp(t)
	db := a.DB
	if err := MigrateTaskBindings(db); err != nil {
		t.Fatal(err)
	}

	const brand, app, owner = "historical-brand", "p4-legacy-review", "user"
	const service, task, execution = "historical-service", "historical-task", "historical-execution"
	created := time.Date(2026, 12, 3, 10, 0, 0, 0, time.UTC)
	expiry := now().Add(time.Hour)
	scope := SharedTaskScope{ModuleID: "P4", BrandID: brand, ApplicationID: app, TaskID: task}
	binding := serviceTaskBinding{ID: bindingID(service, task), ServiceID: service, SharedTaskScope: scope, EmployeeID: owner, ExecutionID: execution, Revision: 1, ExpiresAt: &expiry}
	for _, record := range []any{
		&Brand{ID: brand, Status: "ACTIVE", Epoch: 1},
		&Application{ID: app, ModuleID: "P4", Active: true, Actions: []string{"view", "execute"}},
		&BrandApplication{BrandID: brand, ApplicationID: app, Active: true},
		&BrandMembership{Confirmed: true, EmployeeID: owner, BrandID: brand, Epoch: 1, Active: true},
		&ModuleMembership{Confirmed: true, EmployeeID: owner, BrandID: brand, ModuleID: "P4", Epoch: 1, Active: true},
		&Grant{StartsAt: syntheticGrantStart(), ID: "historical-grant", Status: "ACTIVE", EmployeeID: owner, BrandID: brand, ModuleID: "P4", ApplicationID: app, Actions: []string{"view", "execute"}, Epoch: 1},
		&Execution{ID: execution, EmployeeID: owner, BrandID: brand, SourceApplication: "ops-p4-review", CreatedAt: created,
			ExpiresAt: created.Add(time.Hour), State: "QUEUED", Envelope: map[string]any{"application_id": app, "task_id": task, "payload_ref": "synthetic-opaque"}},
		&binding,
	} {
		if err := db.Create(record).Error; err != nil {
			t.Fatal(err)
		}
	}

	const all = "/me/platform-tasks"
	scoped := all + "?brand_id=" + brand + "&application_id=" + app
	checkList := func(t *testing.T, path, actor string, expected int) []any {
		t.Helper()
		_, result := requestIDCall(t, a, http.MethodGet, path, actor, "test", nil, http.StatusOK)
		rows := result["items"].([]any)
		if len(rows) != expected {
			t.Fatalf("expected %d history rows, got %v", expected, rows)
		}
		return rows
	}
	checkList(t, all, owner, 0)
	requestIDCall(t, a, "GET", all+"/"+execution, owner, "test", nil, 404)

	config := a.Config
	config.HistoricalReviewAccess = &HistoricalReviewAccessConfig{ServiceID: service, Scopes: []ReviewPilotScope{{BrandID: brand, ApplicationID: app}}}
	var err error
	a, err = NewApp(config, db, a.Vault, a.Identity)
	if err != nil {
		t.Fatal(err)
	}
	rows := checkList(t, scoped+"&status=pending", owner, 1)
	requestIDCall(t, a, "GET", all+"/"+execution, owner, "test", nil, 200)
	row := rows[0].(map[string]any)
	if row["execution_id"] != execution || row["task_id"] != task || row["state"] != "QUEUED" || len(row) != 6 {
		t.Fatalf("expected existing summary contract only, got %v", row)
	}
	checkList(t, all, "admin", 0)
	if a.ReviewScheduleDispatchEnabled() || a.SharedTaskTrust != nil {
		t.Fatal("read-only history enabled a business worker")
	}
	requestIDCall(t, a, http.MethodPost, "/automation/my-review-executions", owner, "test", map[string]any{}, http.StatusServiceUnavailable)
	requestIDCall(t, a, http.MethodPost, "/automation/my-review-schedules", owner, "test", map[string]any{}, http.StatusServiceUnavailable)

	cases := []struct {
		name, column    string
		value, original any
	}{
		{"revoked", "revoked", true, false},
		{"expired", "expires_at", now().Add(-time.Second), expiry},
		{"wrong owner", "employee_id", "admin", owner},
		{"wrong application", "application_id", "p4-export-price-verification", app},
		{"wrong service", "service_id", "untrusted-service", service},
		{"wrong brand", "brand_id", "other-brand", brand},
		{"wrong task", "task_id", "other-task", task},
		{"wrong execution", "execution_id", "other-execution", execution},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			change := func(value any) {
				if err := db.Model(&serviceTaskBinding{}).Where("id = ?", binding.ID).Update(tc.column, value).Error; err != nil {
					t.Fatal(err)
				}
			}
			change(tc.value)
			t.Cleanup(func() { change(tc.original) })
			checkList(t, scoped, owner, 0)
			requestIDCall(t, a, "GET", all+"/"+execution, owner, "test", nil, 404)
		})
	}

	a.Config.HistoricalReviewAccess.ServiceID = "other-service"
	checkList(t, scoped, owner, 0)
	a.Config.HistoricalReviewAccess.ServiceID = service
	a.Config.HistoricalReviewAccess.Scopes[0].BrandID = "other-brand"
	requestIDCall(t, a, http.MethodGet, scoped, owner, "test", nil, http.StatusForbidden)
	a.Config.HistoricalReviewAccess.Scopes[0].BrandID = brand
	grant := db.Model(&Grant{}).Where("id = ?", "historical-grant")
	if err := grant.Update("actions", []byte(`["view"]`)).Error; err != nil {
		t.Fatal(err)
	}
	requestIDCall(t, a, http.MethodGet, scoped, owner, "test", nil, http.StatusForbidden)
	if err := db.Model(&Grant{}).Where("id = ?", "historical-grant").Update("status", "REVOKED").Error; err != nil {
		t.Fatal(err)
	}
	checkList(t, all, owner, 0)
	requestIDCall(t, a, http.MethodGet, scoped, owner, "test", nil, http.StatusForbidden)
}

func TestBaseHistoricalReviewConfigFailsClosed(t *testing.T) {
	a := testApp(t)
	goodScope := ReviewPilotScope{BrandID: "historical-brand", ApplicationID: "p4-export-price-verification"}
	config := a.Config
	for _, history := range []HistoricalReviewAccessConfig{
		{ServiceID: "", Scopes: []ReviewPilotScope{goodScope}},
		{ServiceID: "historical-service"},
		{ServiceID: "historical-service", Scopes: []ReviewPilotScope{{BrandID: "historical-brand", ApplicationID: "unrecognized-application"}}},
		{ServiceID: "historical-service", Scopes: []ReviewPilotScope{goodScope, goodScope}},
	} {
		config.HistoricalReviewAccess = &history
		if err := config.Validate(); err == nil || err.Error() != "INVALID_HISTORICAL_REVIEW_ACCESS" {
			t.Fatalf("invalid configuration accepted: %v", err)
		}
	}
	config.HistoricalReviewAccess = &HistoricalReviewAccessConfig{ServiceID: "historical-service", Scopes: []ReviewPilotScope{goodScope}}
	if _, err := NewApp(config, a.DB, a.Vault, a.Identity); err == nil || err.Error() != "TASK_BINDING_MIGRATION_REQUIRED" {
		t.Fatalf("missing task binding migration accepted: %v", err)
	}
	config.SharedWorkload = &SharedWorkloadConfig{ServiceID: "other-service", SigningKeyRef: "shared-signing"}
	if err := config.Validate(); err == nil || err.Error() != "INVALID_HISTORICAL_REVIEW_ACCESS" {
		t.Fatalf("simultaneous read and execution configuration accepted: %v", err)
	}
}

func TestBaseHistoricalReviewMissingSchemaDoesNotReplaceHAContract(t *testing.T) {
	base, current, vault := haFixture(t)
	candidate := current
	candidate.HistoricalReviewAccess = &HistoricalReviewAccessConfig{
		ServiceID: "historical-service",
		Scopes:    []ReviewPilotScope{{BrandID: "historical-brand", ApplicationID: "p4-legacy-review"}},
	}
	if err := InitializeHAContract(candidate, base.DB, vault); err == nil || err.Error() != "TASK_BINDING_MIGRATION_REQUIRED" {
		t.Fatalf("registered history settings ahead of the migration: %v", err)
	}
	if err := InitializeHAContract(current, base.DB, vault); err != nil {
		t.Fatal(err)
	}
	prior := haNode(t, base, current, vault)
	if err := RenewHAContract(candidate, base.DB, vault); err == nil || err.Error() != "TASK_BINDING_MIGRATION_REQUIRED" {
		t.Fatalf("renewed history settings ahead of the migration: %v", err)
	}
	if err := prior.haCheck(t.Context()); err != nil {
		t.Fatalf("the running contract changed after the refusal: %v", err)
	}
	if err := MigrateTaskBindings(base.DB); err != nil {
		t.Fatal(err)
	}
	if err := RenewHAContract(candidate, base.DB, vault); err != nil {
		t.Fatal(err)
	}
	newNode := haNode(t, base, candidate, vault)
	if err := newNode.haCheck(t.Context()); err != nil {
		t.Fatal(err)
	}
	if err := prior.haCheck(t.Context()); err == nil {
		t.Fatal("old settings still accepted after a configuration renewal")
	}
}
