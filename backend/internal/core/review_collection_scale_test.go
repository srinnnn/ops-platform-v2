package core

import (
	"context"
	"fmt"
	"net/http/httptest"
	"net/url"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/logger"
)

type reviewScaleTrace struct {
	logger.Interface
	statements, rows, workspaceRows int64
}

// Count rows returned to GORM, not storage engine page reads. Keep SQL
// formatting out of the separate latency and allocation samples.
func (l *reviewScaleTrace) Trace(_ context.Context, _ time.Time, query func() (string, int64), _ error) {
	sql, rows := query()
	l.statements++
	if rows > 0 && strings.HasPrefix(sql, "SELECT") {
		l.rows += rows
		if strings.Contains(sql, "service_task_workspaces") {
			l.workspaceRows += rows
		}
	}
}

func TestReviewCollectionHistoricalOwnerBatches(t *testing.T) {
	a, s := seedReviewCollection(t, "p4-bape-price-verification")
	// These owners no longer have employee rows or bindings. They still have
	// scoped history, but none of it should count as a verified conclusion.
	const past = reviewCollectionBatchSize + 1
	for i := 0; i < past; i++ {
		id, owner := fmt.Sprintf("old-%03d", i), fmt.Sprintf("former-%03d", i)
		data := reviewFixture(id, s)
		data.Identity.EmployeeID = owner
		addReviewFixture(t, a, s, id, data, false)
		mrUpdate(t, a, &serviceTaskWorkspace{}, "task_id = ?", id, map[string]any{
			"employee_id": owner, "employee_scope": s.key("employee", owner),
		})
	}
	addReviewFixture(t, a, s, "current", reviewFixture("current", s), true)
	summary := reviewPath(s, "/summary")
	stats := mgRequest(t, a, "GET", summary, "admin", "", nil, 200)
	if stats["total"] != float64(past+1) || stats["result_count"] != float64(1) {
		t.Fatal("historical workspaces lost or counted as verified results", stats)
	}
	trace := &reviewScaleTrace{Interface: a.DB.Logger}
	a.DB = a.DB.Session(&gorm.Session{Logger: trace})
	items := mrItems(t, mgRequest(t, a, "GET", reviewPath(s, "")+"&employee_id=former-000", "admin", "", nil, 200))
	if len(items) != 1 || items[0]["task_id"] != "old-000" || items[0]["binding_state"] != "NOT_BOUND" || trace.workspaceRows != 1 {
		t.Fatal("employee scope did not select exactly one historical workspace")
	}
	mgRequest(t, a, "GET", reviewPath(s, "/old-000")+"&employee_id=user", "admin", "", nil, 404)
}

