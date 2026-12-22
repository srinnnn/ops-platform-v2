package core

import (
	"database/sql"
	"encoding/json"
	"errors"
	"gorm.io/gorm"
	"net/http"
	"net/url"
	"time"
)

const maxExceptionItems = 50

type exceptionAttention struct {
	UnknownResults    *int64 `json:"unknown_results"`
	P2DelayedBatches  *int64 `json:"p2_delayed_batches"`
	EventCoverageGaps *int64 `json:"event_coverage_gaps"`
}

type exceptionSnapshot struct {
	Attention exceptionAttention  `json:"attention_counts"`
	State     string              `json:"state"`
	Total     *int64              `json:"total"`
	Items     []map[string]string `json:"items"`
}

func emptyExceptionSnapshot(state string) exceptionSnapshot {
	return exceptionSnapshot{State: state, Items: []map[string]string{}}
}

func (a *App) businessExceptions(db *gorm.DB, r *http.Request, p Principal) (any, error) {
	ctx, cancel := auditQueryContext(r)
	defer cancel()
	db = db.WithContext(ctx)
	if err := requireAdmin(db, p); err != nil {
		return nil, err
	}
	q, start, end, err := businessObservationScope(r)
	if err != nil {
		return nil, err
	}
	if q.Has("date_basis") {
		if q.Get("date_basis") != "task_created" {
			return nil, fail("VALIDATION_ERROR", 422)
		}
		return a.nativeBusinessExceptions(db, p, q)
	}
	snapshot := emptyExceptionSnapshot("NOT_CONNECTED")
	if a.Config.BusinessExceptionsView {
		err = db.Transaction(func(tx *gorm.DB) error {
			var readErr error
			snapshot, readErr = readBusinessExceptions(tx, q, start, end.AddDate(0, 0, 1))
			return readErr
		}, &sql.TxOptions{ReadOnly: true})
		if err != nil {
			return nil, fail("DEPENDENCY_UNAVAILABLE", 503)
		}
		if err := requireAdmin(db, p); err != nil {
			return nil, err
		}
	}
	body := map[string]any{"from": q.Get("from"), "to": q.Get("to"), "brand_id": q.Get("brand_id"), "application_id": q.Get("application_id"), "module_id": q.Get("module_id"), "state": snapshot.State, "total": snapshot.Total, "items": snapshot.Items, "attention_counts": snapshot.Attention}
	return Result{Status: 200, Headers: map[string]string{"Cache-Control": "no-store"}, Body: body}, nil
}

func readBusinessExceptions(db *gorm.DB, q url.Values, start, end time.Time) (exceptionSnapshot, error) {
	missing := emptyExceptionSnapshot("NOT_CONNECTED")
	invalid := emptyExceptionSnapshot("UNAVAILABLE")
	if db.Dialector.Name() != "postgres" {
		return invalid, errors.New("business exceptions require PostgreSQL")
	}
	// Bound the amount of public evidence fetched even when the producer violates its contract.
	rows, err := db.Raw(`SELECT complete,total,CASE WHEN complete AND octet_length(items::text)<=262144 THEN items END,
	CASE WHEN complete THEN jsonb_build_object('unknown_results',a->'unknown_results','p2_delayed_batches',a->'p2_delayed_batches','event_coverage_gaps',a->'event_coverage_gaps') END,
	jsonb_typeof(a)
	FROM public.ops_business_exception_snapshots AS s
	CROSS JOIN LATERAL (SELECT to_jsonb(s)->'attention_counts' AS a) AS counts
	WHERE from_date=CAST(? AS date) AND to_date=CAST(? AS date)
	AND brand_scope=? AND application_scope=? AND module_scope=? LIMIT 2`, q.Get("from"), q.Get("to"), q.Get("brand_id"), q.Get("application_id"), q.Get("module_id")).Rows()
	if err != nil {
		return invalid, err
	}
	defer rows.Close()
	types, err := rows.ColumnTypes()
	if err != nil {
		return invalid, err
	}
	if types[0].DatabaseTypeName() != "BOOL" || types[1].DatabaseTypeName() != "INT8" || types[2].DatabaseTypeName() != "JSONB" {
		return invalid, errors.New("invalid business exception projection")
	}
	if !rows.Next() {
		return missing, rows.Err()
	}
	var complete *bool
	var total *int64
	var raw, attentionRaw []byte
	var attentionType *string
	if err := rows.Scan(&complete, &total, &raw, &attentionRaw, &attentionType); err != nil {
		return invalid, err
	}
	if rows.Next() {
		return invalid, nil
	}
	if err := rows.Err(); err != nil {
		return invalid, err
	}
	if complete == nil {
		return invalid, nil
	}
	if !*complete {
		return missing, nil
	}
	if total == nil || *total < 0 || *total > 1<<53-1 {
		return invalid, nil
	}
	var items []map[string]string
	if err := json.Unmarshal(raw, &items); err != nil || items == nil || int64(len(items)) != min(*total, int64(maxExceptionItems)) {
		return invalid, nil
	}
	seen := map[string]bool{}
	var previous time.Time
	for _, item := range items {
		t, ok := validBusinessException(item, q, start, end)
		id := item["exception_id"]
		if !ok || seen[id] || (!previous.IsZero() && t.After(previous)) {
			return invalid, nil
		}
		seen[id] = true
		previous = t
	}
	var attention exceptionAttention
	if attentionType != nil && *attentionType != "null" {
		if *attentionType != "object" || json.Unmarshal(attentionRaw, &attention) != nil {
			return invalid, nil
		}
		for _, n := range []*int64{attention.UnknownResults, attention.P2DelayedBatches, attention.EventCoverageGaps} {
			if n != nil && (*n < 0 || *n > 1<<53-1) {
				return invalid, nil
			}
		}
		if module := q.Get("module_id"); module != "" && module != "P2" && attention.P2DelayedBatches != nil && *attention.P2DelayedBatches != 0 {
			return invalid, nil
		}
	}
	return exceptionSnapshot{State: "AVAILABLE", Total: total, Items: items, Attention: attention}, nil
}

func validBusinessException(item map[string]string, q url.Values, start, end time.Time) (time.Time, bool) {
	zero := time.Time{}
	if !validID(item["exception_id"]) || !validID(item["brand_id"]) || !validID(item["application_id"]) || !checkModule(item["module_id"]) {
		return zero, false
	}
	for _, key := range []string{"brand_id", "application_id", "module_id"} {
		if q.Get(key) != "" && item[key] != q.Get(key) {
			return zero, false
		}
	}
	switch item["kind"] {
	case "FAILED", "UNKNOWN", "DELAYED", "EVENT_COVERAGE":
	default:
		return zero, false
	}
	if item["status"] != "OPEN" && item["status"] != "RESOLVED" {
		return zero, false
	}
	t, err := time.Parse(time.RFC3339Nano, item["observed_at"])
	if err != nil || t.Before(start) || !t.Before(end) {
		return zero, false
	}
	references := 0
	for key, value := range item {
		switch key {
		case "exception_id", "kind", "status", "observed_at", "brand_id", "application_id", "module_id":
		case "severity":
			if value != "INFO" && value != "WARNING" && value != "CRITICAL" {
				return zero, false
			}
		case "task_ref", "request_ref", "event_ref", "receipt_ref":
			if !validID(value) {
				return zero, false
			}
			references++
		default:
			return zero, false
		}
	}
	return t, references > 0
}
