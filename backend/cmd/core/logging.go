package main

import (
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/srinnnn/ops-core/internal/core"
	"github.com/srinnnn/ops-core/internal/logging"
)

// HTTP observations use registered routes and the server-generated request ID.
// Request URLs, headers, payloads and raw errors do not enter application logs.
type serviceLogs struct {
	observeHTTP func(int, time.Duration, time.Time)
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
	status      int
	bytes       int64
	writeFailed bool
}

func (w *loggedResponse) Unwrap() http.ResponseWriter { return w.ResponseWriter }
func (w *loggedResponse) WriteHeader(code int) {
	if code >= 100 && code < 200 && code != http.StatusSwitchingProtocols {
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
	n, err := w.ResponseWriter.Write(p)
	// net/http commits the implicit 200 before checking Content-Length.
	if w.status == 0 && (n > 0 || err == nil || errors.Is(err, http.ErrContentLength)) {
		w.status = http.StatusOK
	}
	w.bytes += int64(n)
	if err != nil || n != len(p) {
		w.writeFailed = true
	}
	return n, err
}

func (w *loggedResponse) FlushError() error {
	err := http.NewResponseController(w.ResponseWriter).Flush()
	if err == nil && w.status == 0 {
		w.status = http.StatusOK
	}
	if err != nil && !errors.Is(err, http.ErrNotSupported) {
		w.writeFailed = true
	}
	return err
}

type flushingResponse struct{ *loggedResponse }

func (w flushingResponse) Flush() { _ = w.FlushError() }

func (s *serviceLogs) handler(next http.Handler) http.Handler {
	var mux *http.ServeMux
	if app, ok := next.(*core.App); ok {
		mux = app.Mux
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		capture := &loggedResponse{ResponseWriter: w}
		started := time.Now()
		var writer http.ResponseWriter = capture
		if _, ok := w.(http.Flusher); ok {
			writer = flushingResponse{capture}
		}
		apiRequest := strings.HasPrefix(r.URL.Path, "/api/core/v1/")
		returned := false
		defer func() {
			completedAt := time.Now()
			elapsed := completedAt.Sub(started)
			failed := !returned || capture.writeFailed || r.Context().Err() != nil
			status := capture.status
			if status == 0 && !failed {
				status = http.StatusOK
			}
			if apiRequest && s.observeHTTP != nil {
				s.observeHTTP(status, elapsed, completedAt)
			}
			level, event := logging.Info, logging.RequestCompleted
			if failed {
				level, event = logging.Warn, logging.OperationFailed
				if status >= 500 {
					level = logging.Error
				}
			} else if status >= 500 {
				level, event = logging.Error, logging.DependencyFailed
			} else if status >= 400 {
				level, event = logging.Warn, logging.RequestRejected
			}
			// Preserve the original HTTP outcome: a logging failure after a committed
			// request must not turn success into a retryable business operation.
			// Core's PR9 beginRequest/response wrapper owns the server ID. Observe
			// its response header only; never generate an ID or copy an input header.
			if s.logger != nil {
				if err := s.logger.LogHTTP(level, event, capture.Header().Get("X-Request-ID"), mux, r, status, elapsed, capture.bytes, sourceCommit); err != nil {
					s.fail()
				}
			}
		}()
		next.ServeHTTP(writer, r)
		returned = true
	})
}
