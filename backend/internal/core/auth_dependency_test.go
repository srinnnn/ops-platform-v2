package core

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"gorm.io/gorm"
)

// Keep missing/disabled identities distinct from operational query failures.
func TestAuthDependencyClassification(t *testing.T) {
	for _, adminRoute := range []bool{false, true} {
		name := "Auth"
		if adminRoute {
			name = "requireAdmin"
		}
		t.Run(name, func(t *testing.T) {
			for _, tc := range []struct {
				name, actor, code string
				status, failQuery int
			}{
				{"superadmin", "admin", "", 200, 0},
				{"ordinary", "user", "", 200, 0},
				{"disabled", "user", "UNAUTHENTICATED", 401, 0},
				{"missing", "user", "UNAUTHENTICATED", 401, 0},
				{"lookup_failure", "admin", "DEPENDENCY_UNAVAILABLE", 503, 1},
				{"admin_lookup_failure", "admin", "DEPENDENCY_UNAVAILABLE", 503, 2},
			} {
				if !adminRoute && tc.failQuery == 2 {
					continue
				}
				t.Run(tc.name, func(t *testing.T) {
					a := testApp(t)
					if tc.name == "disabled" {
						if e := a.DB.Model(&Employee{}).Where("id = ?", tc.actor).Update("status", "INACTIVE").Error; e != nil {
							t.Fatal(e)
						}
					}
					if tc.name == "missing" {
						if e := a.DB.Delete(&Employee{}, "id = ?", tc.actor).Error; e != nil {
							t.Fatal(e)
						}
					}
					queries := 0
					if tc.failQuery > 0 {
						if e := a.DB.Callback().Query().Before("gorm:query").Register("test:employee_failure", func(tx *gorm.DB) {
							if tx.Statement.Table == "employees" {
								queries++
								if queries == tc.failQuery {
									tx.AddError(errors.New("synthetic-private-driver-detail"))
								}
							}
						}); e != nil {
							t.Fatal(e)
						}
					}
					called := false
					a.Auth("GET /test-auth-dependency", func(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
						if adminRoute {
							if e := requireAdmin(tx, p); e != nil {
								return nil, e
							}
						}
						called = true
						return map[string]bool{"ok": true}, nil
					})
					req := httptest.NewRequest("GET", "/test-auth-dependency", nil)
					req.Header.Set("X-Synthetic-Identity", tc.actor)
					w := httptest.NewRecorder()
					a.ServeHTTP(w, req)
					status, code := tc.status, tc.code
					if adminRoute && tc.name == "ordinary" {
						status, code = 403, "PERMISSION_DENIED"
					}
					if w.Code != status {
						t.Fatalf("status=%d want=%d body=%s", w.Code, status, w.Body.String())
					}
					if called != (status == 200) {
						t.Fatal("handler ran after authentication/authorization failure")
					}
					if tc.failQuery > 0 && queries != tc.failQuery {
						t.Fatal("fault injection did not hit expected query")
					}
					if code != "" {
						assertAuthError(t, w, code)
					}
				})
			}
		})
	}
}

func assertAuthError(t *testing.T, w *httptest.ResponseRecorder, code string) {
	t.Helper()
	var body struct {
		Error map[string]any `json:"error"`
	}
	if e := json.Unmarshal(w.Body.Bytes(), &body); e != nil {
		t.Fatal(e)
	}
	e := body.Error
	if len(e) != 5 || e["code"] != code || e["message"] != code || e["outcome"] != "NOT_APPLIED" || e["retryable"] != false {
		t.Fatalf("error envelope changed: %s", w.Body.String())
	}
	if id, ok := e["request_id"].(string); !ok || !validID(id) {
		t.Fatal("missing request_id")
	}
	if strings.Contains(w.Body.String(), "synthetic-private-driver-detail") {
		t.Fatal("driver detail leaked")
	}
}

// Exercise requireAdmin independently of Auth's earlier employee check.
func TestRequireAdminMissingDisabledAndDependency(t *testing.T) {
	for _, mode := range []string{"missing", "disabled", "service", "database"} {
		t.Run(mode, func(t *testing.T) {
			a := testApp(t)
			p := Principal{Kind: "employee", EmployeeID: "admin"}
			switch mode {
			case "missing":
				p.EmployeeID = "absent"
			case "disabled":
				if e := a.DB.Model(&Employee{}).Where("id = ?", "admin").Update("status", "INACTIVE").Error; e != nil {
					t.Fatal(e)
				}
			case "service":
				p.Kind = "service"
			case "database":
				sqlDB, e := a.DB.DB()
				if e != nil {
					t.Fatal(e)
				}
				if e = sqlDB.Close(); e != nil {
					t.Fatal(e)
				}
			}
			e := requireAdmin(a.DB, p)
			w := httptest.NewRecorder()
			a.error(w, e)
			status, code := 403, "PERMISSION_DENIED"
			if mode == "database" {
				status, code = 503, "DEPENDENCY_UNAVAILABLE"
			}
			if w.Code != status {
				t.Fatalf("status=%d want=%d", w.Code, status)
			}
			assertAuthError(t, w, code)
		})
	}
}

