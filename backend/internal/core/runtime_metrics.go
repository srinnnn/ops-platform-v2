package core

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"math"
	"time"

	"gorm.io/gorm"
)

// Only callers below choose a view. Each source has its own read-only transaction and deadline.
func runtimeMetricPayload(db *gorm.DB, view, from, to string) (string, map[string]json.RawMessage) {
	if db.Dialector.Name() != "postgres" {
		return "UNAVAILABLE", nil
	}
	ctx, cancel := context.WithTimeout(db.Statement.Context, 750*time.Millisecond)
	defer cancel()
	state := monitoringNotConnected
	var data map[string]json.RawMessage
	err := db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		rows, err := tx.Raw("SELECT complete, CASE WHEN complete AND octet_length(payload::text)<=16384 THEN payload END FROM "+view+" WHERE from_date=CAST(? AS date) AND to_date=CAST(? AS date) LIMIT 2", from, to).Rows()
		if err != nil {
			return err
		}
		defer rows.Close()
		columns, err := rows.ColumnTypes()
		if err != nil {
			return err
		}
		invalid := errors.New("invalid runtime metrics snapshot")
		if columns[0].DatabaseTypeName() != "BOOL" || columns[1].DatabaseTypeName() != "JSONB" {
			return invalid
		}
		if !rows.Next() {
			return rows.Err()
		}
		var complete bool
		var raw []byte
		if err = rows.Scan(&complete, &raw); err != nil {
			return err
		}
		if rows.Next() {
			return invalid
		}
		if err = rows.Err(); err != nil {
			return err
		}
		if complete {
			if json.Unmarshal(raw, &data) != nil || data == nil {
				return invalid
			}
			state = "AVAILABLE"
		}
		return nil
	}, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return "UNAVAILABLE", nil
	}
	return state, data
}

func runtimeSampleCount(data map[string]json.RawMessage, key string) (int64, bool) {
	var n *int64
	if json.Unmarshal(data[key], &n) != nil || n == nil || *n < 0 || *n > maxTimingMilliseconds {
		return 0, false
	}
	return *n, true
}
func runtimePercentile(data map[string]json.RawMessage, key string, count int64) (*float64, bool) {
	var n *float64
	if json.Unmarshal(data[key], &n) != nil {
		return nil, false
	}
	if count == 0 {
		return nil, n == nil
	}
	return n, n != nil && !math.IsNaN(*n) && !math.IsInf(*n, 0) && *n >= 0
}
func observedAPI(db *gorm.DB, from, to string) runtimeAPIMetrics {
	state, data := runtimeMetricPayload(db, "public.ops_runtime_api_snapshots", from, to)
	if state != "AVAILABLE" {
		return runtimeAPIMetrics{State: state}
	}
	n, nOK := runtimeSampleCount(data, "request_count")
	success, sOK := runtimeSampleCount(data, "count_2xx")
	client, cOK := runtimeSampleCount(data, "count_4xx")
	server, eOK := runtimeSampleCount(data, "count_5xx")
	p50, fifty := runtimePercentile(data, "p50_ms", n)
	p95, ninetyFive := runtimePercentile(data, "p95_ms", n)
	p99, ninetyNine := runtimePercentile(data, "p99_ms", n)
	if len(data) != 7 || !nOK || !sOK || !cOK || !eOK || success+client+server > n || !fifty || !ninetyFive || !ninetyNine {
		return runtimeAPIMetrics{State: "UNAVAILABLE"}
	}
	if n == 0 {
		return runtimeAPIMetrics{State: "NO_DATA", RequestCount: &n}
	}
	if *p50 > *p95 || *p95 > *p99 {
		return runtimeAPIMetrics{State: "UNAVAILABLE"}
	}
	sr, cr, er := float64(success)/float64(n), float64(client)/float64(n), float64(server)/float64(n)
	return runtimeAPIMetrics{State: "AVAILABLE", RequestCount: &n, SuccessRatio: &sr, ClientErrorRatio: &cr, ServerErrorRatio: &er, P50MS: p50, P95MS: p95, P99MS: p99}
}
func observedQueries(db *gorm.DB, from, to string) runtimeDatabaseQueryMetrics {
	state, data := runtimeMetricPayload(db, "public.ops_runtime_query_snapshots", from, to)
	if state != "AVAILABLE" {
		return runtimeDatabaseQueryMetrics{State: state}
	}
	n, nOK := runtimeSampleCount(data, "query_count")
	errors, eOK := runtimeSampleCount(data, "error_count")
	p95, pOK := runtimePercentile(data, "p95_ms", n)
	if len(data) != 3 || !nOK || !eOK || errors > n || !pOK {
		return runtimeDatabaseQueryMetrics{State: "UNAVAILABLE"}
	}
	if n == 0 {
		return runtimeDatabaseQueryMetrics{State: "NO_DATA"}
	}
	ratio := float64(errors) / float64(n)
	return runtimeDatabaseQueryMetrics{State: "AVAILABLE", ErrorRatio: &ratio, P95MS: p95}
}
func observedInfrastructure(db *gorm.DB, from, to string) (runtimeInfrastructure, *float64) {
	state, data := runtimeMetricPayload(db, "public.ops_runtime_infra_snapshots", from, to)
	read := func(key string) string {
		if state != "AVAILABLE" {
			return state
		}
		var observed string
		if json.Unmarshal(data[key], &observed) == nil {
			switch observed {
			case "HEALTHY", "DEGRADED", "DOWN", "AVAILABLE", "NO_DATA", "NOT_CONNECTED", "UNAVAILABLE":
				return observed
			}
		}
		return "UNAVAILABLE"
	}
	infra := runtimeInfrastructure{Gateway: read("gateway"), NAS: read("nas"), Logging: read("logging"), Scheduler: read("scheduler")}
	switch infra.Logging {
	case "HEALTHY", "DEGRADED", "DOWN", "AVAILABLE":
		if lag, ok := runtimePercentile(data, "logging_lag_ms", 1); ok {
			return infra, lag
		}
	}
	return infra, nil
}
