package core

import (
	"context"
	"encoding/binary"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

func observedApp(t *testing.T) *App {
	t.Helper()
	a := testApp(t)
	a.Config.Mode = "test"
	a.Config.EnableLocal = false
	a.Config.SharedNASRoot = t.TempDir()
	a.runtimeObservation.config = a.Config
	if err := a.StartRuntimeObservation(context.Background()); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		_ = a.StopRuntimeObservation(ctx)
	})
	return a
}

func TestRuntimeObservationTwoInstancesMergeHistogramsAndAbsoluteSnapshots(t *testing.T) {
	a := observedApp(t)
	b, err := NewApp(a.Config, a.DB, a.Vault, a.Identity)
	if err != nil {
		t.Fatal(err)
	}
	if err = b.StartRuntimeObservation(context.Background()); err != nil {
		t.Fatal(err)
	}
	defer b.StopRuntimeObservation(context.Background())
	at := now().Add(-time.Minute)
	for range 100 {
		a.ObserveRuntimeHTTP(200, time.Millisecond, at)
	}
	b.ObserveRuntimeHTTP(503, 100*time.Millisecond, at)
	for _, app := range []*App{a, b, a, b} {
		if err := app.runtimeObservation.flush(context.Background(), false); err != nil {
			t.Fatal(err)
		}
	}
	day := at.In(auditShanghai).Format(time.DateOnly)
	out := nativeObservedAPI(a.Config, day, day)
	if out.State != "PARTIAL" || out.RequestCount == nil || *out.RequestCount != 101 || out.P95MS == nil || *out.P95MS != 1 || *out.SuccessRatio != float64(100)/101 || *out.ServerErrorRatio != float64(1)/101 {
		t.Fatalf("%+v", out)
	}
	if out.Observation.Coverage != "PARTIAL" || out.Observation.FirstObservedAt == nil {
		t.Fatal(out)
	}
	for _, app := range []*App{a, b} {
		var frame runtimeObservationDayFile
		if err := readRuntimeObservationJSON(app.runtimeObservation.root, day+".json", &frame); err != nil {
			t.Fatal(err)
		}
		var n uint64
		for i := range 128 {
			n += binary.LittleEndian.Uint64(frame.HTTP.Histogram[i*8:])
		}
		if n != uint64(frame.HTTP.Count) {
			t.Fatal("计数和直方图并非同一快照")
		}
	}
}

func TestRuntimeObservationShanghaiBoundaryUnknownStatusAndOverflow(t *testing.T) {
	a := observedApp(t)
	n := now().In(auditShanghai)
	midnight := time.Date(n.Year(), n.Month(), n.Day(), 0, 0, 0, 0, auditShanghai)
	a.ObserveRuntimeHTTP(0, time.Millisecond, midnight.Add(-time.Microsecond))
	a.ObserveRuntimeHTTP(200, 4*time.Minute, midnight)
	if err := a.runtimeObservation.flush(context.Background(), false); err != nil {
		t.Fatal(err)
	}
	before := midnight.Add(-time.Hour).Format(time.DateOnly)
	today := midnight.Format(time.DateOnly)
	old := nativeObservedAPI(a.Config, before, before)
	if old.RequestCount == nil || *old.RequestCount != 1 || *old.SuccessRatio != 0 {
		t.Fatalf("%+v", old)
	}
	current := nativeObservedAPI(a.Config, today, today)
	if current.RequestCount == nil || *current.RequestCount != 1 || current.P95MS != nil || *current.SuccessRatio != 1 {
		t.Fatalf("%+v", current)
	}
	history := nativeObservedAPI(a.Config, "2020-01-01", "2020-01-01")
	if history.State != "NOT_CONNECTED" || history.RequestCount != nil || history.P50MS != nil || history.Observation.FirstObservedAt != nil {
		t.Fatalf("%+v", history)
	}
}