// Run alone with -count=1 -v -run '^TestReviewCollectionScale$' for
// process allocation measurements. Timing is diagnostic, not a CI threshold.
func TestReviewCollectionScale(t *testing.T) {
	if testing.Short() {
		t.Skip("scale measurement")
	}
	const targets, samples = 20, 20
	a, s := seedReviewCollection(t, "p4-bape-price-verification")
	for i := 0; i < targets; i++ {
		id := fmt.Sprintf("task-%02d", i)
		data := reviewFixture(id, s)
		data.ExecutionID = "execution-" + id
		addReviewFixture(t, a, s, id, data, true)
		if err := a.DB.Model(&serviceTaskBinding{}).Where("id = ?", bindingID(s.service, id)).Update("execution_id", data.ExecutionID).Error; err != nil {
			t.Fatal(err)
		}
		ex := Execution{ID: data.ExecutionID, EmployeeID: "user", BrandID: s.brand, SourceApplication: "ops-p4-review", Kind: "EMPLOYEE_AGENT", State: "EXECUTION_COMPLETED", Revision: 1, Envelope: map[string]any{"task_id": id, "application_id": s.app}}
		if err := a.DB.Create(&ex).Error; err != nil {
			t.Fatal(err)
		}
	}
	other := s
	other.brand = "synthetic-other-brand"
	list := reviewPath(s, "") + "&limit=10"
	detail := reviewPath(s, "/task-00")
	summary := reviewPath(s, "/summary")
	for _, path := range []string{list, detail, summary} {
		mgRequest(t, a, "GET", path, "user", "", nil, 403)
	}
	history := 0
	for _, size := range []int{0, 128, 1024} {
		for ; history < size; history++ {
			id := fmt.Sprintf("z-other-%04d", history)
			addReviewFixture(t, a, other, id, reviewFixture(id, other), true)
		}
		first := mgRequest(t, a, "GET", list, "admin", "", nil, 200)
		next := list + "&cursor=" + url.QueryEscape(first["next_cursor"].(string))
		second := mgRequest(t, a, "GET", next, "admin", "", nil, 200)
		for page, result := range []map[string]any{first, second} {
			items := mrItems(t, result)
			if len(items) != 10 {
				t.Fatalf("unexpected page size: %d", len(items))
			}
			for i, item := range items {
				if item["task_id"] != fmt.Sprintf("task-%02d", targets-1-page*10-i) || item["brand_id"] != s.brand || item["outcome"] != "PASS" {
					t.Fatal("unexpected task, brand or result")
				}
			}
		}
		mgRequest(t, a, "GET", next, "admin", "", nil, 409)
		if row := mgRequest(t, a, "GET", detail, "admin", "", nil, 200); row["execution_id"] != "execution-task-00" || row["outcome"] != "PASS" {
			t.Fatal("detail lost the original execution")
		}
		if stats := mgRequest(t, a, "GET", summary, "admin", "", nil, 200); stats["total"] != float64(targets) || stats["result_count"] != float64(targets) || stats["exception_count"] != float64(0) {
			t.Fatal("summary changed with unrelated brand history")
		}
		if size > 0 {
			mgRequest(t, a, "GET", reviewPath(s, "/z-other-0000"), "admin", "", nil, 404)
		}
		for _, endpoint := range []struct{ label, path string }{{"list", list}, {"detail", detail}, {"summary", summary}} {
			db := a.DB
			trace := &reviewScaleTrace{Interface: db.Logger}
			a.DB = db.Session(&gorm.Session{Logger: trace})
			mgRequest(t, a, "GET", endpoint.path, "admin", "", nil, 200)
			a.DB = db
			maxRows := int64(targets + 1) // The target summaries and one distinct owner.
			if endpoint.label == "detail" {
				maxRows = 1
			}
			if trace.statements > 35 || trace.workspaceRows > maxRows {
				t.Fatalf("%s: check batch loading and workspace scope, SQL=%d workspace_rows=%d", endpoint.label, trace.statements, trace.workspaceRows)
			}
			var elapsed [samples]time.Duration
			var before, after runtime.MemStats
			runtime.GC()
			runtime.ReadMemStats(&before)
			for i := range elapsed {
				req := httptest.NewRequest("GET", "/api/core/v1"+endpoint.path, nil)
				req.Header.Set("X-Synthetic-Identity", "admin")
				w := httptest.NewRecorder()
				start := time.Now()
				a.ServeHTTP(w, req)
				elapsed[i] = time.Since(start)
				if w.Code != 200 {
					t.Fatalf("%s status %d", endpoint.label, w.Code)
				}
			}
			runtime.ReadMemStats(&after)
			slices.Sort(elapsed[:])
			t.Logf("target=%d other=%d %s SQL=%d rows=%d workspace_rows=%d samples=%d p95=%s bytes/request=%d allocs/request=%d", targets, size, endpoint.label, trace.statements, trace.rows, trace.workspaceRows, samples, elapsed[(95*samples+99)/100-1], (after.TotalAlloc-before.TotalAlloc)/samples, (after.Mallocs-before.Mallocs)/samples)
		}
	}
}
