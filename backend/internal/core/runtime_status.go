package core

import (
	"net/http"
	"net/url"
	"regexp"
	"time"

	"gorm.io/gorm"
)

const monitoringNotConnected = "NOT_CONNECTED"

var runtimeStatusRevision = regexp.MustCompile(`^[0-9a-f]{40}$`)

type runtimeStatus struct {
	EventIngestLagMS     *float64                    `json:"event_ingest_lag_ms"`
	CheckedAt            time.Time                   `json:"checked_at"`
	From                 string                      `json:"from"`
	To                   string                      `json:"to"`
	Instance             runtimeInstanceStatus       `json:"instance"`
	DatabasePool         runtimeDatabasePool         `json:"database_pool"`
	APIMetrics           runtimeAPIMetrics           `json:"api_metrics"`
	DatabaseQueryMetrics runtimeDatabaseQueryMetrics `json:"database_query_metrics"`
	Infrastructure       runtimeInfrastructure       `json:"infrastructure"`
	Alerts               runtimeAlerts               `json:"alerts"`
}

type runtimeInstanceStatus struct {
	SourceVersion           *string `json:"source_version"`
	DatabaseEngine          string  `json:"database_engine"`
	FunctionsGate           string  `json:"functions_gate"`
	ReviewDispatchEnabled   bool    `json:"review_dispatch_enabled"`
	OperationReceipts       bool    `json:"operation_receipts"`
	OperationReceiptUploads bool    `json:"operation_receipt_uploads"`
}

type runtimeDatabasePool struct {
	LastSuccessfulProbeAt time.Time `json:"last_successful_probe_at"`
	Open                  int       `json:"open"`
	InUse                 int       `json:"in_use"`
	Idle                  int       `json:"idle"`
	Limit                 *int      `json:"limit"`
	WaitCountTotal        int64     `json:"wait_count_total"`
	WaitDurationMSTotal   int64     `json:"wait_duration_ms_total"`
}

type runtimeAPIMetrics struct {
	Observation      *runtimeMetricObservation `json:"observation,omitempty"`
	State            string                    `json:"state"`
	RequestCount     *int64                    `json:"request_count"`
	SuccessRatio     *float64                  `json:"success_ratio"`
	ClientErrorRatio *float64                  `json:"client_error_ratio"`
	ServerErrorRatio *float64                  `json:"server_error_ratio"`
	P50MS            *float64                  `json:"p50_ms"`
	P95MS            *float64                  `json:"p95_ms"`
	P99MS            *float64                  `json:"p99_ms"`
}

type runtimeDatabaseQueryMetrics struct {
	Observation *runtimeMetricObservation `json:"observation,omitempty"`
	State       string                    `json:"state"`
	ErrorRatio  *float64                  `json:"error_ratio"`
	P95MS       *float64                  `json:"p95_ms"`
}

type runtimeInfrastructure struct {
	Gateway   string `json:"gateway"`
	NAS       string `json:"nas"`
	Logging   string `json:"logging"`
	Scheduler string `json:"scheduler"`
}

type runtimeAlerts struct {
	State string         `json:"state"`
	Items []runtimeAlert `json:"items"`
}

type runtimeAlert struct {
	ID         string    `json:"id"`
	OccurredAt time.Time `json:"occurred_at"`
	Service    string    `json:"service"`
	Category   string    `json:"category"`
	Severity   string    `json:"severity"`
	RequestID  *string   `json:"request_id"`
	Status     string    `json:"status"`
}