func TestAdminFallbackPreservesDependency(t *testing.T) {
	for _, route := range []string{"manage_global", "manage_scoped", "grant"} {
		t.Run(route, func(t *testing.T) {
			a := testApp(t)
			bid := mgSeed(t, a)
			queries, failAt := 0, 1
			if route == "grant" {
				failAt = 4
			} // Auth, mgManage, target employee, action admin check.
			if e := a.DB.Callback().Query().Before("gorm:query").Register("test:admin_fallback_failure", func(tx *gorm.DB) {
				if tx.Statement.Table == "employees" {
					queries++
					if queries == failAt {
						tx.AddError(errors.New("synthetic-private-driver-detail"))
					}
				}
			}); e != nil {
				t.Fatal(e)
			}
			var w *httptest.ResponseRecorder
			if route == "grant" {
				body := `{"brand_id":"` + bid + `","module_id":"P1","application_id":"daily","role_id":null,"actions":["view"],"expires_at":null,"expected_revision":1,"reason":"synthetic"}`
				r := httptest.NewRequest("POST", "/api/core/v1/employees/user/grants", strings.NewReader(body))
				r.Header.Set("X-Synthetic-Identity", "admin")
				r.Header.Set("Idempotency-Key", "synthetic-fallback")
				w = httptest.NewRecorder()
				a.ServeHTTP(w, r)
			} else {
				brand, module, app := "", "", ""
				if route == "manage_scoped" {
					brand, module, app = bid, "P1", "daily"
				}
				err := mgManage(a.DB, Principal{Kind: "employee", EmployeeID: "admin"}, brand, module, app, "view")
				w = httptest.NewRecorder()
				a.error(w, err)
			}
			if w.Code != 503 {
				t.Fatalf("dependency swallowed: %d %s", w.Code, w.Body.String())
			}
			assertAuthError(t, w, "DEPENDENCY_UNAVAILABLE")
			if queries != failAt {
				t.Fatalf("continued after failed admin lookup: %d want %d", queries, failAt)
			}
			var grants int64
			if e := a.DB.Model(&Grant{}).Count(&grants).Error; e != nil {
				t.Fatal(e)
			}
			if grants != 0 {
				t.Fatal("grant persisted after dependency failure")
			}
		})
	}
}

func TestAuthorizeQueryFailure(t *testing.T) {
	for _, table := range []string{"employees", "brands", "brand_memberships", "applications", "brand_applications", "module_memberships", "grants", "roles"} {
		t.Run(table, func(t *testing.T) {
			app := testApp(t)
			brand := mgSeed(t, app)
			role := mgWrite(t, app, "POST", "/roles", map[string]any{"name": "viewer", "permissions": []Permission{{ModuleID: "P1", ApplicationID: "daily", Action: "view"}}}, 201)
			mgAllow(t, app, brand, 1, role["role_id"], []string{})
			if err := app.DB.Callback().Query().Before("gorm:query").Register("test:authorize_failure", func(tx *gorm.DB) {
				if tx.Statement.Table == table {
					tx.AddError(errors.New("synthetic-private-driver-detail"))
				}
			}); err != nil {
				t.Fatal(err)
			}
			err := authorize(app.DB, Principal{Kind: "employee", EmployeeID: "user"}, brand, "P1", "daily", "view")
			response := httptest.NewRecorder()
			app.error(response, err)
			if response.Code != 503 {
				t.Fatalf("got %d, want 503: %s", response.Code, response.Body)
			}
			assertAuthError(t, response, "DEPENDENCY_UNAVAILABLE")
		})
	}
}

