package core

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"testing"

	"gorm.io/gorm"
)

const brandFixtureOperator = "synthetic-brand-operator"

func syntheticCandidates() brandCandidateSet {
	var set brandCandidateSet
	for i := 1; i <= 26; i++ {
		set.Brands = append(set.Brands, brandCandidate{
			Name:               fmt.Sprintf("Sample %02d", i),
			Aliases:            []string{fmt.Sprintf("SAMPLE %02d", i)},
			VerificationStatus: "VERIFIED",
		})
	}
	return set
}

func TestBrandMasterMissingRosterStopsBothEntrypoints(t *testing.T) {
	app := testApp(t)
	app.Config.BrandMasterOperators = map[string]string{brandFixtureOperator: "admin"}
	db := app.DB
	fingerprint, err := DatabaseFingerprint(app.Config)
	if err != nil {
		t.Fatal(err)
	}
	snapshot := func() string {
		return digest([]any{
			brandPrivilegeState(t, db),
			brandFixtureRows[Brand](t, db.Order("id")),
			brandFixtureRows[BrandSearchClaim](t, db.Order("key_hash")),
			brandFixtureRows[AuditEvent](t, db.Order("id")),
			brandFixtureRows[IdempotencyRecord](t, db.Order("key_hash")),
			brandFixtureRows[HAContract](t, db.Order("id")),
			brandFixtureRows[SchemaMigration](t, db.Order("version")),
		})
	}
	expect := func(err error, code string) {
		t.Helper()
		var api *APIError
		if !errors.As(err, &api) || api.Code != code || api.Outcome != "NOT_APPLIED" {
			t.Fatalf("expected %s with no write, got %v", code, err)
		}
	}
	for _, phase := range []string{"empty", "prior receipt"} {
		t.Run(phase, func(t *testing.T) {
			if phase == "prior receipt" {
				verifyBrandInitialization(t, app)
			}
			before := snapshot()
			_, err := app.initializeBrandMaster("unmapped", true, fingerprint)
			expect(err, "BRAND_INITIALIZATION_OPERATOR_DENIED")
			_, err = app.initializeBrandMaster(brandFixtureOperator, true, "other")
			expect(err, "BRAND_INITIALIZATION_DATABASE_MISMATCH")
			expect(initializeSITReleaseBrands(db, "", false), "SIT_BRAND_INITIALIZATION_APPROVER_INVALID")
			for _, execute := range []bool{false, true} {
				report, err := app.initializeBrandMaster(brandFixtureOperator, execute, fingerprint)
				expect(err, "BRAND_INITIALIZATION_CANDIDATES_UNAVAILABLE")
				if report.Outcome != "NOT_APPLIED" || report.CandidateDigest != "" || len(report.Items) != 0 {
					t.Fatalf("reported nonexistent input: %+v", report)
				}
				if snapshot() != before {
					t.Fatal("manual initialization changed state")
				}
			}
			for _, renewed := range []bool{false, true} {
				err := db.Transaction(func(tx *gorm.DB) error {
					return initializeSITReleaseBrands(tx, "jm000001", renewed)
				})
				expect(err, "BRAND_INITIALIZATION_CANDIDATES_UNAVAILABLE")
				if snapshot() != before {
					t.Fatal("dependent renewal changed state")
				}
			}
		})
	}
}

func TestBrandMasterInitialization(t *testing.T) {
	app := testApp(t)
	app.Config.BrandMasterOperators = map[string]string{brandFixtureOperator: "admin"}
	verifyBrandInitialization(t, app)
}