func (a *App) readRuntimeStatus(db *gorm.DB, r *http.Request, p Principal) (any, error) {
	ctx, cancel := auditQueryContext(r)
	defer cancel()
	db = db.WithContext(ctx)
	if err := requireAdmin(db, p); err != nil {
		return nil, err
	}
	q, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil || len(q) != 2 || len(q["from"]) != 1 || len(q["to"]) != 1 {
		return nil, fail("VALIDATION_ERROR", http.StatusUnprocessableEntity)
	}
	from, fromErr := time.ParseInLocation(time.DateOnly, q.Get("from"), auditShanghai)
	to, toErr := time.ParseInLocation(time.DateOnly, q.Get("to"), auditShanghai)
	if fromErr != nil || toErr != nil || from.Format(time.DateOnly) != q.Get("from") ||
		to.Format(time.DateOnly) != q.Get("to") || to.Before(from) || to.After(from.AddDate(0, 0, 89)) {
		return nil, fail("VALIDATION_ERROR", http.StatusUnprocessableEntity)
	}
	sqlDB, err := db.DB()
	if err != nil {
		return nil, fail("DEPENDENCY_UNAVAILABLE", http.StatusServiceUnavailable)
	}
	// Pool counters alone do not establish that a connection is usable.
	if err := sqlDB.PingContext(ctx); err != nil {
		return nil, fail("DEPENDENCY_UNAVAILABLE", http.StatusServiceUnavailable)
	}
	probedAt := now()
	stats := sqlDB.Stats()
	var limit *int
	if stats.MaxOpenConnections > 0 {
		limit = &stats.MaxOpenConnections
	}
	revision := RuntimeSourceVersion
	var sourceVersion *string
	if runtimeStatusRevision.MatchString(revision) {
		sourceVersion = &revision
	}
	functionsGate := "NOT_REPORTED"
	if basePlatformDelivery {
		functionsGate = "BLOCKED"
	}
	out := runtimeStatus{
		CheckedAt: now(), From: from.Format(time.DateOnly), To: to.Format(time.DateOnly),
		Instance: runtimeInstanceStatus{
			SourceVersion: sourceVersion, DatabaseEngine: db.Dialector.Name(), FunctionsGate: functionsGate,
			ReviewDispatchEnabled: a.ReviewScheduleDispatchEnabled(), OperationReceipts: a.Config.OperationReceipts,
			OperationReceiptUploads: a.Config.OperationReceiptUploads,
		},
		DatabasePool: runtimeDatabasePool{
			LastSuccessfulProbeAt: probedAt,
			Open:                  stats.OpenConnections, InUse: stats.InUse, Idle: stats.Idle, Limit: limit,
			WaitCountTotal: stats.WaitCount, WaitDurationMSTotal: stats.WaitDuration.Milliseconds(),
		},
		APIMetrics:           runtimeAPIMetrics{State: monitoringNotConnected},
		DatabaseQueryMetrics: runtimeDatabaseQueryMetrics{State: monitoringNotConnected},
		Infrastructure: runtimeInfrastructure{
			Gateway: monitoringNotConnected, NAS: monitoringNotConnected,
			Logging: monitoringNotConnected, Scheduler: monitoringNotConnected,
		},
	}
	if a.Config.RuntimeMetricsViews {
		out.APIMetrics = observedAPI(db, out.From, out.To)
		out.DatabaseQueryMetrics = observedQueries(db, out.From, out.To)
		out.Infrastructure, out.EventIngestLagMS = observedInfrastructure(db, out.From, out.To)
	}
	if out.APIMetrics.State == monitoringNotConnected || out.DatabaseQueryMetrics.State == monitoringNotConnected {
		totals, err := a.readRuntimeObservationWindow(ctx, out.From, out.To)
		if out.APIMetrics.State == monitoringNotConnected {
			out.APIMetrics = runtimeAPIObservation(totals["HTTP"], err)
		}
		if out.DatabaseQueryMetrics.State == monitoringNotConnected {
			out.DatabaseQueryMetrics = runtimeQueryObservation(totals["SQL"], err)
		}
	}
	out.Alerts = a.runtimeAlerts(db, from, to, out.CheckedAt)
	if a.Config.RuntimeAlertsView || a.Config.RuntimeMetricsViews {
		if err := requireAdmin(db, p); err != nil {
			return nil, err
		}
	}
	return Result{Status: http.StatusOK, Headers: map[string]string{"Cache-Control": "no-store"}, Body: out}, nil
}