func TestManagementAuthorizationDependencyLookups(t *testing.T) {
	for _, tc := range []struct {
		name, table, absentCode string
		absentStatus            int
	}{
		{"brand_list", "brand_memberships", "", 200},
		{"membership_parent", "brand_memberships", "BRAND_MEMBERSHIP_REQUIRED", 403},
		{"grant_brand", "brand_memberships", "PARENT_MEMBERSHIP_REQUIRED", 403},
		{"grant_module", "module_memberships", "PARENT_MEMBERSHIP_REQUIRED", 403},
		{"grant_opening", "brand_applications", "BRAND_NOT_ENABLED", 403},
	} {
		t.Run(tc.name, func(t *testing.T) {
			for _, missing := range []bool{false, true} {
				mode := "fault"
				if missing {
					mode = "missing"
				}
				t.Run(mode, func(t *testing.T) {
					app := testApp(t)
					bid := mgSeed(t, app)
					method, path, actor := "GET", "/brands", "user"
					body := ""
					failAt := 1
					switch tc.name {
					case "brand_list":
						brand := mgWrite(t, app, "POST", "/brands", map[string]any{"name": "Second synthetic brand"}, 201)
						second := brand["brand_id"].(string)
						mgWrite(t, app, "PATCH", "/brands/"+second, map[string]any{"status": "ACTIVE", "expected_revision": 1, "reason": "activate"}, 200)
						mgParents(t, app, second, 1, 0)
						failAt = 2 // At least one visible brand was already collected.
					case "membership_parent":
						method, path, actor = "PUT", "/employees/user/brands/"+bid+"/modules/P1", "admin"
						body = `{"active":true,"expected_revision":1,"expected_brand_epoch":1,"reason":"synthetic"}`
					default:
						method, path, actor = "POST", "/employees/user/grants", "admin"
						body = `{"brand_id":"` + bid + `","module_id":"P1","application_id":"daily","actions":["view"],"expected_revision":1,"reason":"synthetic"}`
					}
					seen := 0
					if err := app.DB.Callback().Query().Before("gorm:query").Register("test:management_auth_dependency", func(tx *gorm.DB) {
						if tx.Statement.Table != tc.table {
							return
						}
						seen++
						if seen == failAt {
							if missing {
								tx.AddError(gorm.ErrRecordNotFound)
							} else {
								tx.AddError(errors.New("synthetic-private-driver-detail"))
							}
						}
					}); err != nil {
						t.Fatal(err)
					}
					req := httptest.NewRequest(method, "/api/core/v1"+path, strings.NewReader(body))
					req.Header.Set("X-Synthetic-Identity", actor)
					req.Header.Set("Idempotency-Key", "synthetic-auth-dependency")
					response := httptest.NewRecorder()
					app.ServeHTTP(response, req)
					if seen != failAt {
						t.Fatalf("fault injection saw %d %s queries, want %d", seen, tc.table, failAt)
					}
					status, code := 503, "DEPENDENCY_UNAVAILABLE"
					if missing {
						status, code = tc.absentStatus, tc.absentCode
					}
					if response.Code != status {
						t.Fatalf("got %d, want %d: %s", response.Code, status, response.Body)
					}
					if code != "" {
						assertAuthError(t, response, code)
					} else {
						var list struct {
							Items []Brand `json:"items"`
						}
						if err := json.Unmarshal(response.Body.Bytes(), &list); err != nil || len(list.Items) != 1 {
							t.Fatalf("missing membership did not hide exactly one brand: %s", response.Body)
						}
					}
				})
			}
		})
	}
}

