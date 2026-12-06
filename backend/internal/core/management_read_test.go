package core

import (
	"encoding/json"
	"errors"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"gorm.io/gorm"
)

func mrPaths(bid string) []string {
	return []string{"/brands/" + bid + "/application-openings", "/employees/user/brand-memberships?brand_id=" + bid, "/employees/user/brands/" + bid + "/module-memberships"}
}

func mrItems(t *testing.T, out map[string]any) []map[string]any {
	t.Helper()
	values, ok := out["items"].([]any)
	if !ok {
		t.Fatalf("missing items array: %#v", out)
	}
	items := make([]map[string]any, 0, len(values))
	for _, v := range values {
		row, ok := v.(map[string]any)
		if !ok {
			t.Fatal("invalid item")
		}
		items = append(items, row)
	}
	return items
}

func mrItem(t *testing.T, rows []map[string]any, field, id string) map[string]any {
	t.Helper()
	for _, row := range rows {
		if row[field] == id {
			return row
		}
	}
	t.Fatalf("missing %s=%s in %#v", field, id, rows)
	return nil
}

func mrUpdate(t *testing.T, a *App, model any, where string, value any, updates map[string]any) {
	t.Helper()
	if err := a.DB.Model(model).Where(where, value).Updates(updates).Error; err != nil {
		t.Fatal(err)
	}
}

func TestManagementReadOpeningProjectionAndVersion(t *testing.T) {
	a := testApp(t)
	bid := mgSeed(t, a)
	if err := a.DB.Create(&Application{ID: "unconfigured", ModuleID: "P2", Name: "synthetic", Active: true, Revision: 19}).Error; err != nil {
		t.Fatal(err)
	}
	if err := a.DB.Create(&Application{ID: "closed", ModuleID: "P3", Name: "synthetic", Active: true, Revision: 20}).Error; err != nil {
		t.Fatal(err)
	}
	if err := a.DB.Create(&BrandApplication{BrandID: bid, ApplicationID: "closed", Active: false, Revision: 8}).Error; err != nil {
		t.Fatal(err)
	}
	mrUpdate(t, a, &Application{}, "id = ?", "daily", map[string]any{"active": false, "revision": 99})
	out := mgRequest(t, a, "GET", mrPaths(bid)[0], "admin", "", nil, 200)
	rows := mrItems(t, out)
	if len(rows) != 3 || out["next_cursor"] != nil {
		t.Fatal("wrong opening inventory", out)
	}
	daily := mrItem(t, rows, "application_id", "daily")
	if daily["configured"] != true || daily["enabled"] != true || daily["application_active"] != false || daily["revision"] != float64(1) || daily["brand_access_epoch"] != float64(1) {
		t.Fatal("global state conflated with relation", daily)
	}
	closed := mrItem(t, rows, "application_id", "closed")
	if closed["enabled"] != false || closed["revision"] != float64(8) || closed["application_active"] != true {
		t.Fatal("closed config lost", closed)
	}
	empty := mrItem(t, rows, "application_id", "unconfigured")
	if empty["configured"] != false || empty["enabled"] != nil || empty["revision"] != nil {
		t.Fatal("missing relation fabricated", empty)
	}
	filtered := mrItems(t, mgRequest(t, a, "GET", mrPaths(bid)[0]+"?module_id=P2", "admin", "", nil, 200))
	if len(filtered) != 1 || filtered[0]["application_id"] != "unconfigured" {
		t.Fatal("module filter lost", filtered)
	}
}

func TestManagementReadMembershipProjection(t *testing.T) {
	a := testApp(t)
	bid := mgSeed(t, a)
	paths := mrPaths(bid)
	mrUpdate(t, a, &Employee{}, "id = ?", "user", map[string]any{"revision": 99})
	brand := mgRequest(t, a, "GET", paths[1], "admin", "", nil, 200)
	if brand["configured"] != true || brand["active"] != true || brand["effective"] != true || brand["revision"] != float64(1) || brand["brand_epoch"] != float64(1) || brand["current_brand_access_epoch"] != float64(1) {
		t.Fatal("wrong brand relation", brand)
	}
	mods := mrItems(t, mgRequest(t, a, "GET", paths[2], "admin", "", nil, 200))
	if len(mods) != 4 {
		t.Fatal("expected four module projections", mods)
	}
	p1 := mrItem(t, mods, "module_id", "P1")
	if p1["effective"] != true || p1["revision"] != float64(1) {
		t.Fatal("independent module revision lost", p1)
	}
	p2 := mrItem(t, mods, "module_id", "P2")
	if p2["configured"] != false || p2["active"] != nil || p2["brand_epoch"] != nil || p2["revision"] != nil || p2["effective"] != false {
		t.Fatal("missing module fabricated as revoked", p2)
	}
	if err := a.DB.Delete(&BrandMembership{}, "employee_id = ? AND brand_id = ?", "user", bid).Error; err != nil {
		t.Fatal(err)
	}
	brand = mgRequest(t, a, "GET", paths[1], "admin", "", nil, 200)
	if brand["configured"] != false || brand["active"] != nil || brand["brand_epoch"] != nil || brand["revision"] != nil || brand["effective"] != false {
		t.Fatal("missing brand relation fabricated", brand)
	}
	mods = mrItems(t, mgRequest(t, a, "GET", paths[2], "admin", "", nil, 200))
	if p := mrItem(t, mods, "module_id", "P1"); p["configured"] != true || p["active"] != true || p["effective"] != false {
		t.Fatal("missing parent promoted child", p)
	}
}