func TestBrandMasterInitializationIntegration(t *testing.T) {
	for _, engine := range []string{"mysql", "postgres"} {
		t.Run(engine, func(t *testing.T) {
			config := isolatedPortabilityConfig(t, engine)
			db, err := OpenDB(config, OSVault{})
			if err != nil {
				t.Fatal("isolated database unavailable")
			}
			pool, err := db.DB()
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = pool.Close() })
			if err := Migrate(db); err != nil {
				t.Fatal(err)
			}
			if len(brandFixtureRows[Brand](t, db)) != 0 || len(brandFixtureRows[Employee](t, db)) != 0 {
				t.Fatal("empty isolated database required")
			}
			config.Mode = "test"
			config.BrandMasterOperators = map[string]string{brandFixtureOperator: "admin"}
			employees := []Employee{{ID: "admin", Name: "Synthetic admin", Status: "ACTIVE", Superadmin: true, Revision: 1},
				{ID: "user", Name: "Synthetic user", Status: "ACTIVE", Revision: 1}}
			if err := db.Create(&employees).Error; err != nil {
				t.Fatal(err)
			}
			identity := &SyntheticIdentity{Principals: map[string]Principal{
				"admin": {Kind: "employee", EmployeeID: "admin", Subject: "admin"},
				"user":  {Kind: "employee", EmployeeID: "user", Subject: "user"},
			}}
			app, err := NewApp(config, db, &MemoryVault{}, identity)
			if err != nil {
				t.Fatal(err)
			}
			t.Run("orphaned-references", func(t *testing.T) {
				verifyBrandInitializationOrphanedReferences(t, app)
			})
			verifyBrandInitialization(t, app)
		})
	}
}

func brandFixtureRows[T any](t *testing.T, db *gorm.DB) []T {
	t.Helper()
	out := []T{}
	if err := db.Find(&out).Error; err != nil {
		t.Fatal(err)
	}
	return out
}

func brandPrivilegeState(t *testing.T, db *gorm.DB) map[string]any {
	t.Helper()
	employees := brandFixtureRows[Employee](t, db.Order("id"))
	members := brandFixtureRows[BrandMembership](t, db.Order("employee_id, brand_id"))
	modules := brandFixtureRows[ModuleMembership](t, db.Order("employee_id, brand_id, module_id"))
	openings := brandFixtureRows[BrandApplication](t, db.Order("brand_id, application_id"))
	grants := brandFixtureRows[Grant](t, db.Order("id"))
	return map[string]any{
		"employees": len(employees), "brand_memberships": len(members), "module_memberships": len(modules),
		"brand_applications": len(openings), "grants": len(grants),
		"privilege_snapshot_sha256": digest([]any{employees, members, modules, openings, grants}),
	}
}

func logBrandEvidence(t *testing.T, label string, value any) {
	t.Helper()
	raw, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("%s %s", label, raw)
}