func TestRuntimeObservationTraceNeverExpandsSQLAndExcludesInternal(t *testing.T) {
	a := observedApp(t)
	called := false
	fc := func() (string, int64) { called = true; panic("SQL与凭据绝不可展开") }
	l := runtimeObservationLogger{a.runtimeObservation}
	l.Trace(context.Background(), time.Now().Add(-time.Millisecond), fc, errors.New("secret SQL and password"))
	l.Trace(context.WithValue(context.Background(), runtimeObservationInternal{}, true), time.Now(), fc, nil)
	if called {
		t.Fatal("调用了SQL格式化器")
	}
	if err := a.runtimeObservation.flush(context.Background(), false); err != nil {
		t.Fatal(err)
	}
	day := now().In(auditShanghai).Format(time.DateOnly)
	out := nativeObservedQueries(a.Config, day, day)
	if out.State != "PARTIAL" || out.ErrorRatio == nil || *out.ErrorRatio != 1 {
		t.Fatalf("%+v", out)
	}
	// The flusher and metric reads do not recursively create SQL observations.
	again, err := readRuntimeObservation(a.Config, day, day, "SQL")
	if err != nil {
		t.Fatal(err)
	}
	if again.count != 1 {
		t.Fatalf("遥测自身被采集: %d", again.count)
	}
	if err := a.DB.Exec("SELECT 1").Error; err != nil {
		t.Fatal(err)
	}
	if err := a.runtimeObservation.flush(context.Background(), false); err != nil {
		t.Fatal(err)
	}
	again, err = readRuntimeObservation(a.Config, day, day, "SQL")
	if err != nil {
		t.Fatal(err)
	}
	if again.count != 2 || again.failed != 1 {
		t.Fatalf("实际GORM执行未按错误语义采集: %+v", again)
	}
}

func TestRuntimeObservationConcurrentSamplesAndFailureRecovery(t *testing.T) {
	a := observedApp(t)
	at := now().Add(-time.Second)
	var wg sync.WaitGroup
	for range 4 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for range 100 {
				a.ObserveRuntimeHTTP(200, 2*time.Millisecond, at)
			}
		}()
	}
	wg.Wait()
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := a.runtimeObservation.flush(ctx, false); err == nil {
		t.Fatal("取消的落库未报错")
	}
	if err := a.runtimeObservation.flush(context.Background(), false); err != nil {
		t.Fatal(err)
	}
	var epoch runtimeObservationEpoch
	if err := readRuntimeObservationJSON(a.runtimeObservation.root, "epoch.json", &epoch); err != nil {
		t.Fatal(err)
	}
	if !epoch.GapDetected {
		t.Fatal("写入失败后未保留断档事实")
	}
	day := at.In(auditShanghai).Format(time.DateOnly)
	if out := nativeObservedAPI(a.Config, day, day); out.RequestCount == nil || *out.RequestCount != 400 {
		t.Fatal(out)
	}
	if err := a.StopRuntimeObservation(context.Background()); err != nil {
		t.Fatal(err)
	}
	a.ObserveRuntimeHTTP(500, time.Second, now())
	if err := a.StopRuntimeObservation(context.Background()); err != nil {
		t.Fatal(err)
	}
	if out := nativeObservedAPI(a.Config, day, day); *out.RequestCount != 400 {
		t.Fatal(out)
	}
}

func TestRuntimeObservationRequiresSharedNASAndLeavesSchemaUnchanged(t *testing.T) {
	a := testApp(t)
	var before, after int64
	a.DB.Model(&SchemaMigration{}).Count(&before)
	if err := a.StartRuntimeObservation(context.Background()); err == nil {
		t.Fatal("没有SharedNAS不应创建替代存储")
	}
	a.ObserveRuntimeHTTP(200, time.Millisecond, now())
	if err := a.StopRuntimeObservation(context.Background()); err != nil {
		t.Fatal(err)
	}
	a.Config.Mode = "test"
	a.Config.EnableLocal = false
	a.Config.SharedNASRoot = t.TempDir()
	a.runtimeObservation.config = a.Config
	if err := a.StartRuntimeObservation(context.Background()); err != nil {
		t.Fatal(err)
	}
	if err := a.StopRuntimeObservation(context.Background()); err != nil {
		t.Fatal(err)
	}
	a.DB.Model(&SchemaMigration{}).Count(&after)
	if before != after {
		t.Fatal("观测擅自修改了迁移台账")
	}
	if a.DB.Migrator().HasTable("runtime_observation_days") {
		t.Fatal("观测擅自创建数据库表")
	}
	if _, err := NewApp(a.Config, a.DB, a.Vault, a.Identity); err != nil {
		t.Fatal(err)
	}
	var zero App
	zero.ObserveRuntimeHTTP(0, 0, now())
	if err := zero.StopRuntimeObservation(context.Background()); err != nil {
		t.Fatal(err)
	}
}