func TestManagementReadInactiveAndEpochHistory(t *testing.T) {
	for _, mode := range []string{"employee_disabled", "brand_disabled", "old_epoch", "parent_disabled", "module_disabled"} {
		t.Run(mode, func(t *testing.T) {
			a := testApp(t)
			bid := mgSeed(t, a)
			paths := mrPaths(bid)
			switch mode {
			case "employee_disabled":
				mrUpdate(t, a, &Employee{}, "id = ?", "user", map[string]any{"status": "INACTIVE"})
			case "brand_disabled":
				mrUpdate(t, a, &Brand{}, "id = ?", bid, map[string]any{"status": "INACTIVE"})
			case "old_epoch":
				mrUpdate(t, a, &Brand{}, "id = ?", bid, map[string]any{"epoch": 2, "revision": 3})
			case "parent_disabled":
				mrUpdate(t, a, &BrandMembership{}, "brand_id = ?", bid, map[string]any{"active": false})
			case "module_disabled":
				mrUpdate(t, a, &ModuleMembership{}, "brand_id = ?", bid, map[string]any{"active": false})
			}
			mgRequest(t, a, "GET", paths[0], "admin", "", nil, 200)
			brand := mgRequest(t, a, "GET", paths[1], "admin", "", nil, 200)
			if mode != "module_disabled" && brand["effective"] != false {
				t.Fatal("inactive brand relation effective", brand)
			}
			child := mrItem(t, mrItems(t, mgRequest(t, a, "GET", paths[2], "admin", "", nil, 200)), "module_id", "P1")
			if child["effective"] != false || child["configured"] != true || child["revision"] != float64(1) {
				t.Fatal("inactive child/history wrong", child)
			}
			if mode == "old_epoch" && (child["active"] != true || child["brand_epoch"] != float64(1) || child["current_brand_access_epoch"] != float64(2)) {
				t.Fatal("history overwritten", child)
			}
		})
	}
}

func TestManagementReadScopeAndMissingResources(t *testing.T) {
	a := testApp(t)
	bid := mgSeed(t, a)
	mgAllow(t, a, bid, 1, nil, []string{"employee.grant.manage"})
	for _, path := range mrPaths(bid) {
		mgRequest(t, a, "GET", path, "", "", nil, 401)
		mgRequest(t, a, "GET", path, "user", "", nil, 403)
	}
	// App-scoped delegation is not a brand-wide or target-employee grant.
	for _, path := range mrPaths("other-brand") {
		mgRequest(t, a, "GET", path, "user", "", nil, 403)
		mgRequest(t, a, "GET", path, "admin", "", nil, 404)
	}
	for _, path := range mrPaths(bid)[1:] {
		mgRequest(t, a, "GET", strings.Replace(path, "/user/", "/absent/", 1), "admin", "", nil, 404)
		mgRequest(t, a, "GET", strings.Replace(path, "/user/", "/absent/", 1), "user", "", nil, 403)
	}
	other := Brand{ID: "other-brand", Name: "synthetic", Status: "ACTIVE", Epoch: 7, Revision: 1}
	if err := a.DB.Create(&other).Error; err != nil {
		t.Fatal(err)
	}
	row := mgRequest(t, a, "GET", mrPaths(other.ID)[1], "admin", "", nil, 200)
	if row["configured"] != false || row["brand_id"] != other.ID {
		t.Fatal("cross-brand membership leaked", row)
	}
	mrUpdate(t, a, &Employee{}, "id = ?", "admin", map[string]any{"status": "INACTIVE"})
	for _, path := range mrPaths(bid) {
		mgRequest(t, a, "GET", path, "admin", "", nil, 401)
	}
}