func verifyBrandInitialization(t *testing.T, app *App) {
	t.Helper()
	db := app.DB
	before := brandPrivilegeState(t, db)
	if len(brandFixtureRows[Brand](t, db)) != 0 {
		t.Fatal("fixture already contains brands")
	}
	preview, err := app.initializeBrandBatch(brandFixtureOperator, false, "", syntheticCandidates())
	if err != nil || preview.Outcome != "PREVIEW" || len(preview.Items) != 26 || preview.BeforeBrandCount != 0 || preview.ProjectedBrandCount != 26 {
		t.Fatalf("unexpected preview: %v %+v", err, preview)
	}
	if len(brandFixtureRows[Brand](t, db))+len(brandFixtureRows[BrandSearchClaim](t, db))+len(brandFixtureRows[AuditEvent](t, db))+len(brandFixtureRows[IdempotencyRecord](t, db)) != 0 ||
		digest(brandPrivilegeState(t, db)) != digest(before) {
		t.Fatal("dry-run wrote data")
	}
	logBrandEvidence(t, "BRAND_INIT_PREVIEW", preview)
	applied, err := app.initializeBrandBatch(brandFixtureOperator, true, preview.DatabaseFingerprint, syntheticCandidates())
	if err != nil || applied.Outcome != "COMMITTED" || len(applied.Items) != 26 {
		t.Fatalf("initialization failed: %v %+v", err, applied)
	}
	logBrandEvidence(t, "BRAND_INIT_EXECUTE", applied)
	for i, item := range applied.Items {
		if item.Disposition != "CREATED" || item.Before != nil || item.After.Status != "ACTIVE" || item.After.VerificationStatus != "VERIFIED" || digest(item.After) != digest(preview.Items[i].After) {
			t.Fatalf("unexpected init item %+v", item)
		}
	}
	replay, err := app.initializeBrandBatch(brandFixtureOperator, true, preview.DatabaseFingerprint, syntheticCandidates())
	if err != nil || replay.Outcome != "COMMITTED" || len(replay.Items) != 26 {
		t.Fatalf("replay: %v", err)
	}
	for _, item := range replay.Items {
		if item.Disposition != "UNCHANGED" || digest(item.Before) != digest(item.After) {
			t.Fatalf("replay modified %+v", item)
		}
	}

	brands := brandFixtureRows[Brand](t, db)
	claims := brandFixtureRows[BrandSearchClaim](t, db)
	audits := brandFixtureRows[AuditEvent](t, db)
	if len(brands) != 26 || len(audits) != 26 || len(brandFixtureRows[IdempotencyRecord](t, db)) != 1 {
		t.Fatalf("unexpected table differences brands=%d audit=%d", len(brands), len(audits))
	}
	wantClaims := map[string]string{}
	brandByID := map[string]Brand{}
	for _, brand := range brands {
		brandByID[brand.ID] = brand
		wanted, err := brandClaims(brand)
		if err != nil {
			t.Fatal(err)
		}
		for k, owner := range wanted {
			if prior, ok := wantClaims[k]; ok && prior != owner {
				t.Fatal("ambiguous unique name")
			}
			wantClaims[k] = owner
		}
	}
	if len(claims) != len(wantClaims) {
		t.Fatal("name reservation cardinality differs")
	}
	for _, claim := range claims {
		if wantClaims[claim.Key] != claim.Owner {
			t.Fatal("wrong name reservation")
		}
	}
	seen := map[string]bool{}
	for _, event := range audits {
		if event.Status != "success" || event.Action != "BRAND_CREATED" || event.ActorID != "admin" ||
			event.Details["task_id"] != brandInitializationTask || event.Details["before"] != nil ||
			digest(event.Details["after"]) != digest(brandJSONFixture(t, brandByID[event.BrandID])) || seen[event.BrandID] {
			t.Fatalf("bad audit for %q", event.BrandID)
		}
		seen[event.BrandID] = true
	}
	admin := mgRequest(t, app, http.MethodGet, "/admin/brands?limit=100", "admin", "", nil, 200)
	for _, row := range admin["items"].([]any) {
		if item := row.(map[string]any); item["status"] != "ACTIVE" || item["brand_status"] != "ENABLED" {
			t.Fatalf("unexpected management brand %+v", item)
		}
	}
	if len(admin["items"].([]any)) != 26 {
		t.Fatal("management view must show all 26")
	}
	user := mgRequest(t, app, http.MethodGet, "/brands", "user", "", nil, 200)
	if len(user["items"].([]any)) != 0 {
		t.Fatal("initialization provided access")
	}
	if len(preview.Combinations) != 0 {
		t.Fatal("ordinary candidates inherited a project relationship")
	}
	after := brandPrivilegeState(t, db)
	if digest(after) != digest(before) {
		t.Fatal("initialization changed permission tables")
	}
	logBrandEvidence(t, "BRAND_INIT_DIFF", map[string]any{"brand_before": 0, "brand_after": len(brands), "audit_after": len(audits),
		"claims_after": len(claims), "replay_writes": 0, "admin_visible": 26, "unassigned_employee_visible": 0,
		"privilege_before": before, "privilege_after": after})
}

func brandJSONFixture(t *testing.T, brand Brand) map[string]any {
	t.Helper()
	b, err := json.Marshal(brand)
	if err != nil {
		t.Fatal(err)
	}
	var out map[string]any
	if err := json.Unmarshal(b, &out); err != nil {
		t.Fatal(err)
	}
	return out
}

