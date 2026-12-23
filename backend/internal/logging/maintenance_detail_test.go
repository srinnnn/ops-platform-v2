package logging

import (
	"strings"
	"testing"
)

// Maintenance detail is a closed set: valid fields are written and anything
// else is dropped instead of widening the record schema at runtime.
func TestMaintenanceDetailIsClosed(t *testing.T) {
	c := config(t)
	l := logger(t, c)
	key := strings.Repeat("a", 32)
	if e := l.LogMaintenance(Error, DependencyFailed, MaintenanceDetail{Operation: "upload.reclaim", StorageKey: key, ErrorCode: "FILE_INTEGRITY_ERROR", Failures: 1, Recovered: 2}); e != nil {
		t.Fatal(e)
	}
	if e := l.LogMaintenance(Error, DependencyFailed, MaintenanceDetail{Operation: "not an operation", StorageKey: "../../etc/passwd", ErrorCode: "driver: bad connection"}); e != nil {
		t.Fatal(e)
	}
	if e := l.LogMaintenance(Error, DependencyFailed, MaintenanceDetail{Operation: "receipt.replay", ExecutionRef: key, ErrorCode: "RECEIPT_DIGEST_MISSING", Failures: 1}); e != nil {
		t.Fatal(e)
	}
	got := rows(t, l.path(Error))
	if len(got) != 3 {
		t.Fatalf("rows %d want 3", len(got))
	}
	if got[0]["operation"] != "upload.reclaim" || got[0]["storage_key"] != key {
		t.Fatalf("detail not written: %v", got[0])
	}
	if got[0]["error_code"] != "FILE_INTEGRITY_ERROR" || got[0]["failure_count"] != float64(1) || got[0]["recovered_count"] != float64(2) {
		t.Fatalf("counters not written: %v", got[0])
	}
	for _, field := range []string{"operation", "storage_key", "error_code", "failure_count", "recovered_count"} {
		if _, ok := got[1][field]; ok {
			t.Fatalf("invalid detail reached the log: %v", got[1])
		}
	}
	if got[2]["operation"] != "receipt.replay" || got[2]["execution_ref"] != key || got[2]["error_code"] != "RECEIPT_DIGEST_MISSING" || got[2]["failure_count"] != float64(1) {
		t.Fatalf("receipt integrity alarm not written: %v", got[2])
	}
	if _, ok := got[2]["storage_key"]; ok {
		t.Fatalf("receipt integrity alarm must omit storage_key: %v", got[2])
	}
}