func TestManagementReadValidationAndCursorReplay(t *testing.T) {
	a := testApp(t)
	bid := mgSeed(t, a)
	paths := mrPaths(bid)
	for _, path := range []string{paths[0] + "?limit=0", paths[0] + "?limit=101", paths[0] + "?limit=no", paths[0] + "?module_id=P5", paths[0] + "?limit=1&limit=2", paths[0] + "?cursor=tampered", paths[0] + "?unknown=1", paths[2] + "?module_id=P5", paths[2] + "?limit=-1", paths[2] + "?cursor=tampered", "/employees/user/brand-memberships", paths[1] + "&brand_id=other", paths[1] + "&cursor=bad"} {
		mgRequest(t, a, "GET", path, "admin", "", nil, 422)
	}
	first := mgRequest(t, a, "GET", paths[2]+"?limit=1", "admin", "", nil, 200)
	cursor, ok := first["next_cursor"].(string)
	if !ok || cursor == "" {
		t.Fatal("missing cursor", first)
	}
	continued := paths[2] + "?limit=1&cursor=" + url.QueryEscape(cursor)
	mgRequest(t, a, "GET", continued, "admin", "", nil, 200)
	mgRequest(t, a, "GET", continued, "admin", "", nil, 409)
	for _, change := range []string{"brand", "employee", "module", "caller", "epoch", "limit"} {
		t.Run(change, func(t *testing.T) {
			first := mgRequest(t, a, "GET", paths[2]+"?limit=1", "admin", "", nil, 200)
			cursor := first["next_cursor"].(string)
			path := paths[2] + "?limit=1&cursor=" + url.QueryEscape(cursor)
			actor := "admin"
			switch change {
			case "brand":
				if err := a.DB.Create(&Brand{ID: "cursor-other", Name: "synthetic", Status: "ACTIVE", Epoch: 1, Revision: 1}).Error; err != nil {
					t.Fatal(err)
				}
				path = strings.Replace(path, bid, "cursor-other", 1)
			case "employee":
				path = strings.Replace(path, "/user/", "/admin/", 1)
			case "module":
				path += "&module_id=P1"
			case "caller":
				if err := a.DB.Create(&Employee{ID: "admin-two", Name: "synthetic", Status: "ACTIVE", Superadmin: true, Revision: 1}).Error; err != nil {
					t.Fatal(err)
				}
				a.Identity.(*SyntheticIdentity).Principals["admin-two"] = Principal{Subject: "admin-two", Kind: "employee", EmployeeID: "admin-two"}
				actor = "admin-two"
			case "epoch":
				mrUpdate(t, a, &Brand{}, "id = ?", bid, map[string]any{"epoch": 3, "revision": 4})
			case "limit":
				path = strings.Replace(path, "limit=1", "limit=2", 1)
			}
			mgRequest(t, a, "GET", path, actor, "", nil, 422)
		})
	}
	first = mgRequest(t, a, "GET", paths[2]+"?limit=1", "admin", "", nil, 200)
	cursor = first["next_cursor"].(string)
	mrUpdate(t, a, &Employee{}, "id = ?", "admin", map[string]any{"superadmin": false, "revision": 2})
	mgRequest(t, a, "GET", paths[2]+"?limit=1&cursor="+url.QueryEscape(cursor), "admin", "", nil, 403)
}

func TestManagementReadDatabaseFailuresAreNotEmpty(t *testing.T) {
	for _, tc := range []struct {
		name, table string
		index       int
	}{{"A_brand", "brands", 0}, {"A_application", "applications", 0}, {"A_opening", "brand_applications", 0}, {"B1_employee", "employees", 1}, {"B1_parent", "brand_memberships", 1}, {"B2_modules", "module_memberships", 2}, {"B2_parent", "brand_memberships", 2}} {
		t.Run(tc.name, func(t *testing.T) {
			a := testApp(t)
			bid := mgSeed(t, a)
			hits := 0
			if err := a.DB.Callback().Query().Before("gorm:query").Register("test:read_failure", func(tx *gorm.DB) {
				matches := strings.Contains(tx.Statement.Table, tc.table)
				if tx.Statement.TableExpr != nil && strings.Contains(tx.Statement.TableExpr.SQL, tc.table) {
					matches = true
				}
				for _, join := range tx.Statement.Joins {
					if strings.Contains(join.Name, tc.table) {
						matches = true
					}
				}
				if matches {
					hits++
					tx.AddError(errors.New("synthetic-private-read-detail"))
				}
			}); err != nil {
				t.Fatal(err)
			}
			out := mgRequest(t, a, "GET", mrPaths(bid)[tc.index], "admin", "", nil, 503)
			if hits == 0 {
				t.Fatal("injection did not reach target table")
			}
			errBody, ok := out["error"].(map[string]any)
			if !ok || errBody["code"] != "DEPENDENCY_UNAVAILABLE" || errBody["outcome"] != "NOT_APPLIED" || errBody["retryable"] != false {
				t.Fatal("error classification/envelope", out)
			}
			raw, _ := json.Marshal(out)
			if strings.Contains(string(raw), "synthetic-private-read-detail") {
				t.Fatal("driver details leaked")
			}
		})
	}
}