func TestBrandMasterInitializationHistoryAndRollback(t *testing.T) {
	t.Run("historical brand and permissions", func(t *testing.T) {
		app := testApp(t)
		app.Config.BrandMasterOperators = map[string]string{brandFixtureOperator: "admin"}
		existing := Brand{ID: "historical-sample", Name: "Sample 01", Status: "INACTIVE", Epoch: 2, Revision: 5, Aliases: []string{"Existing Alias"}, VerificationStatus: "PENDING"}
		unrelated := Brand{ID: "unrelated-history", Name: "Historical Brand", Status: "ACTIVE", Epoch: 1, Revision: 3, Aliases: []string{}, VerificationStatus: "PENDING"}
		for _, row := range []Brand{existing, unrelated} {
			if err := app.DB.Transaction(func(tx *gorm.DB) error {
				if err := reserveBrandClaims(tx, row); err != nil {
					return err
				}
				return tx.Create(&row).Error
			}); err != nil {
				t.Fatal(err)
			}
		}
		for _, row := range []any{
			&BrandMembership{EmployeeID: "user", BrandID: existing.ID, Epoch: 1, Active: true, Revision: 1},
			&BrandMembership{EmployeeID: "user", BrandID: unrelated.ID, Epoch: 1, Active: true, Revision: 1},
			&ModuleMembership{EmployeeID: "user", BrandID: existing.ID, ModuleID: "P1", Epoch: 1, Active: true, Revision: 1},
			&BrandApplication{BrandID: existing.ID, ApplicationID: "history-app", Active: true, Revision: 1},
			&Grant{ID: "history-grant", EmployeeID: "user", BrandID: existing.ID, ModuleID: "P1", ApplicationID: "history-app", Epoch: 1, Status: "ACTIVE", Revision: 1},
		} {
			if err := app.DB.Create(row).Error; err != nil {
				t.Fatal(err)
			}
		}
		before := brandPrivilegeState(t, app.DB)
		fp, _ := DatabaseFingerprint(app.Config)
		result, err := app.initializeBrandBatch(brandFixtureOperator, true, fp, syntheticCandidates())
		if err != nil || result.ProjectedBrandCount != 27 {
			t.Fatalf("history initialization failed: %v", err)
		}
		var after Brand
		if err := app.DB.First(&after, "id = ?", existing.ID).Error; err != nil || after.Status != "ACTIVE" || after.Epoch != 2 ||
			after.Revision != 6 || !contains(after.Aliases, "Existing Alias") || !contains(after.Aliases, "SAMPLE 01") {
			t.Fatalf("existing brand not safely enabled: %+v %v", after, err)
		}
		var saved Brand
		if err := app.DB.First(&saved, "id = ?", unrelated.ID).Error; err != nil || digest(saved) != digest(unrelated) {
			t.Fatal("history changed", err)
		}
		var event AuditEvent
		if err := app.DB.First(&event, "brand_id = ? AND action = ?", existing.ID, "BRAND_UPDATED").Error; err != nil ||
			event.ActorID != "admin" || digest(event.Details["before"]) != digest(brandJSONFixture(t, existing)) ||
			digest(event.Details["after"]) != digest(brandJSONFixture(t, after)) {
			t.Fatal("state change audit invalid", err)
		}
		if digest(brandPrivilegeState(t, app.DB)) != digest(before) {
			t.Fatal("historical permissions changed")
		}
		if rows := mgRequest(t, app, http.MethodGet, "/brands", "user", "", nil, 200)["items"].([]any); len(rows) != 0 {
			t.Fatalf("unconfirmed historical membership unexpectedly granted access: %+v", rows)
		}
		if err := app.DB.Model(&Brand{}).Where("id = ?", existing.ID).Update("status", "INACTIVE").Error; err != nil {
			t.Fatal(err)
		}
		if result, err := app.initializeBrandBatch(brandFixtureOperator, true, fp, syntheticCandidates()); err == nil || result.Outcome != "NOT_APPLIED" {
			t.Fatal("rerun overwrote post-initialization drift")
		}
	})
	t.Run("audit failure rolls back whole batch", func(t *testing.T) {
		app := testApp(t)
		app.Config.BrandMasterOperators = map[string]string{brandFixtureOperator: "admin"}
		attempts := 0
		fault := errors.New("synthetic audit failure")
		if err := app.DB.Callback().Create().Before("gorm:create").Register("test:brand_initialization_audit_failure", func(tx *gorm.DB) {
			if tx.Statement.Table == "audit_events" {
				attempts++
				if attempts == 2 {
					_ = tx.AddError(fault)
				}
			}
		}); err != nil {
			t.Fatal(err)
		}
		fp, _ := DatabaseFingerprint(app.Config)
		result, err := app.initializeBrandBatch(brandFixtureOperator, true, fp, syntheticCandidates())
		if !errors.Is(err, fault) || result.Outcome != "NOT_APPLIED" || attempts != 2 {
			t.Fatalf("audit fault not surfaced: %v", err)
		}
		if len(brandFixtureRows[Brand](t, app.DB))+len(brandFixtureRows[BrandSearchClaim](t, app.DB))+len(brandFixtureRows[AuditEvent](t, app.DB))+len(brandFixtureRows[IdempotencyRecord](t, app.DB)) != 0 {
			t.Fatal("failed batch leaked rows")
		}
	})
}