func TestRuntimeObservationRejectsMalformedAndSymlinkSnapshots(t *testing.T) {
	a := observedApp(t)
	at := now().Add(-time.Second)
	day := at.In(auditShanghai).Format(time.DateOnly)
	a.ObserveRuntimeHTTP(200, time.Millisecond, at)
	if err := a.runtimeObservation.flush(context.Background(), false); err != nil {
		t.Fatal(err)
	}
	var frame runtimeObservationDayFile
	if err := readRuntimeObservationJSON(a.runtimeObservation.root, day+".json", &frame); err != nil {
		t.Fatal(err)
	}
	original := frame
	frame.HTTP.Histogram = []byte{1}
	if err := writeRuntimeObservationJSON(a.runtimeObservation.root, day+".json", frame); err != nil {
		t.Fatal(err)
	}
	if out := nativeObservedAPI(a.Config, day, day); out.State != "UNAVAILABLE" {
		t.Fatal(out)
	}
	if err := writeRuntimeObservationJSON(a.runtimeObservation.root, day+".json", original); err != nil {
		t.Fatal(err)
	}
	frame = original
	frame.EpochID = "foreign"
	if err := writeRuntimeObservationJSON(a.runtimeObservation.root, day+".json", frame); err != nil {
		t.Fatal(err)
	}
	if out := nativeObservedAPI(a.Config, day, day); out.State != "UNAVAILABLE" {
		t.Fatal(out)
	}
	if err := writeRuntimeObservationJSON(a.runtimeObservation.root, day+".json", original); err != nil {
		t.Fatal(err)
	}
	outside := filepath.Join(t.TempDir(), "business.json")
	if err := os.WriteFile(outside, []byte("original-business"), 0600); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(a.Config.SharedNASRoot, runtimeObservationDirectory, a.runtimeObservation.id, "unsafe.json")
	if err := os.Symlink(outside, link); err == nil {
		if err := writeRuntimeObservationJSON(a.runtimeObservation.root, "unsafe.json", original); err == nil {
			t.Fatal("写入跟随符号链接")
		}
		var got runtimeObservationDayFile
		if err := readRuntimeObservationJSON(a.runtimeObservation.root, "unsafe.json", &got); err == nil {
			t.Fatal("读取跟随符号链接")
		}
		data, _ := os.ReadFile(outside)
		if string(data) != "original-business" {
			t.Fatal("业务文件被改写")
		}
	} else {
		t.Log("本机不具备创建符号链接权限，符号链接子项未执行")
	}
}

func TestRuntimeObservationAccessDenialsAre401403OnlyAndKeepAuditOnFailure(t *testing.T) {
	a := observedApp(t)
	at := now().Add(-time.Second)
	day := at.In(auditShanghai).Format(time.DateOnly)
	a.ObserveRuntimeHTTP(200, time.Millisecond, at)
	if err := a.runtimeObservation.flush(context.Background(), false); err != nil {
		t.Fatal(err)
	}
	if snapshot := currentAccessDenials(a.Config, day, auditEventFilters{}); snapshot.State != "PARTIAL" || snapshot.Count == nil || *snapshot.Count != 0 {
		t.Fatal(snapshot)
	}
	for _, status := range []int{401, 403, 404, 429, 0} {
		a.ObserveRuntimeHTTP(status, time.Millisecond, at)
	}
	if err := a.runtimeObservation.flush(context.Background(), false); err != nil {
		t.Fatal(err)
	}
	if snapshot := currentAccessDenials(a.Config, day, auditEventFilters{}); snapshot.Count == nil || *snapshot.Count != 2 {
		t.Fatal(snapshot)
	}
	if snapshot := currentAccessDenials(a.Config, day, auditEventFilters{actorID: "admin"}); snapshot.State != "UNATTRIBUTABLE" || snapshot.Count != nil {
		t.Fatal(snapshot)
	}
	if snapshot := currentAccessDenials(a.Config, "2020-01-01", auditEventFilters{}); snapshot.State != "NOT_CONNECTED" || snapshot.Count != nil {
		t.Fatal(snapshot)
	}
	app := auditDashboardTestApp(t, false)
	app.Config.SharedNASRoot = a.Config.SharedNASRoot
	app.Config.EnableLocal = false
	out := currentMetricsRead(t, app, "/statistics/audit-summary?date="+day, "admin", "X-Ops-Audit-Metrics", "management", 200)
	if out["access_denials"].(map[string]any)["count"] != float64(2) {
		t.Fatal(out)
	}
	var frame runtimeObservationDayFile
	if err := readRuntimeObservationJSON(a.runtimeObservation.root, day+".json", &frame); err != nil {
		t.Fatal(err)
	}
	frame.HTTP.DeniedCount = nil
	if err := writeRuntimeObservationJSON(a.runtimeObservation.root, day+".json", frame); err != nil {
		t.Fatal(err)
	}
	out = currentMetricsRead(t, app, "/statistics/audit-summary?date="+day, "admin", "X-Ops-Audit-Metrics", "management", 200)
	denied := out["access_denials"].(map[string]any)
	if denied["state"] != "UNAVAILABLE" || denied["count"] != nil || out["totals"] == nil {
		t.Fatal(out)
	}
}