func TestManagementReadNoBusinessDatabaseWrites(t *testing.T) {
	a := testApp(t)
	bid := mgSeed(t, a)
	var writes atomic.Int32
	for _, register := range []func(string, func(*gorm.DB)) error{a.DB.Callback().Create().Before("gorm:create").Register, a.DB.Callback().Update().Before("gorm:update").Register, a.DB.Callback().Delete().Before("gorm:delete").Register} {
		if err := register("test:read_only", func(tx *gorm.DB) {
			// The only permitted write is the operational once-only cursor ledger.
			if tx.Statement.Table != "cursor_consumptions" {
				writes.Add(1)
			}
		}); err != nil {
			t.Fatal(err)
		}
	}
	for _, path := range mrPaths(bid) {
		mgRequest(t, a, "GET", path, "admin", "", nil, 200)
	}
	first := mgRequest(t, a, "GET", mrPaths(bid)[2]+"?limit=1", "admin", "", nil, 200)
	mgRequest(t, a, "GET", mrPaths(bid)[2]+"?limit=1&cursor="+url.QueryEscape(first["next_cursor"].(string)), "admin", "", nil, 200)
	if writes.Load() != 0 {
		t.Fatal("GET caused database mutations", writes.Load())
	}
	var count int64
	if err := a.DB.Model(&BrandApplication{}).Where("brand_id = ?", bid).Count(&count).Error; err != nil || count != 1 {
		t.Fatal("read initialized missing opening", count, err)
	}
	if err := a.DB.Model(&ModuleMembership{}).Where("brand_id = ?", bid).Count(&count).Error; err != nil || count != 1 {
		t.Fatal("read initialized module projections", count, err)
	}
}

func TestManagementReadConcurrentUpdatesUseRealRevisions(t *testing.T) {
	a := testApp(t)
	bid := mgSeed(t, a)
	path := mrPaths(bid)[1]
	var wg sync.WaitGroup
	failures := make(chan string, 20)
	wg.Add(2)
	go func() {
		defer wg.Done()
		for i := int64(2); i <= 11; i++ {
			if err := a.DB.Model(&BrandMembership{}).Where("employee_id = ? AND brand_id = ?", "user", bid).Updates(map[string]any{"revision": i}).Error; err != nil {
				failures <- err.Error()
			}
		}
	}()
	go func() {
		defer wg.Done()
		for range 10 {
			r := httptest.NewRequest("GET", "/api/core/v1"+path, nil)
			r.Header.Set("X-Synthetic-Identity", "admin")
			w := httptest.NewRecorder()
			a.ServeHTTP(w, r)
			if w.Code != 200 {
				failures <- w.Body.String()
				continue
			}
			var out map[string]any
			if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
				failures <- err.Error()
				continue
			}
			rev, ok := out["revision"].(float64)
			if !ok || rev < 1 || rev > 11 {
				failures <- "fabricated revision"
			}
		}
	}()
	wg.Wait()
	close(failures)
	for err := range failures {
		t.Error(err)
	}
	out := mgRequest(t, a, "GET", path, "admin", "", nil, 200)
	if out["revision"] != float64(11) {
		t.Fatal("latest real relation revision missing", out)
	}
}