func TestBrandMasterInitializationConflicts(t *testing.T) {
	for _, tc := range []struct {
		name, code string
		brand      Brand
		member     bool
	}{
		{"alias", "BRAND_NAME_CONFLICT", Brand{ID: "historical", Name: "Other Brand", Aliases: []string{"SAMPLE 01"}}, false},
		{"id", "BRAND_ID_CONFLICT", Brand{ID: plannedBrandID("Sample 01"), Name: "Other Brand"}, false},
		{"effective membership", "BRAND_ACTIVATION_WOULD_RESTORE_MEMBERSHIP", Brand{ID: "historical", Name: "Sample 01"}, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			app := testApp(t)
			app.Config.BrandMasterOperators = map[string]string{brandFixtureOperator: "admin"}
			brand := tc.brand
			brand.Status, brand.Epoch, brand.Revision, brand.VerificationStatus = "INACTIVE", 1, 1, "PENDING"
			if err := app.DB.Create(&brand).Error; err != nil {
				t.Fatal(err)
			}
			if tc.member {
				if err := app.DB.Create(&BrandMembership{EmployeeID: "user", BrandID: brand.ID, Epoch: 1, Active: true, Revision: 1}).Error; err != nil {
					t.Fatal(err)
				}
			}
			fp, _ := DatabaseFingerprint(app.Config)
			if _, err := app.initializeBrandBatch("unmapped", true, fp, syntheticCandidates()); err == nil {
				t.Fatal("unmapped operator authorized")
			}
			if _, err := app.initializeBrandBatch(brandFixtureOperator, true, "wrong", syntheticCandidates()); err == nil {
				t.Fatal("wrong database fingerprint accepted")
			}
			for _, execute := range []bool{false, true} {
				report, err := app.initializeBrandBatch(brandFixtureOperator, execute, fp, syntheticCandidates())
				if err == nil || report.Outcome != "NOT_APPLIED" || len(report.Items) != 26 {
					t.Fatalf("conflict not reported: %v", err)
				}
				found := false
				for _, item := range report.Items {
					if item.Candidate == "Sample 01" && item.Conflict == tc.code {
						found = true
					}
				}
				if !found {
					t.Fatalf("wanted %s: %+v", tc.code, report)
				}
			}
			if len(brandFixtureRows[Brand](t, app.DB)) != 1 || len(brandFixtureRows[AuditEvent](t, app.DB)) != 0 || len(brandFixtureRows[IdempotencyRecord](t, app.DB)) != 0 {
				t.Fatal("conflict caused partial writes")
			}
		})
	}
}
func TestBrandMasterInitializationOrphanedReferences(t *testing.T) {
	app := testApp(t)
	app.Config.BrandMasterOperators = map[string]string{brandFixtureOperator: "admin"}
	verifyBrandInitializationOrphanedReferences(t, app)
}

