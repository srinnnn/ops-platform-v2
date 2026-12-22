package core

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestRuntimeObservationUnpublishedFailureDoesNotPoisonValidEpoch(t *testing.T) {
	a := observedApp(t)
	at := now().Add(-time.Second)
	day := at.In(auditShanghai).Format(time.DateOnly)
	a.ObserveRuntimeHTTP(200, time.Millisecond, at)
	if err := a.runtimeObservation.flush(context.Background(), false); err != nil {
		t.Fatal(err)
	}
	b, err := NewApp(a.Config, a.DB, a.Vault, a.Identity)
	if err != nil {
		t.Fatal(err)
	}
	var failing atomic.Bool
	failing.Store(true)
	b.runtimeObservation.writeJSON = func(root *os.Root, name string, value any) error {
		if name == "epoch.json" && failing.Load() {
			return errors.New("synthetic init failure")
		}
		return writeRuntimeObservationJSON(root, name, value)
	}
	if err := b.StartRuntimeObservation(context.Background()); err != nil {
		t.Fatal(err)
	}
	defer b.StopRuntimeObservation(context.Background())
	if err := b.runtimeObservation.flush(context.Background(), false); err == nil {
		t.Fatal("未复现初始化故障")
	}
	if out := nativeObservedAPI(a.Config, day, day); out.State != "PARTIAL" || out.RequestCount == nil || *out.RequestCount != 1 {
		t.Fatal(out)
	}
	failing.Store(false)
	b.ObserveRuntimeHTTP(500, time.Millisecond, at)
	if err := b.runtimeObservation.flush(context.Background(), false); err != nil {
		t.Fatal(err)
	}
	if out := nativeObservedAPI(a.Config, day, day); out.RequestCount == nil || *out.RequestCount != 2 {
		t.Fatal(out)
	}
}

func TestRuntimeObservationRejectsEveryMissingOrNullCounter(t *testing.T) {
	a := observedApp(t)
	at := now().Add(-time.Second)
	day := at.In(auditShanghai).Format(time.DateOnly)
	a.ObserveRuntimeHTTP(500, time.Millisecond, at)
	(runtimeObservationLogger{a.runtimeObservation}).Trace(context.Background(), time.Now().Add(-time.Millisecond), nil, errors.New("synthetic query failure"))
	if err := a.runtimeObservation.flush(context.Background(), false); err != nil {
		t.Fatal(err)
	}
	var frame runtimeObservationDayFile
	if err := readRuntimeObservationJSON(a.runtimeObservation.root, day+".json", &frame); err != nil {
		t.Fatal(err)
	}
	encoded, _ := json.Marshal(frame)
	for _, kind := range []string{"http", "sql"} {
		for _, field := range []string{"count", "count_2xx", "count_4xx", "count_5xx", "denied_count", "error_count", "histogram_version", "sequence"} {
			for _, missing := range []bool{true, false} {
				var raw map[string]any
				_ = json.Unmarshal(encoded, &raw)
				row := raw[kind].(map[string]any)
				if missing {
					delete(row, field)
				} else {
					row[field] = nil
				}
				if err := writeRuntimeObservationJSON(a.runtimeObservation.root, day+".json", raw); err != nil {
					t.Fatal(err)
				}
				if out := nativeObservedAPI(a.Config, day, day); out.State != "UNAVAILABLE" || out.RequestCount != nil {
					t.Fatalf("%s %s missing=%v: %+v", kind, field, missing, out)
				}
			}
		}
	}
	if err := writeRuntimeObservationJSON(a.runtimeObservation.root, day+".json", frame); err != nil {
		t.Fatal(err)
	}
	var epoch runtimeObservationEpoch
	if err := readRuntimeObservationJSON(a.runtimeObservation.root, "epoch.json", &epoch); err != nil {
		t.Fatal(err)
	}
	encoded, _ = json.Marshal(epoch)
	for _, field := range []string{"version", "sequence", "clean_stop", "gap_detected", "id", "started_at"} {
		for _, missing := range []bool{true, false} {
			var raw map[string]any
			_ = json.Unmarshal(encoded, &raw)
			if missing {
				delete(raw, field)
			} else {
				raw[field] = nil
			}
			if err := writeRuntimeObservationJSON(a.runtimeObservation.root, "epoch.json", raw); err != nil {
				t.Fatal(err)
			}
			if out := nativeObservedAPI(a.Config, day, day); out.State != "UNAVAILABLE" {
				t.Fatalf("epoch %s missing=%v", field, missing)
			}
		}
	}
	if err := writeRuntimeObservationJSON(a.runtimeObservation.root, "epoch.json", epoch); err != nil {
		t.Fatal(err)
	}
	if out := nativeObservedAPI(a.Config, day, day); out.State != "PARTIAL" || *out.ServerErrorRatio != 1 {
		t.Fatal(out)
	}
}