func TestWarehouseAndAutomationAuthorizationDependencyLookups(t *testing.T) {
	for _, tc := range []struct {
		name, table, absentCode string
		absentStatus            int
	}{
		{"warehouse_employee", "employees", "PERMISSION_DENIED", 403},
		{"warehouse_grant", "dataset_grants", "PERMISSION_DENIED", 403},
		{"automation_resource", "resources", "RESOURCE_NOT_FOUND", 404},
		{"automation_employee", "employees", "PERMISSION_DENIED", 403},
	} {
		t.Run(tc.name, func(t *testing.T) {
			for _, missing := range []bool{false, true} {
				mode := "fault"
				if missing {
					mode = "missing"
				}
				t.Run(mode, func(t *testing.T) {
					app := testApp(t)
					resource := Resource{ID: "synthetic-resource", EmployeeID: "user", Kind: "EMPLOYEE_AGENT", State: "READY", Generation: 1, Revision: 1}
					if err := app.DB.Create(&resource).Error; err != nil {
						t.Fatal(err)
					}
					hit := false
					if err := app.DB.Callback().Query().Before("gorm:query").Register("test:scoped_auth_dependency", func(tx *gorm.DB) {
						if tx.Statement.Table == tc.table {
							hit = true
							if missing {
								tx.AddError(gorm.ErrRecordNotFound)
							} else {
								tx.AddError(errors.New("synthetic-private-driver-detail"))
							}
						}
					}); err != nil {
						t.Fatal(err)
					}
					var err error
					if strings.HasPrefix(tc.name, "warehouse") {
						err = warehouseGrant(app.DB, Principal{Kind: "employee", EmployeeID: "user"}, "synthetic-dataset", false)
					} else {
						_, err = armResource(app.DB, Principal{Kind: "resource", ResourceID: resource.ID, ResourceGeneration: 1}, resource.ID, false)
					}
					if !hit {
						t.Fatal("authorization did not reach the injected lookup")
					}
					if err == nil {
						t.Fatal("authorization succeeded after lookup failure")
					}
					response := httptest.NewRecorder()
					app.error(response, err)
					status, code := 503, "DEPENDENCY_UNAVAILABLE"
					if missing {
						status, code = tc.absentStatus, tc.absentCode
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

func TestRolePermissionApplicationLookupClassification(t *testing.T) {
	for _, operation := range []string{"create", "update"} {
		t.Run(operation, func(t *testing.T) {
			for _, failure := range []string{"missing_application", "database_failure"} {
				t.Run(failure, func(t *testing.T) {
					app := testApp(t)
					mgWrite(t, app, http.MethodPost, "/applications", map[string]any{
						"application_id": "daily", "module_id": "P1", "name": "Synthetic daily",
						"actions": []string{"view", "execute"},
					}, http.StatusCreated)
					originalPermission := Permission{ModuleID: "P1", ApplicationID: "daily", Action: "view"}
					method, path := http.MethodPost, "/roles"
					body := map[string]any{"name": "Changed role"}
					var originalRoleID string
					if operation == "update" {
						role := mgWrite(t, app, http.MethodPost, "/roles", map[string]any{
							"name": "Original role", "permissions": []Permission{originalPermission},
						}, http.StatusCreated)
						originalRoleID = role["role_id"].(string)
						method, path = http.MethodPatch, "/roles/"+originalRoleID
						body["expected_revision"] = 1
						body["reason"] = "synthetic change"
					}

					// A valid first permission must never produce a partial change.
					status, code, applicationID := http.StatusUnprocessableEntity, "VALIDATION_ERROR", "absent-application"
					if failure == "database_failure" {
						status, code, applicationID = http.StatusServiceUnavailable, "DEPENDENCY_UNAVAILABLE", "daily"
					}
					body["permissions"] = []Permission{
						originalPermission,
						{ModuleID: "P1", ApplicationID: applicationID, Action: "execute"},
					}

					models := []any{&Role{}, &IdempotencyRecord{}, &AuditEvent{}}
					counts := func() []int64 {
						t.Helper()
						rows := make([]int64, len(models))
						for i, model := range models {
							if err := app.DB.Model(model).Count(&rows[i]).Error; err != nil {
								t.Fatal(err)
							}
						}
						return rows
					}
					before := counts()
					const callback = "test:role_permission_application_lookup"
					applicationQueries := 0
					if err := app.DB.Callback().Query().Before("gorm:query").Register(callback, func(tx *gorm.DB) {
						if tx.Statement.Table == "applications" {
							applicationQueries++
							if failure == "database_failure" && applicationQueries == 2 {
								tx.AddError(errors.New("synthetic-private-driver-detail"))
							}
						}
					}); err != nil {
						t.Fatal(err)
					}

					raw, err := json.Marshal(body)
					if err != nil {
						t.Fatal(err)
					}
					request := httptest.NewRequest(method, "/api/core/v1"+path, strings.NewReader(string(raw)))
					request.Header.Set("Content-Type", "application/json")
					request.Header.Set("X-Synthetic-Identity", "admin")
					request.Header.Set("Idempotency-Key", "synthetic-role-permission-lookup")
					response := httptest.NewRecorder()
					app.ServeHTTP(response, request)
					if err := app.DB.Callback().Query().Remove(callback); err != nil {
						t.Fatal(err)
					}
					if applicationQueries != 2 {
						t.Fatalf("application queries = %d, want 2", applicationQueries)
					}
					if response.Code != status {
						t.Fatalf("got %d, want %d: %s", response.Code, status, response.Body)
					}
					assertAuthError(t, response, code)

					for i, after := range counts() {
						if after != before[i] {
							t.Errorf("%T row count changed from %d to %d", models[i], before[i], after)
						}
					}
					if originalRoleID != "" {
						var role Role
						if err := app.DB.First(&role, "id = ?", originalRoleID).Error; err != nil {
							t.Fatal(err)
						}
						if role.Name != "Original role" || role.Revision != 1 || len(role.Permissions) != 1 || role.Permissions[0] != originalPermission {
							t.Fatalf("failed update changed the role: %+v", role)
						}
					}
				})
			}
		})
	}
}
