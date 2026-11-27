package main

import (
	"fmt"
	"io"
	"net/http"
	"sync"
	"sync/atomic"

	"github.com/srinnnn/ops-core/internal/logging"
)

// Only closed event names and a server-generated request ID enter application
// logs. Request URLs, headers, bodies, response bodies and driver errors do not.
type serviceLogs struct {
	logger      *logging.Logger
	stderr      io.Writer
	failed      func()
	once        sync.Once
	unavailable atomic.Bool
}

// Preserve actionable startup codes without printing paths or raw OS errors.
func loggingStartupFailure(err error) error {
	switch err.Error() {
	case "LOGGING_MOUNT_INVALID", "LOGGING_POD_IP_INVALID", "LOGGING_MOUNT_NOT_READY",
		"LOGGING_DIRECTORY_UNAVAILABLE", "LOGGING_ARCHIVE_DIRECTORY_UNAVAILABLE",
		"LOGGING_DIRECTORY_IN_USE_OR_UNAVAILABLE", "LOGGING_WRITER_LOCK_HELD",
		"LOGGING_FILE_INVALID", "LOGGING_FILE_UNAVAILABLE", "LOGGING_EXISTING_FILE_TOO_LARGE", "LOGGING_INCOMPLETE_FILE",
		"LOGGING_WRITE_FAILED", "LOGGING_SYNC_FAILED", "LOGGING_CLOSE_FAILED", "LOGGING_ROTATION_FAILED":
		return startupFailure(err.Error())
	default:
		return startupFailure("LOGGING_STARTUP_FAILED")
	}
}

func (s *serviceLogs) emit(level logging.Level, event logging.Event, requestID string) {
	if s.logger == nil {
		return
	}
	if err := s.logger.Log(level, event, requestID); err != nil {
		s.fail()
	}
}

// emitMaintenance records a sanitized maintenance failure. The underlying
// error stays in-process; only the closed detail fields reach the log file.
func (s *serviceLogs) emitMaintenance(detail logging.MaintenanceDetail) {
	if s.logger == nil {
		return
	}
	if err := s.logger.LogMaintenance(logging.Error, logging.DependencyFailed, detail); err != nil {
		s.fail()
	}
}

func (s *serviceLogs) emitLogin(id string, detail logging.LoginDetail) {
	if s.logger == nil {
		return
	}
	level := logging.Warn
	if detail.Reason == "redirect_issued" || detail.Reason == "created" {
		level = logging.Info
	}
	if err := s.logger.LogLogin(level, id, detail); err != nil {
		s.fail()
	}
}

func (s *serviceLogs) fail() {
	s.once.Do(func() {
		s.unavailable.Store(true)
		_, _ = fmt.Fprintln(s.stderr, "APPLICATION_LOGGING_FAILED")
		if s.failed != nil {
			s.failed()
		}
	})
}

// net/http normally emits free-form panic/TLS diagnostics. Deliberately discard
// that text, including stack arguments and remote addresses, at this boundary.
func (s *serviceLogs) Write(p []byte) (int, error) {
	s.emit(logging.Error, logging.OperationFailed, "")
	return len(p), nil
}

type loggedResponse struct {
	http.ResponseWriter
	status int
}

func (w *loggedResponse) Unwrap() http.ResponseWriter { return w.ResponseWriter }
func (w *loggedResponse) WriteHeader(code int) {
	if code >= 100 && code < 200 {
		w.ResponseWriter.WriteHeader(code)
		return
	}
	if w.status != 0 {
		return
	}
	w.status = code
	w.ResponseWriter.WriteHeader(code)
}
func (w *loggedResponse) Write(p []byte) (int, error) {
	if w.status == 0 {
		w.WriteHeader(http.StatusOK)
	}
	return w.ResponseWriter.Write(p)
}
func (s *serviceLogs) handler(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		capture := &loggedResponse{ResponseWriter: w}
		next.ServeHTTP(capture, r)
		status := capture.status
		if status == 0 {
			status = 200
		}
		level, event := logging.Info, logging.RequestCompleted
		if status >= 500 {
			level, event = logging.Error, logging.DependencyFailed
		} else if status >= 400 {
			level, event = logging.Warn, logging.RequestRejected
		}
		// Preserve the original HTTP outcome: a logging failure after a committed
		// request must not turn success into a retryable business operation.
		// Core's PR9 beginRequest/response wrapper owns the server ID. Observe
		// its response header only; never generate an ID or copy an input header.
		s.emit(level, event, capture.Header().Get("X-Request-ID"))
	})
}
