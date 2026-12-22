package logging

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"
)

func config(t *testing.T) Config {
	t.Helper()
	base := t.TempDir()
	return Config{LocalOnly: true, Root: filepath.Join(base, "active"), ArchiveDir: filepath.Join(base, "archive"), Env: "sit", ProjectName: "synthetic", AppName: "synthetic", Timezone: "UTC", MaxBytes: 4096, Debug: true, IncludeEvent: true, IncludeRequestID: true}
}
func logger(t *testing.T, c Config) *Logger {
	t.Helper()
	l, e := New(c)
	if e != nil {
		t.Fatal(e)
	}
	t.Cleanup(func() { _ = l.Close() })
	return l
}
func rows(t *testing.T, path string) []map[string]any {
	t.Helper()
	f, e := os.Open(path)
	if e != nil {
		t.Fatal(e)
	}
	defer f.Close()
	out := []map[string]any{}
	s := bufio.NewScanner(f)
	for s.Scan() {
		var r map[string]any
		if e = json.Unmarshal(s.Bytes(), &r); e != nil {
			t.Fatal(e)
		}
		out = append(out, r)
	}
	if e = s.Err(); e != nil {
		t.Fatal(e)
	}
	return out
}
func TestJSONLevelsTimeAndFilenames(t *testing.T) {
	c := config(t)
	l := logger(t, c)
	l.clock = func() time.Time { return time.Date(2026, 11, 10, 1, 2, 3, 456789000, time.UTC) }
	for _, lv := range []Level{Debug, Info, Warn, Error} {
		if e := l.Log(lv, Started, strings.Repeat("a", 32)); e != nil {
			t.Fatal(e)
		}
		r := rows(t, l.path(lv))
		if len(r) != 1 || r[0]["timestamp"] != "2026-11-10 01:02:03:456" || r[0]["level"] != string(lv) || r[0]["project_name"] != "synthetic" {
			t.Fatal(r)
		}
	}
	for _, name := range []string{"debug.log", "info.log", "warn.log", "error.log"} {
		if _, e := os.Stat(filepath.Join(c.Directory(), name)); e != nil {
			t.Fatal(e)
		}
	}
}
func TestProdDebugAndMinimalFields(t *testing.T) {
	c := config(t)
	c.Env = "prod"
	c.IncludeEvent = false
	c.IncludeRequestID = false
	l := logger(t, c)
	if e := l.Log(Debug, Started, ""); e != nil {
		t.Fatal(e)
	}
	if _, e := os.Stat(l.path(Debug)); !os.IsNotExist(e) {
		t.Fatal("prod debug created")
	}
	if e := l.Log(Info, Started, ""); e != nil {
		t.Fatal(e)
	}
	if len(rows(t, l.path(Info))[0]) != 3 {
		t.Fatal("unapproved extra fields")
	}
}
func TestConfigRejectsUnapprovedOrInvalid(t *testing.T) {
	for _, mode := range []string{"environment", "name", "size", "timezone", "archive", "production", "relative_archive", "root"} {
		t.Run(mode, func(t *testing.T) {
			c := config(t)
			coreMode := "local"
			switch mode {
			case "environment":
				c.Env = "production"
			case "name":
				c.ProjectName = "../secret"
			case "size":
				c.MaxBytes = 1_000_000_000
			case "timezone":
				c.Timezone = "missing/zone"
			case "archive":
				c.ArchiveDir = c.Directory()
			case "production":
				coreMode = "production"
			case "relative_archive":
				c.LocalOnly = false
				c.Root = "/service/logs/app"
				c.ArchiveDir = "relative-archive"
			case "root":
				c.LocalOnly = false
				c.OperationsConfirmationRef = "ops-record-1"
			}
			if c.Validate(coreMode) == nil {
				t.Fatal("invalid config accepted")
			}
		})
	}
}