func verifyBrandInitializationOrphanedReferences(t *testing.T, app *App) {
	t.Helper()
	id := plannedBrandID("Sample 01")
	fingerprint, err := DatabaseFingerprint(app.Config)
	if err != nil {
		t.Fatal(err)
	}
	at := now()
	for _, tc := range []struct {
		name   string
		column string
		row    any
	}{
		{"audit", "brand_id", &AuditEvent{ID: "history-audit", EventID: "history-event", Source: "ops-core", BrandID: id, ActorID: "admin", Category: "MANAGEMENT", Action: "BRAND_UPDATED", Status: "success", Details: map[string]any{"marker": "historical audit"}, OccurredAt: at, ReceivedAt: at}},
		{"files", "brand_id", &FileRecord{ID: "history-file", BrandID: id, OriginalName: "history.txt", Size: 1}},
		{"executions", "brand_id", &Execution{ID: "history-execution", BrandID: id, CreatedAt: at, ExpiresAt: at, State: "CLOSED"}},
		{"warehouse", "brand_id", &WarehouseOperation{ID: "history-operation", BrandID: id, DatasetID: "history-dataset", BatchID: "history-batch", CreatedAt: at, State: "COMMITTED"}},
		{"receipts", "result_brand_id", &OperationReceipt{OperationIDHash: "history-receipt", OperationID: "history-operation", EmployeeID: "admin", OperationType: "brand.update", State: "COMMITTED", ResultBrandID: &id, CreatedAt: at, UpdatedAt: at}},
		{"brand-member", "brand_id", &BrandMembership{EmployeeID: "user", BrandID: id, Epoch: 1, Active: true, Revision: 1}},
		{"module-member", "brand_id", &ModuleMembership{EmployeeID: "user", BrandID: id, ModuleID: "P1", Epoch: 1, Active: true, Revision: 1}},
		{"opening", "brand_id", &BrandApplication{BrandID: id, ApplicationID: "history-app", Active: true, Revision: 1}},
		{"grant", "brand_id", &Grant{ID: "history-grant", EmployeeID: "user", BrandID: id, Epoch: 1, Revision: 1}},
		{"name-reservation", "owner", &BrandSearchClaim{Key: digest("unrelated historical name"), Owner: id}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			db := app.DB
			if err := db.Create(tc.row).Error; err != nil {
				t.Fatal(err)
			}
			// Remove only this case's synthetic fixture, after checking it
			// survived both calls. The calls use their normal transactions.
			t.Cleanup(func() {
				deleted := db.Delete(tc.row)
				if deleted.Error != nil || deleted.RowsAffected != 1 {
					t.Errorf("remove synthetic fixture: deleted=%d, err=%v", deleted.RowsAffected, deleted.Error)
				}
			})
			history := db.Model(tc.row).Where(tc.column+" = ?", id)
			if err := history.Take(tc.row).Error; err != nil {
				t.Fatal(err)
			}
			rowBefore := digest(tc.row)
			privilegesBefore := digest(brandPrivilegeState(t, db))
			auditBefore := digest(brandFixtureRows[AuditEvent](t, db.Order("id")))
			claimsBefore := digest(brandFixtureRows[BrandSearchClaim](t, db.Order("key_hash")))
			for _, execute := range []bool{false, true} {
				report, err := app.initializeBrandBatch(brandFixtureOperator, execute, fingerprint, syntheticCandidates())
				var api *APIError
				if !errors.As(err, &api) || api.Code != "BRAND_INITIALIZATION_CONFLICT" ||
					report.Outcome != "NOT_APPLIED" || len(report.Items) != 26 {
					t.Fatalf("execute=%t: want batch conflict, got outcome=%s, err=%v", execute, report.Outcome, err)
				}
				found := false
				for _, item := range report.Items {
					if item.Candidate == "Sample 01" {
						found = item.Disposition == "CONFLICT" && item.Conflict == "BRAND_ID_CONFLICT"
					}
				}
				if !found {
					t.Fatalf("execute=%t: missing BRAND_ID_CONFLICT for Sample 01", execute)
				}
				if err := history.Take(tc.row).Error; err != nil || digest(tc.row) != rowBefore {
					t.Fatalf("execute=%t: original reference changed: %v", execute, err)
				}
				if len(brandFixtureRows[Brand](t, db))+len(brandFixtureRows[IdempotencyRecord](t, db)) != 0 ||
					digest(brandFixtureRows[BrandSearchClaim](t, db.Order("key_hash"))) != claimsBefore ||
					digest(brandFixtureRows[AuditEvent](t, db.Order("id"))) != auditBefore ||
					digest(brandPrivilegeState(t, db)) != privilegesBefore {
					t.Fatalf("execute=%t: conflict changed the database", execute)
				}
			}
		})
	}
}
