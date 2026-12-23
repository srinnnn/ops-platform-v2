// Package logging writes only bounded, allowlisted operational records. It is
// deliberately separate from database business audit and accepts no raw errors.
package logging

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
	_ "time/tzdata"
)

type Level string

const (
	Debug Level = "DEBUG"
	Info  Level = "INFO"
	Warn  Level = "WARN"
	Error Level = "ERROR"
)

type Event string

const (
	Started          Event = "started"
	Stopped          Event = "stopped"
	StartupFailed    Event = "startup_failed"
	OperationFailed  Event = "operation_failed"
	RequestCompleted Event = "request_completed"
	RequestRejected  Event = "request_rejected"
	DependencyFailed Event = "dependency_failed"
	Redacted         Event = "redacted"
)

type Config struct {
	LocalOnly                 bool   `json:"local_only"`
	Root                      string `json:"root"`
	Env                       string `json:"env"`
	ProjectName               string `json:"project_name"`
	AppName                   string `json:"app_name"`
	ArchiveDir                string `json:"archive_dir"`
	Timezone                  string `json:"timezone"`
	MaxBytes                  int64  `json:"max_bytes"`
	Debug                     bool   `json:"debug"`
	OperationsConfirmationRef string `json:"operations_confirmation_ref"`
	IncludeEvent              bool   `json:"include_event"`
	IncludeRequestID          bool   `json:"include_request_id"`
}