func TestRuntimeObservationEnumerates128EpochsWithout90DayProbes(t *testing.T) {
	a := observedApp(t)
	at := now().Add(-time.Second)
	day := at.In(auditShanghai).Format(time.DateOnly)
	a.ObserveRuntimeHTTP(200, time.Millisecond, at)
	if err := a.runtimeObservation.flush(context.Background(), false); err != nil {
		t.Fatal(err)
	}
	var frame runtimeObservationDayFile
	var epoch runtimeObservationEpoch
	if err := readRuntimeObservationJSON(a.runtimeObservation.root, day+".json", &frame); err != nil {
		t.Fatal(err)
	}
	if err := readRuntimeObservationJSON(a.runtimeObservation.root, "epoch.json", &epoch); err != nil {
		t.Fatal(err)
	}
	base, err := openRuntimeObservationRoot(a.Config, false)
	if err != nil {
		t.Fatal(err)
	}
	defer base.Close()
	for range 127 {
		id := newID()
		if err := base.Mkdir(id, 0700); err != nil {
			t.Fatal(err)
		}
		root, err := base.OpenRoot(id)
		if err != nil {
			t.Fatal(err)
		}
		e := epoch
		e.ID = id
		f := frame
		f.EpochID = id
		f.HTTP.EpochID = id
		f.SQL.EpochID = id
		if err := writeRuntimeObservationJSON(root, "epoch.json", e); err != nil {
			t.Fatal(err)
		}
		if err := writeRuntimeObservationJSON(root, day+".json", f); err != nil {
			t.Fatal(err)
		}
		root.Close()
	}
	var stats runtimeObservationReadStats
	started := time.Now()
	totals, err := scanRuntimeObservationsCount(context.Background(), a.Config, at.AddDate(0, 0, -89).In(auditShanghai).Format(time.DateOnly), day, &stats)
	if err != nil {
		t.Fatal(err)
	}
	if totals["HTTP"].count != 128 || stats.EpochFiles != 128 || stats.DayFiles != 128 {
		t.Fatal(stats, totals["HTTP"].count)
	}
	t.Logf("128轮次/90天：元数据%d + 实际日文件%d，双分布一次扫描，耗时%s", stats.EpochFiles, stats.DayFiles, time.Since(started))
}

func TestRuntimeObservationOptionalReaderTimeoutBoundedAndKeepsAudit(t *testing.T) {
	a := auditDashboardTestApp(t, false)
	block := make(chan struct{})
	defer close(block)
	var calls atomic.Int64
	a.runtimeObservation.scan = func(context.Context, Config, string, string) (map[string]runtimeObservationTotal, error) {
		calls.Add(1)
		<-block
		return emptyRuntimeObservationTotals(), nil
	}
	date := now().In(auditShanghai).Format(time.DateOnly)
	started := time.Now()
	out := currentMetricsRead(t, a, "/statistics/audit-summary?date="+date, "admin", "X-Ops-Audit-Metrics", "management", 200)
	if elapsed := time.Since(started); elapsed > 2*time.Second {
		t.Fatal(elapsed)
	}
	if out["totals"] == nil || out["access_denials"].(map[string]any)["state"] != "UNAVAILABLE" {
		t.Fatal(out)
	}
	var wg sync.WaitGroup
	for range 20 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, err := a.readRuntimeObservationWindow(context.Background(), date, date)
			if err == nil {
				t.Error("挂起reader不应无限并发")
			}
		}()
	}
	wg.Wait()
	if calls.Load() != 1 {
		t.Fatal("NAS并发不受限", calls.Load())
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := a.readRuntimeObservationWindow(ctx, date, date); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
}