func TestProjectPolicyDoesNotRequireInventedOperationsApproval(t *testing.T) {
	c := config(t)
	c.LocalOnly = false
	c.Root = "/service/logs/app"
	c.ArchiveDir = path.Join("/service/logs/archive", c.Env, c.ProjectName, c.AppName)
	c.OperationsConfirmationRef = ""
	if err := c.Validate("production"); err != nil {
		t.Fatal(err)
	}
	// Validate only; no company path access, creation or real mount/ELK action.
	if !filepath.IsAbs(c.Directory()) {
		calls := 0
		l, err := newLogger(c, func(string) error { calls++; return nil })
		if l != nil || err == nil || err.Error() != "LOGGING_PATH_INVALID" || calls != 0 {
			t.Fatal("formal Linux path reinterpreted on this host", err, calls)
		}
	}
}

func TestProductionArchiveRejectsHostAbsoluteOtherPath(t *testing.T) {
	c := config(t)
	c.LocalOnly = false
	c.Root = "/service/logs/app"
	c.ArchiveDir = t.TempDir()
	if c.Validate("production") == nil {
		t.Fatal("arbitrary host absolute archive accepted")
	}
}

func TestProductionArchivePathValidation(t *testing.T) {
	for _, env := range []string{"prod", "sandbox", "uat", "sit"} {
		t.Run(env, func(t *testing.T) {
			c := config(t)
			c.LocalOnly = false
			c.Root = "/service/logs/app"
			c.Env, c.ProjectName, c.AppName = env, "ops-platform", "ops-core"
			c.ArchiveDir = path.Join("/service/logs/archive", env, c.ProjectName, c.AppName)
			if err := c.Validate("production"); err != nil {
				t.Fatal(err)
			}
			for name, archive := range map[string]string{
				"tmp":                 "/tmp/ops-core-archive",
				"var_log":             "/var/log/other",
				"other_root":          "/service/logs/other",
				"other_project":       path.Join("/service/logs/archive", env, "other", c.AppName),
				"other_app":           path.Join("/service/logs/archive", env, c.ProjectName, "other"),
				"other_env":           path.Join("/service/logs/archive", "other-env", c.ProjectName, c.AppName),
				"relative":            "archive/ops-core",
				"active":              path.Join(c.Root, env, c.ProjectName, c.AppName),
				"active_child":        path.Join(c.Root, env, c.ProjectName, c.AppName, "archive"),
				"traversal_out":       c.ArchiveDir + "/../../other",
				"traversal_back":      c.ArchiveDir + "/../ops-core",
				"traversal_prefix":    "/tmp/.." + c.ArchiveDir,
				"dot_alias":           c.ArchiveDir + "/.",
				"duplicate_separator": strings.Replace(c.ArchiveDir, "/archive/", "/archive//", 1),
				"trailing_separator":  c.ArchiveDir + "/",
				"case_alias":          strings.Replace(c.ArchiveDir, "/service/", "/Service/", 1),
				"backslash_alias":     strings.ReplaceAll(c.ArchiveDir, "/", `\`),
				"mixed_separators":    strings.Replace(c.ArchiveDir, "/archive/", `/archive\`, 1),
				"drive_qualified":     "C:" + c.ArchiveDir,
				"unc_alias":           "/" + c.ArchiveDir,
			} {
				t.Run(name, func(t *testing.T) {
					bad := c
					bad.ArchiveDir = archive
					if bad.Validate("production") == nil {
						t.Fatal("unapproved archive path accepted")
					}
					calls := 0
					l, err := newLogger(bad, func(string) error { calls++; return nil })
					if l != nil || err == nil || calls != 0 {
						t.Fatal("invalid archive reached directory creation", err, calls)
					}
				})
			}
			// A valid but different environment must also be refused.
			c.ArchiveDir = path.Join("/service/logs/archive", "sit", c.ProjectName, c.AppName)
			c.Env = "prod"
			if c.Validate("production") == nil {
				t.Fatal("cross-environment archive accepted")
			}
		})
	}
	// These aliases clean to the authorized directory: cleaning alone is unsafe.
	want := "/service/logs/archive/prod/ops-platform/ops-core"
	for _, alias := range []string{want + "/../ops-core", "/tmp/.." + want, want + "/."} {
		if path.Clean(alias) != want {
			t.Fatal("fixture does not exercise a cleaned-path alias")
		}
	}
}

func TestLocalOnlyArchiveRemainsCustomAndSeparate(t *testing.T) {
	c := config(t)
	if err := c.Validate("test"); err != nil {
		t.Fatal(err)
	}
	l := logger(t, c)
	if err := l.Log(Info, Started, ""); err != nil {
		t.Fatal(err)
	}
	for _, archive := range []string{c.Directory(), filepath.Join(c.Directory(), "child"), filepath.Join(c.Directory(), "..", c.AppName)} {
		bad := c
		bad.ArchiveDir = archive
		if bad.Validate("test") == nil {
			t.Fatal("archive alias inside active directory accepted")
		}
	}
}

func TestLoggingExampleFragmentsValidate(t *testing.T) {
	for name, mode := range map[string]string{"logging.fragment.example.json": "production", "logging.local.fragment.example.json": "local"} {
		t.Run(name, func(t *testing.T) {
			raw, err := os.ReadFile(filepath.Join("..", "..", "config", name))
			if err != nil {
				t.Fatal(err)
			}
			var fixture struct {
				Logging Config `json:"logging"`
			}
			if err := json.Unmarshal(raw, &fixture); err != nil {
				t.Fatal(err)
			}
			if err := fixture.Logging.Validate(mode); err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestArchiveRenameDoesNotOverwrite(t *testing.T) {
	dir := t.TempDir()
	from, to := filepath.Join(dir, "active.log"), filepath.Join(dir, "archive.log")
	for name, body := range map[string]string{from: "new-record\n", to: "old-record\n"} {
		if err := os.WriteFile(name, []byte(body), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if archiveFile(from, to) == nil {
		t.Fatal("existing archive overwritten")
	}
	for name, want := range map[string]string{from: "new-record\n", to: "old-record\n"} {
		got, err := os.ReadFile(name)
		if err != nil || string(got) != want {
			t.Fatal("rename failure changed existing data", err)
		}
	}
	target := filepath.Join(dir, "unused-archive.log")
	if err := archiveFile(from, target); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(from); !os.IsNotExist(err) {
		t.Fatal("source still present after rename", err)
	}
	if got, err := os.ReadFile(target); err != nil || string(got) != "new-record\n" {
		t.Fatal("rename lost record", err)
	}
}
func TestEnvironmentAndTimezone(t *testing.T) {
	for _, env := range []string{"prod", "sandbox", "uat", "sit"} {
		t.Run(env, func(t *testing.T) {
			c := config(t)
			c.Env = env
			c.Timezone = "Asia/Shanghai"
			l := logger(t, c)
			l.clock = func() time.Time { return time.Date(2026, 11, 10, 1, 2, 3, 0, time.UTC) }
			if e := l.Log(Info, Started, ""); e != nil {
				t.Fatal(e)
			}
			if rows(t, l.path(Info))[0]["timestamp"] != "2026-11-10 09:02:03:000" {
				t.Fatal("wrong timezone")
			}
		})
	}
}
func TestSensitiveInputsNeverAppear(t *testing.T) {
	c := config(t)
	l := logger(t, c)
	for _, secret := range []string{"Cookie=synth-cookie", "Bearer synth-access", "refresh_token=synth-refresh", "id_token=synth-jwt", "client_secret=synth-secret", "password=synth-password", "Authorization: synth-auth", "code=synth-code", "session_secret=synth-session", "database_password=synth-db"} {
		if e := l.Log(Error, Event(secret), secret); e != nil {
			t.Fatal(e)
		}
	}
	b, e := os.ReadFile(l.path(Error))
	if e != nil {
		t.Fatal(e)
	}
	if strings.Contains(string(b), "synth-") {
		t.Fatal("secret leaked")
	}
	for _, r := range rows(t, l.path(Error)) {
		if r["event"] != "redacted" {
			t.Fatal(r)
		}
	}
	if l.Log(Level("Cookie=synth"), Started, "") == nil {
		t.Fatal("invalid level accepted")
	}
}
func TestDateSizeAndRestartRotation(t *testing.T) {
	c := config(t)
	c.MaxBytes = 350
	l := logger(t, c)
	day := time.Date(2026, 11, 10, 12, 0, 0, 0, time.UTC)
	l.clock = func() time.Time { return day }
	for i := 0; i < 8; i++ {
		if e := l.Log(Info, Started, ""); e != nil {
			t.Fatal(e)
		}
	}
	day = day.Add(24 * time.Hour)
	if e := l.Log(Info, Stopped, ""); e != nil {
		t.Fatal(e)
	}
	if e := l.Close(); e != nil {
		t.Fatal(e)
	}
	l = logger(t, c)
	if e := l.Log(Info, Started, ""); e != nil {
		t.Fatal(e)
	}
	if e := l.Close(); e != nil {
		t.Fatal(e)
	}
	count := 0
	paths, e := filepath.Glob(filepath.Join(c.ArchiveDir, "*.log"))
	if e != nil {
		t.Fatal(e)
	}
	paths = append(paths, filepath.Join(c.Directory(), "info.log"))
	if len(paths) < 3 {
		t.Fatal("no rotation")
	}
	for _, path := range paths {
		st, e := os.Stat(path)
		if e != nil || st.Size() >= c.MaxBytes {
			t.Fatal("size bound", st, e)
		}
		count += len(rows(t, path))
	}
	if count != 10 {
		t.Fatal("lost/duplicated records", count)
	}
}
func TestRotationExactBoundaryAndExistingOversized(t *testing.T) {
	c := config(t)
	l := logger(t, c)
	if e := l.Log(Info, Started, ""); e != nil {
		t.Fatal(e)
	}
	out := l.files[Info]
	l.config.MaxBytes = out.size * 2
	if e := l.Log(Info, Started, ""); e != nil {
		t.Fatal(e)
	}
	paths, _ := filepath.Glob(filepath.Join(c.ArchiveDir, "*.log"))
	if len(paths) != 1 {
		t.Fatal("equal boundary not rotated")
	}
	_ = l.Close()
	c.MaxBytes = 300
	path := filepath.Join(c.Directory(), "info.log")
	f, e := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0600)
	if e != nil {
		t.Fatal(e)
	}
	_, _ = f.Write([]byte(strings.Repeat("x", 400)))
	_ = f.Close()
	before, _ := os.ReadFile(path)
	if _, e = New(c); e == nil || e.Error() != "LOGGING_EXISTING_FILE_TOO_LARGE" {
		t.Fatal("oversize not rejected", e)
	}
	after, _ := os.ReadFile(path)
	if string(after) != string(before) {
		t.Fatal("oversize modified")
	}
	c.MaxBytes = 4096
	if _, e = New(c); e == nil || e.Error() != "LOGGING_INCOMPLETE_FILE" {
		t.Fatal("partial tail not rejected", e)
	}
	after, _ = os.ReadFile(path)
	if string(after) != string(before) {
		t.Fatal("incomplete line repaired")
	}

}
func TestConcurrentRecords(t *testing.T) {
	c := config(t)
	c.MaxBytes = 1 << 20
	l := logger(t, c)
	var wg sync.WaitGroup
	for i := 0; i < 20; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := 0; j < 25; j++ {
				if e := l.Log(Info, RequestCompleted, ""); e != nil {
					t.Error(e)
				}
			}
		}()
	}
	wg.Wait()
	if len(rows(t, l.path(Info))) != 500 {
		t.Fatal("lost concurrency")
	}
}

type failedFile struct {
	file
	short       bool
	syncFailure bool
}

func (f failedFile) Write(b []byte) (int, error) {
	if f.syncFailure {
		return f.file.Write(b)
	}
	if f.short {
		return len(b) / 2, nil
	}
	return 0, errors.New("synth-private-disk-error")
}
func (f failedFile) Sync() error {
	if f.syncFailure {
		return errors.New("synth-private-sync-error")
	}
	return f.file.Sync()
}
func TestWriteFailurePoisonsAndNeverLeaks(t *testing.T) {
	for _, mode := range []string{"disk", "short", "sync"} {
		t.Run(mode, func(t *testing.T) {
			l := logger(t, config(t))
			out := l.files[Error]
			out.file = failedFile{file: out.file, short: mode == "short", syncFailure: mode == "sync"}
			e := l.Log(Error, OperationFailed, "")
			if e == nil || strings.Contains(e.Error(), "private") {
				t.Fatal(e)
			}
			if mode == "sync" && e.Error() != "LOGGING_SYNC_FAILED" {
				t.Fatal("sync fault not reached", e)
			}
			if l.Log(Error, Started, "").Error() != "LOGGING_FAILED" {
				t.Fatal("failure retried")
			}
		})
	}
}
func TestDirectoryAndRotationFailuresPreserveFile(t *testing.T) {
	c := config(t)
	bad := filepath.Join(t.TempDir(), "blocked")
	if e := os.WriteFile(bad, []byte("fixture"), 0600); e != nil {
		t.Fatal(e)
	}
	c.Root = bad
	if _, e := New(c); e == nil || strings.Contains(e.Error(), bad) {
		t.Fatal("directory failure")
	}
	c = config(t)
	l := logger(t, c)
	_ = l.Log(Info, Started, "")
	before, _ := os.ReadFile(l.path(Info))
	l.files[Info].date = "old"
	l.archiveDir = filepath.Join(bad, "archive")
	if e := l.Log(Info, Stopped, ""); e == nil {
		t.Fatal("rotation failure hidden")
	}
	after, _ := os.ReadFile(l.path(Info))
	if string(before) != string(after) {
		t.Fatal("active lost on rotation failure")
	}
}

func TestDirectoryPermissionFailureIsSafeAndHasNoFallback(t *testing.T) {
	c := config(t)
	calls := 0
	l, err := newLogger(c, func(path string) error {
		calls++
		return fmt.Errorf("synthetic-private-directory %s: %w", path, os.ErrPermission)
	})
	if l != nil || err == nil || err.Error() != "LOGGING_DIRECTORY_UNAVAILABLE" || calls != 1 {
		t.Fatal("permission denial was hidden or retried", err, calls)
	}
	for _, path := range []string{c.Root, c.Directory(), c.ArchiveDir, filepath.Join(c.Directory(), ".writer.lock")} {
		if _, statErr := os.Lstat(path); !os.IsNotExist(statErr) {
			t.Fatal("permission failure created output or acquired lock", path, statErr)
		}
	}
	if strings.Contains(err.Error(), "private") || strings.Contains(err.Error(), c.Root) {
		t.Fatal("permission error leaked path")
	}
}
func TestExclusiveLockAndRestart(t *testing.T) {
	c := config(t)
	l := logger(t, c)
	if _, e := New(c); e == nil {
		t.Fatal("second writer accepted")
	}
	if e := l.Close(); e != nil {
		t.Fatal(e)
	}
	l = logger(t, c)
	if e := l.Log(Info, Started, ""); e != nil {
		t.Fatal(e)
	}
}
func TestLoggingProcessHelper(t *testing.T) {
	raw := os.Getenv("OPS_CORE_SYNTHETIC_LOGGING_CONFIG")
	if raw == "" {
		t.Skip("child-only fixture")
	}
	var c Config
	if e := json.Unmarshal([]byte(raw), &c); e != nil {
		t.Fatal(e)
	}
	l, e := New(c)
	if e != nil {
		os.Exit(17)
	}
	defer l.Close()
	if e = l.Log(Info, Started, ""); e != nil {
		t.Fatal(e)
	}
	if os.Getenv("OPS_CORE_SYNTHETIC_LOGGING_HOLD") == "1" {
		println("READY")
		time.Sleep(30 * time.Second)
	}
}
func TestTwoProcessesIsolationAndCrashRestart(t *testing.T) {
	c := config(t)
	raw, _ := json.Marshal(c)
	first := exec.Command(os.Args[0], "-test.run=^TestLoggingProcessHelper$")
	first.Env = append(os.Environ(), "OPS_CORE_SYNTHETIC_LOGGING_CONFIG="+string(raw), "OPS_CORE_SYNTHETIC_LOGGING_HOLD=1")
	pipe, e := first.StderrPipe()
	if e != nil {
		t.Fatal(e)
	}
	if e = first.Start(); e != nil {
		t.Fatal(e)
	}
	defer func() { _ = first.Process.Kill(); _ = first.Wait() }()
	ready := make(chan bool, 1)
	go func() {
		s := bufio.NewScanner(pipe)
		for s.Scan() {
			if s.Text() == "READY" {
				ready <- true
				return
			}
		}
		ready <- false
	}()
	select {
	case ok := <-ready:
		if !ok {
			t.Fatal("child failed")
		}
	case <-time.After(10 * time.Second):
		t.Fatal("child timeout")
	}
	run := func(c Config) error {
		b, _ := json.Marshal(c)
		p := exec.Command(os.Args[0], "-test.run=^TestLoggingProcessHelper$")
		p.Env = append(os.Environ(), "OPS_CORE_SYNTHETIC_LOGGING_CONFIG="+string(b), "OPS_CORE_SYNTHETIC_LOGGING_HOLD=0")
		return p.Run()
	}
	if e = run(c); e == nil {
		t.Fatal("same-dir second process accepted")
	}
	other := c
	other.AppName = "synthetic-node2"
	if e = run(other); e != nil {
		t.Fatal("isolated second process failed", e)
	}
	if e = first.Process.Kill(); e != nil {
		t.Fatal(e)
	}
	_ = first.Wait()
	if e = run(c); e != nil {
		t.Fatal("crash did not release lock", e)
	}
	if len(rows(t, filepath.Join(c.Directory(), "info.log"))) != 2 || len(rows(t, filepath.Join(other.Directory(), "info.log"))) != 1 {
		t.Fatal("process output mismatch")
	}
	t.Logf("independent logger process pid=%d; second isolated process and crash restart verified", first.Process.Pid)
}
func TestTimestampPattern(t *testing.T) {
	l := logger(t, config(t))
	_ = l.Log(Info, Started, "")
	v := rows(t, l.path(Info))[0]["timestamp"].(string)
	if !regexp.MustCompile(`^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}:\d{3}$`).MatchString(v) {
		t.Fatal(v)
	}
}
func TestHTTPObservationVersionAndRouteAllowlist(t *testing.T) {
	c := config(t)
	l := logger(t, c)
	mux := http.NewServeMux()
	mux.HandleFunc("GET /download/{rest...}", func(http.ResponseWriter, *http.Request) {})
	version := strings.Repeat("a", 40)
	for _, tc := range []struct{ method, path, version, route string }{
		{"GET", "/download/secret?credential=secret", version, "/download/{rest...}"},
		{"GET", "/secret/../unregistered?credential=secret", "unsafe-version-secret", ""},
		{"SECRET", "/download/secret", "unversioned", ""},
	} {
		if err := l.LogHTTP(Info, RequestCompleted, "", mux, httptest.NewRequest(tc.method, tc.path, nil), 200, 12*time.Millisecond, 33, tc.version); err != nil {
			t.Fatal(err)
		}
		logRows := rows(t, filepath.Join(c.Directory(), "info.log"))
		last := logRows[len(logRows)-1]
		if last["route_template"] != tc.route && !(tc.route == "" && last["route_template"] == nil) {
			t.Fatal(last)
		}
		if (tc.version == version && last["source_version"] != version) || (tc.version != version && last["source_version"] != nil) {
			t.Fatal(last)
		}
		if last["duration_ms"] != float64(12) || last["response_bytes"] != float64(33) || strings.Contains(strings.ToLower(fmt.Sprint(last)), "secret") {
			t.Fatal(last)
		}
	}
}