var segment = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$`)
var errWriterLockHeld = errors.New("LOGGING_WRITER_LOCK_HELD")
var requestID = regexp.MustCompile(`^[a-f0-9]{32}$`)

func safeName(s string) bool {
	return segment.MatchString(s) && !strings.Contains(strings.ToUpper(s), "REQUIRED") && !strings.Contains(strings.ToUpper(s), "PENDING") && !strings.Contains(strings.ToUpper(s), "REPLACE")
}
func (c Config) Directory() string { return filepath.Join(c.Root, c.Env, c.ProjectName, c.AppName) }
func (c Config) Validate(coreMode string) error {
	if coreMode != "local" && coreMode != "test" && coreMode != "production" {
		return errors.New("LOGGING_MODE_INVALID")
	}
	if c.LocalOnly && coreMode == "production" {
		return errors.New("LOCAL_LOGGING_FORBIDDEN")
	}
	if c.Env != "prod" && c.Env != "sandbox" && c.Env != "uat" && c.Env != "sit" {
		return errors.New("LOGGING_ENV_INVALID")
	}
	if !safeName(c.ProjectName) || !safeName(c.AppName) || c.MaxBytes < 256 || c.MaxBytes >= 1_000_000_000 {
		return errors.New("LOGGING_CONFIG_INVALID")
	}
	if c.Root == "" || c.ArchiveDir == "" || c.Timezone == "" {
		return errors.New("LOGGING_PATH_OR_TIMEZONE_REQUIRED")
	}
	if _, e := time.LoadLocation(c.Timezone); e != nil {
		return errors.New("LOGGING_TIMEZONE_INVALID")
	}
	// The user permits project-defined log policy. The optional reference records
	// that policy; it neither grants nor proves a mount or collector integration.
	if !c.LocalOnly {
		// Formal paths name the Linux deployment namespace, even when a config
		// is validated on Windows. Require canonical, case-sensitive slash paths;
		// do not clean away traversal or accept host drive/UNC/backslash aliases.
		if path.Clean(c.Root) != "/service/logs/app" || c.Root != "/service/logs/app" {
			return errors.New("LOGGING_COMPANY_ROOT_REQUIRED")
		}
		expected := path.Join("/service/logs/archive", c.Env, c.ProjectName, c.AppName)
		if path.Clean(c.ArchiveDir) != expected || c.ArchiveDir != expected {
			return errors.New("LOGGING_COMPANY_ARCHIVE_REQUIRED")
		}
	}
	active, e := filepath.Abs(c.Directory())
	if e != nil {
		return errors.New("LOGGING_PATH_INVALID")
	}
	archive, e := filepath.Abs(c.ArchiveDir)
	if e != nil {
		return errors.New("LOGGING_PATH_INVALID")
	}
	// Archives are never placed under the active collector directory. Project
	// policy and actual collector ingestion are tracked separately.
	rel, e := filepath.Rel(active, archive)
	if e == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return errors.New("LOGGING_ARCHIVE_MUST_BE_SEPARATE")
	}
	return nil
}

// HTTPDetail contains only measurements and constants selected by the server.
type HTTPDetail struct {
	Method   string `json:"method"`
	Route    string `json:"route_template,omitempty"`
	Status   int    `json:"status_code,omitempty"`
	Duration int64  `json:"duration_ms"`
	Bytes    int64  `json:"response_bytes"`
	Version  string `json:"source_version,omitempty"`
}

var buildSHA = regexp.MustCompile(`^[0-9a-f]{40}$`)

func httpMethod(method string) string {
	switch method {
	case "GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "CONNECT", "TRACE":
		return method
	}
	return "OTHER"
}

type record struct {
	*HTTPDetail
	*LoginDetail
	Timestamp    string `json:"timestamp"`
	Level        Level  `json:"level"`
	ProjectName  string `json:"project_name"`
	Event        Event  `json:"event,omitempty"`
	RequestID    string `json:"request_id,omitempty"`
	Operation    string `json:"operation,omitempty"`
	StorageKey   string `json:"storage_key,omitempty"`
	ExecutionRef string `json:"execution_ref,omitempty"`
	ErrorCode    string `json:"error_code,omitempty"`
	Failures     int    `json:"failure_count,omitempty"`
	Recovered    int    `json:"recovered_count,omitempty"`
}

// MaintenanceDetail is the closed field set allowed on a failed recovery or
// cleanup record. It never carries driver text, paths or secret material.
type MaintenanceDetail struct {
	Operation    string
	StorageKey   string
	ExecutionRef string
	ErrorCode    string
	Failures     int
	Recovered    int
}

var (
	operationName = regexp.MustCompile(`^[a-z][a-z0-9]*(?:[._-][a-z0-9]+){0,5}$`)
	errorCodeName = regexp.MustCompile(`^[A-Z][A-Z0-9_]{0,63}$`)
)

func (d MaintenanceDetail) allowed() bool {
	if !operationName.MatchString(d.Operation) {
		return false
	}
	if d.StorageKey != "" && !requestID.MatchString(d.StorageKey) {
		return false
	}
	if d.ExecutionRef != "" && !requestID.MatchString(d.ExecutionRef) {
		return false
	}
	if d.ErrorCode != "" && !errorCodeName.MatchString(d.ErrorCode) {
		return false
	}
	return d.Failures >= 0 && d.Recovered >= 0
}

type file interface {
	io.Writer
	Sync() error
	Close() error
	Stat() (os.FileInfo, error)
}
type output struct {
	file file
	size int64
	date string
}
type Logger struct {
	mu             sync.Mutex
	config         Config
	activeDir      string
	archiveDir     string
	location       *time.Location
	clock          func() time.Time
	files          map[Level]*output
	lock           *os.File
	closed, failed bool
}

func New(c Config) (*Logger, error) {
	return newLogger(c, makeDirectory)
}

// The private seam permits permission-denial tests without changing host ACLs.
func newLogger(c Config, ensureDirectory func(string) error) (*Logger, error) {
	return openLogger(c, c.Directory(), c.ArchiveDir, ensureDirectory)
}

func openLogger(c Config, activeDir, archiveDir string, ensureDirectory func(string) error) (*Logger, error) {
	mode := "production"
	if c.LocalOnly {
		mode = "local"
	}
	if e := c.Validate(mode); e != nil {
		return nil, e
	}
	// A POSIX company path is not a fully qualified native Windows path. Pure
	// config validation is portable; never reinterpret it as a current-drive
	// directory when opening files. LocalOnly keeps native temporary paths.
	if !c.LocalOnly && !filepath.IsAbs(c.Directory()) {
		return nil, errors.New("LOGGING_PATH_INVALID")
	}
	loc, _ := time.LoadLocation(c.Timezone)
	// Caller owns these directories. Reject symlinks in the complete ancestry.
	if e := ensureDirectory(activeDir); e != nil {
		return nil, errors.New("LOGGING_DIRECTORY_UNAVAILABLE")
	}
	if e := ensureDirectory(archiveDir); e != nil {
		return nil, errors.New("LOGGING_ARCHIVE_DIRECTORY_UNAVAILABLE")
	}
	lk, e := lockDirectory(activeDir)
	if errors.Is(e, errWriterLockHeld) {
		return nil, errWriterLockHeld
	}
	if e != nil {
		return nil, errors.New("LOGGING_DIRECTORY_IN_USE_OR_UNAVAILABLE")
	}
	l := &Logger{config: c, activeDir: activeDir, archiveDir: archiveDir, location: loc, clock: time.Now, files: map[Level]*output{}, lock: lk}
	for _, level := range []Level{Debug, Info, Warn, Error} {
		if level == Debug && (!c.Debug || c.Env == "prod") {
			continue
		}
		if e = l.open(level); e != nil {
			_ = l.Close()
			return nil, e
		}
	}
	return l, nil
}
func makeDirectory(path string) error {
	abs, e := filepath.Abs(path)
	if e != nil {
		return e
	}
	// Validate ancestors both before and after MkdirAll, including existing files.
	check := func() error {
		for p := abs; ; p = filepath.Dir(p) {
			st, e := os.Lstat(p)
			if e == nil && (st.Mode()&os.ModeSymlink != 0 || !st.IsDir()) {
				return errors.New("invalid directory")
			}
			if e != nil && !os.IsNotExist(e) {
				return e
			}
			if filepath.Dir(p) == p {
				break
			}
		}
		return nil
	}
	if e = check(); e != nil {
		return e
	}
	if e = os.MkdirAll(abs, 0700); e != nil {
		return e
	}
	return check()
}
func (l *Logger) path(level Level) string {
	return filepath.Join(l.activeDir, strings.ToLower(string(level))+".log")
}
func (l *Logger) open(level Level) error {
	p := l.path(level)
	st, e := os.Lstat(p)
	if e == nil && (!st.Mode().IsRegular() || st.Mode()&os.ModeSymlink != 0) {
		return errors.New("LOGGING_FILE_INVALID")
	}
	if e != nil && !os.IsNotExist(e) {
		return errors.New("LOGGING_FILE_UNAVAILABLE")
	}
	f, e := os.OpenFile(p, os.O_CREATE|os.O_RDWR|os.O_APPEND, 0600)
	if e != nil {
		return errors.New("LOGGING_FILE_UNAVAILABLE")
	}
	st, e = f.Stat()
	if e != nil {
		_ = f.Close()
		return errors.New("LOGGING_FILE_UNAVAILABLE")
	}
	if st.Size() >= l.config.MaxBytes {
		_ = f.Close()
		return errors.New("LOGGING_EXISTING_FILE_TOO_LARGE")
	}
	// A crash/partial write may leave an incomplete final line. Preserve it for
	// operator investigation instead of concatenating new JSON or repairing it.
	if st.Size() > 0 {
		var tail [1]byte
		if _, e = f.ReadAt(tail[:], st.Size()-1); e != nil {
			_ = f.Close()
			return errors.New("LOGGING_FILE_UNAVAILABLE")
		}
		if tail[0] != '\n' {
			_ = f.Close()
			return errors.New("LOGGING_INCOMPLETE_FILE")
		}
	}
	l.files[level] = &output{file: f, size: st.Size(), date: st.ModTime().In(l.location).Format("2006-01-02")}
	return nil
}
func allowedEvent(e Event) bool {
	switch e {
	case LoginDiagnostic, Started, Stopped, StartupFailed, OperationFailed, RequestCompleted, RequestRejected, DependencyFailed, Redacted:
		return true
	}
	return false
}
func (l *Logger) Log(level Level, event Event, id string) error {
	return l.log(level, event, id, MaintenanceDetail{}, false, nil)
}

// LogMaintenance writes a closed maintenance failure record. Detail that fails
// validation is dropped instead of being written, so no caller can widen the
// schema at runtime.
func (l *Logger) LogMaintenance(level Level, event Event, detail MaintenanceDetail) error {
	return l.log(level, event, "", detail, true, nil)
}

func (l *Logger) log(level Level, event Event, id string, detail MaintenanceDetail, withDetail bool, login *LoginDetail) error {
	return l.writeRecord(level, event, id, detail, withDetail, login, nil)
}

// LogHTTP takes the live mux, so callers cannot supply a URL as a route template.
func (l *Logger) LogHTTP(level Level, event Event, id string, mux *http.ServeMux, req *http.Request, status int, elapsed time.Duration, bytes int64, version string) error {
	detail := &HTTPDetail{Method: httpMethod(req.Method), Status: status, Duration: elapsed.Milliseconds(), Bytes: bytes}
	if buildSHA.MatchString(version) {
		detail.Version = version
	}
	if mux != nil {
		_, pattern := mux.Handler(req)
		method, route, ok := strings.Cut(pattern, " ")
		// Automatic redirects may return a URL path instead of a registered pattern.
		if ok && httpMethod(method) != "OTHER" && strings.HasPrefix(route, "/") {
			detail.Route = route
		}
	}
	return l.writeRecord(level, event, id, MaintenanceDetail{}, false, nil, detail)
}

func (l *Logger) writeRecord(level Level, event Event, id string, detail MaintenanceDetail, withDetail bool, login *LoginDetail, observation *HTTPDetail) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.closed {
		return errors.New("LOGGING_CLOSED")
	}
	if l.failed {
		return errors.New("LOGGING_FAILED")
	}
	switch level {
	case Debug, Info, Warn, Error:
	default:
		return errors.New("LOGGING_LEVEL_INVALID")
	}
	if level == Debug && (!l.config.Debug || l.config.Env == "prod") {
		return nil
	}
	if !allowedEvent(event) {
		event = Redacted
	}
	if id != "" && !requestID.MatchString(id) {
		id = ""
		event = Redacted
	}
	now := l.clock().In(l.location)
	r := record{Level: level, ProjectName: l.config.ProjectName}
	// Go's fixed millisecond layout uses .000; company convention uses :SSS.
	r.Timestamp = now.Format("2006-01-02 15:04:05") + fmt.Sprintf(":%03d", now.Nanosecond()/1_000_000)
	if l.config.IncludeEvent {
		if event != Redacted {
			r.HTTPDetail = observation
		}
		r.Event = event
	}
	if l.config.IncludeRequestID {
		r.RequestID = id
	}
	if login != nil && event == LoginDiagnostic && l.config.IncludeEvent && login.allowed() {
		if !l.config.IncludeRequestID {
			login.Correlation = ""
		}
		r.LoginDetail = login
	}
	if withDetail && detail.allowed() {
		r.Operation = detail.Operation
		r.StorageKey = detail.StorageKey
		r.ExecutionRef = detail.ExecutionRef
		r.ErrorCode = detail.ErrorCode
		r.Failures = detail.Failures
		r.Recovered = detail.Recovered
	}
	data, _ := json.Marshal(r)
	data = append(data, '\n')
	if int64(len(data)) >= l.config.MaxBytes {
		return errors.New("LOGGING_RECORD_TOO_LARGE")
	}
	out := l.files[level]
	if out.size > 0 && (out.date != now.Format("2006-01-02") || out.size+int64(len(data)) >= l.config.MaxBytes) {
		if e := l.rotate(level); e != nil {
			l.failed = true
			return e
		}
		out = l.files[level]
	}
	n, e := out.file.Write(data)
	out.size += int64(n)
	if e != nil || n != len(data) {
		l.failed = true
		return errors.New("LOGGING_WRITE_FAILED")
	}
	if e = out.file.Sync(); e != nil {
		l.failed = true
		return errors.New("LOGGING_SYNC_FAILED")
	}
	out.date = now.Format("2006-01-02")
	return nil
}
func (l *Logger) rotate(level Level) error {
	out := l.files[level]
	if e := out.file.Sync(); e != nil {
		return errors.New("LOGGING_SYNC_FAILED")
	}
	if e := out.file.Close(); e != nil {
		return errors.New("LOGGING_CLOSE_FAILED")
	}
	b := make([]byte, 16)
	if _, e := rand.Read(b); e != nil {
		return errors.New("LOGGING_ROTATION_FAILED")
	}
	name := strings.ToLower(string(level)) + "." + out.date + "." + hex.EncodeToString(b) + ".log"
	target := filepath.Join(l.archiveDir, name)
	// Atomic non-overwriting rename; cross-volume archives fail closed without
	// a copy/truncate or duplicate hard-link window.
	if e := archiveFile(l.path(level), target); e != nil {
		return errors.New("LOGGING_ROTATION_FAILED")
	}
	return l.open(level)
}
func (l *Logger) Close() error {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.closed {
		return nil
	}
	l.closed = true
	var failed bool
	for _, out := range l.files {
		if e := out.file.Sync(); e != nil {
			failed = true
		}
		if e := out.file.Close(); e != nil {
			failed = true
		}
	}
	if l.lock != nil {
		if e := l.lock.Close(); e != nil {
			failed = true
		}
	}
	if failed {
		return errors.New("LOGGING_CLOSE_FAILED")
	}
	return nil
}