func TestManagementReadOpeningsKeysetPagesAndLastPage(t *testing.T) {
	a := testApp(t)
	bid := mgSeed(t, a)
	for _, id := range []string{"app-a", "app-b", "app-c", "app-z"} {
		if err := a.DB.Create(&Application{ID: id, ModuleID: "P2", Name: "synthetic-page", Active: true, Revision: 1}).Error; err != nil {
			t.Fatal(err)
		}
	}
	base := mrPaths(bid)[0] + "?limit=2"
	path := base
	seen := map[string]bool{}
	previous := ""
	for page := 0; page < 3; page++ {
		out := mgRequest(t, a, "GET", path, "admin", "", nil, 200)
		rows := mrItems(t, out)
		want := 2
		if page == 2 {
			want = 1
		}
		if len(rows) != want {
			t.Fatalf("page %d has %d items, want %d", page, len(rows), want)
		}
		for _, row := range rows {
			id := row["application_id"].(string)
			if seen[id] || id <= previous {
				t.Fatal("keyset duplicate/order violation", id, previous)
			}
			seen[id], previous = true, id
			if id != "daily" && (row["configured"] != false || row["enabled"] != nil || row["revision"] != nil) {
				t.Fatal("pagination fabricated config", row)
			}
		}
		if page > 0 {
			mgRequest(t, a, "GET", path, "admin", "", nil, 409)
		}
		if page == 2 {
			if out["next_cursor"] != nil {
				t.Fatal("last page did not terminate", out)
			}
			break
		}
		token, ok := out["next_cursor"].(string)
		if !ok || token == "" {
			t.Fatal("intermediate page missing cursor", out)
		}
		path = base + "&cursor=" + url.QueryEscape(token)
	}
	if len(seen) != 5 {
		t.Fatal("pagination omitted applications", seen)
	}
}

func TestManagementReadModuleUpdateAndEpochInterleavings(t *testing.T) {
	a := testApp(t)
	bid := mgSeed(t, a)
	base := mrPaths(bid)[2] + "?limit=1"
	first := mgRequest(t, a, "GET", base, "admin", "", nil, 200)
	// A new committed module relation between page requests must supply its own
	// real revision; a cursor is not a frozen business-data snapshot.
	if err := a.DB.Create(&ModuleMembership{Confirmed: true, EmployeeID: "user", BrandID: bid, ModuleID: "P2", Active: true, Epoch: 1, Revision: 9}).Error; err != nil {
		t.Fatal(err)
	}
	second := mgRequest(t, a, "GET", base+"&cursor="+url.QueryEscape(first["next_cursor"].(string)), "admin", "", nil, 200)
	rows := mrItems(t, second)
	if len(rows) != 1 || rows[0]["module_id"] != "P2" || rows[0]["configured"] != true || rows[0]["revision"] != float64(9) || rows[0]["effective"] != true {
		t.Fatal("interleaved module update/version lost", rows)
	}
	// Parent revision/validity is part of the cursor authorization context.
	mrUpdate(t, a, &BrandMembership{}, "brand_id = ?", bid, map[string]any{"active": false, "revision": 7})
	mgRequest(t, a, "GET", base+"&cursor="+url.QueryEscape(second["next_cursor"].(string)), "admin", "", nil, 422)
	fresh := mgRequest(t, a, "GET", base, "admin", "", nil, 200)
	if row := mrItems(t, fresh)[0]; row["active"] != true || row["effective"] != false || row["revision"] != float64(1) {
		t.Fatal("parent revision substituted for child", row)
	}
	mrUpdate(t, a, &Brand{}, "id = ?", bid, map[string]any{"epoch": 2, "revision": 3})
	mgRequest(t, a, "GET", base+"&cursor="+url.QueryEscape(fresh["next_cursor"].(string)), "admin", "", nil, 422)
	latest := mrItems(t, mgRequest(t, a, "GET", mrPaths(bid)[2], "admin", "", nil, 200))
	for _, module := range []string{"P1", "P2"} {
		row := mrItem(t, latest, "module_id", module)
		if row["active"] != true || row["brand_epoch"] != float64(1) || row["current_brand_access_epoch"] != float64(2) || row["effective"] != false {
			t.Fatal("epoch transition rewrote history", row)
		}
	}
	if mrItem(t, latest, "module_id", "P2")["revision"] != float64(9) {
		t.Fatal("module version replaced by parent/brand version")
	}
}

func TestManagementReadRevokedAdminCannotContinueOldCursor(t *testing.T) {
	for _, index := range []int{0, 2} {
		t.Run([]string{"openings", "unused", "modules"}[index], func(t *testing.T) {
			a := testApp(t)
			bid := mgSeed(t, a)
			if err := a.DB.Create(&Application{ID: "second-app", ModuleID: "P2", Name: "synthetic", Active: true, Revision: 1}).Error; err != nil {
				t.Fatal(err)
			}
			base := mrPaths(bid)[index] + "?limit=1"
			first := mgRequest(t, a, "GET", base, "admin", "", nil, 200)
			token, ok := first["next_cursor"].(string)
			if !ok || token == "" {
				t.Fatal("missing cursor", first)
			}
			mrUpdate(t, a, &Employee{}, "id = ?", "admin", map[string]any{"superadmin": false, "revision": 2})
			mgRequest(t, a, "GET", base+"&cursor="+url.QueryEscape(token), "admin", "", nil, 403)
		})
	}
}