func TestRuntimeObservationStatusUsesOneScanForBothDistributions(t *testing.T) {
	a := testApp(t)
	var calls atomic.Int64
	a.runtimeObservation.scan = func(context.Context, Config, string, string) (map[string]runtimeObservationTotal, error) {
		calls.Add(1)
		return emptyRuntimeObservationTotals(), nil
	}
	date := now().In(auditShanghai).Format(time.DateOnly)
	out := currentMetricsRead(t, a, "/admin/runtime-status?from="+date+"&to="+date, "admin", "", "", 200)
	if calls.Load() != 1 || out["api_metrics"] == nil || out["database_query_metrics"] == nil {
		t.Fatal(calls.Load(), out)
	}
}

func TestRuntimeObservationStartAndCountersDoNotWaitForNAS(t *testing.T) {
	a := testApp(t)
	a.Config.Mode = "test"
	a.Config.EnableLocal = false
	a.Config.SharedNASRoot = t.TempDir()
	o := a.runtimeObservation
	o.config = a.Config
	blocked := make(chan struct{})
	entered := make(chan struct{})
	var once sync.Once
	o.openRoot = func(c Config, create bool) (*os.Root, error) {
		once.Do(func() { close(entered) })
		<-blocked
		return openRuntimeObservationRoot(c, create)
	}
	started := time.Now()
	if err := a.StartRuntimeObservation(context.Background()); err != nil {
		t.Fatal(err)
	}
	if time.Since(started) > 250*time.Millisecond {
		t.Fatal("Start等待了NAS")
	}
	<-entered
	again := make(chan error, 1)
	go func() { again <- a.StartRuntimeObservation(context.Background()) }()
	select {
	case err := <-again:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(time.Second):
		t.Fatal("重复Start等待了NAS写锁")
	}
	done := make(chan struct{})
	go func() { a.ObserveRuntimeHTTP(200, time.Millisecond, now()); close(done) }()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("业务计数锁被NAS占用")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	if err := a.StopRuntimeObservation(ctx); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatal(err)
	}
	close(blocked)
}

func TestRuntimeObservationWritesOnlyChangedDays(t *testing.T) {
	a := testApp(t)
	a.Config.Mode = "test"
	a.Config.EnableLocal = false
	a.Config.SharedNASRoot = t.TempDir()
	o := a.runtimeObservation
	o.config = a.Config
	var mu sync.Mutex
	writes := map[string]int{}
	o.writeJSON = func(root *os.Root, name string, value any) error {
		err := writeRuntimeObservationJSON(root, name, value)
		if err == nil && name != "epoch.json" {
			mu.Lock()
			writes[name]++
			mu.Unlock()
		}
		return err
	}
	if err := a.StartRuntimeObservation(context.Background()); err != nil {
		t.Fatal(err)
	}
	defer a.StopRuntimeObservation(context.Background())
	at := now().Add(-time.Second)
	old := at.AddDate(0, 0, -1)
	a.ObserveRuntimeHTTP(200, time.Millisecond, old)
	a.ObserveRuntimeHTTP(200, time.Millisecond, at)
	if err := o.flush(context.Background(), false); err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	before := map[string]int{}
	for k, v := range writes {
		before[k] = v
	}
	mu.Unlock()
	if err := o.flush(context.Background(), false); err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	for k, v := range writes {
		if v != before[k] {
			t.Fatal("无样本重写了日文件", k, v)
		}
	}
	mu.Unlock()
	a.ObserveRuntimeHTTP(401, time.Millisecond, at)
	if err := o.flush(context.Background(), false); err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	defer mu.Unlock()
	for name, n := range writes {
		expected := before[name]
		if strings.HasPrefix(name, at.In(auditShanghai).Format(time.DateOnly)) {
			expected++
		}
		if n != expected {
			t.Fatal(name, n, expected)
		}
	}
}
