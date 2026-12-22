package core

import (
	"database/sql"
	"net/http"
	"net/url"
	"time"

	"gorm.io/gorm"
)

const auditDashboardTimeout = 5 * time.Second

// Count persisted, successful changes in these explicit permission-related actions.
var auditPermissionChangeActions = []string{
	"employee.superadmin.update", "role.create", "role.update", "membership.update",
	"grant.create", "grant.revoke", "brand.application.update",
}

// Asia/Shanghai has a fixed UTC+08 offset throughout the supported date range.
var auditShanghai = time.FixedZone("Asia/Shanghai", 8*60*60)

type auditSummaryCounts struct {
	AuditEvents       *int64 `json:"audit_event_count"`
	Employees         *int64 `json:"audited_employee_count"`
	Failed            *int64 `json:"failed_audit_event_count"`
	ManagementEvents  *int64 `json:"management_event_count,omitempty"`
	PermissionChanges *int64 `json:"permission_change_event_count,omitempty"`
}

type auditSummaryHour struct {
	Start   time.Time `json:"start_at"`
	Partial bool      `json:"is_partial"`
	auditSummaryCounts
}

type auditSummaryCoverage struct {
	Source        string `json:"source"`
	EmployeeScope string `json:"employee_scope"`
	Complete      bool   `json:"complete"`
}

type auditSummaryResponse struct {
	Date              string                    `json:"date"`
	Timezone          string                    `json:"timezone"`
	WindowStart       time.Time                 `json:"window_start"`
	WindowEnd         time.Time                 `json:"window_end"`
	AsOf              time.Time                 `json:"as_of"`
	Coverage          auditSummaryCoverage      `json:"coverage"`
	Totals            auditSummaryCounts        `json:"totals"`
	Hourly            []auditSummaryHour        `json:"hourly"`
	UnknownOperations *unknownOperationSnapshot `json:"unknown_operations,omitempty"`
	AccessDenials     *runtimeAccessDenials     `json:"access_denials,omitempty"`
}

type auditCountRow struct {
	Bucket                int
	EventCount            int64
	EmployeeCount         int64
	FailedCount           int64
	ManagementCount       int64
	PermissionChangeCount int64
}

func (row auditCountRow) summary(verified bool) auditSummaryCounts {
	out := auditSummaryCounts{AuditEvents: &row.EventCount, Failed: &row.FailedCount}
	if verified {
		out.Employees = &row.EmployeeCount
	}
	return out
}

func auditSummaryDate(value string, asOf time.Time) (time.Time, error) {
	today := asOf.In(auditShanghai).Format(time.DateOnly)
	if value == "" {
		value = today
	}
	parsed, err := time.ParseInLocation(time.DateOnly, value, auditShanghai)
	if err != nil || value < "2000-01-01" || value > today {
		return time.Time{}, fail("VALIDATION_ERROR", 422)
	}
	return parsed, nil
}

func validateAuditDashboardQuery(q url.Values, keys ...string) error {
	for key, values := range q {
		if len(values) != 1 || values[0] == "" || !contains(keys, key) {
			return fail("VALIDATION_ERROR", 422)
		}
	}
	return nil
}

func (a *App) readAuditSummary(db *gorm.DB, r *http.Request, principal Principal) (any, error) {
	ctx, cancel := auditQueryContext(r)
	defer cancel()
	db = db.WithContext(ctx)
	if a.Config.AuditDashboard == nil {
		if err := requireAdmin(db, principal); err != nil {
			return nil, err
		}
		return nil, fail("DEPENDENCY_UNAVAILABLE", 503)
	}
	opts := &sql.TxOptions{Isolation: sql.LevelRepeatableRead, ReadOnly: true}
	if db.Dialector.Name() == "sqlite" {
		opts = nil // SQLite is an isolated component adapter.
	}
	var response auditSummaryResponse
	var observationFilters auditEventFilters
	err := db.Transaction(func(tx *gorm.DB) error {
		// This actual table read establishes the snapshot on InnoDB and PostgreSQL.
		if err := requireAdmin(tx, principal); err != nil {
			return err
		}
		query, err := url.ParseQuery(r.URL.RawQuery)
		if err != nil {
			return fail("VALIDATION_ERROR", 422)
		}
		if err := validateAuditDashboardQuery(query, "date", "brand_id", "actor_id", "application_id"); err != nil {
			return err
		}
		filters, err := parseAuditEventFilters(query)
		if err != nil {
			return err
		}
		observationFilters = filters
		asOf, err := auditSnapshotTime(tx)
		if err != nil {
			return err
		}
		response, err = queryAuditSummary(tx, filters, query.Get("date"), asOf, a.Config.AuditDashboard.VerifiedBusinessActors, r.Header.Get("X-Ops-Audit-Metrics") == "management")
		if err == nil && r.Header.Get("X-Ops-Audit-Metrics") == "management" {
			snapshot, e := a.currentUnknownOperations(tx, filters)
			if e != nil {
				return e
			}
			response.UnknownOperations = &snapshot
		}
		return err
	}, opts)
	if err != nil {
		return nil, err
	}
	if r.Header.Get("X-Ops-Audit-Metrics") == "management" {
		response.AccessDenials = a.readAccessDenials(ctx, response.Date, observationFilters)
	}
	return response, nil
}

func queryAuditSummary(tx *gorm.DB, filters auditEventFilters, date string, asOf time.Time, verified, includeManagement bool) (auditSummaryResponse, error) {
	start, err := auditSummaryDate(date, asOf)
	if err != nil {
		return auditSummaryResponse{}, err
	}
	end := start.AddDate(0, 0, 1)
	upper := end.UTC()
	if asOf.Before(upper) {
		upper = asOf
	}
	query := filters.apply(tx.Model(&AuditEvent{})).
		Where("occurred_at >= ? AND occurred_at < ? AND received_at <= ?", start.UTC(), upper, asOf).
		Where("category IN ?", []string{"BUSINESS", "MANAGEMENT"})
	columns := "COUNT(*) AS event_count, COALESCE(SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END), 0) AS failed_count"
	if verified {
		columns += ", COUNT(DISTINCT CASE WHEN category = 'BUSINESS' AND actor_id <> '' AND source IN ('ops-p1-data', 'ops-p2-image', 'ops-p3-config', 'ops-p4-review') THEN " + auditByteOrder(tx, "actor_id") + " END) AS employee_count"
	}

	var daily auditCountRow
	dailyQuery := query.Session(&gorm.Session{})
	if includeManagement {
		dailyQuery = dailyQuery.Select(columns+
			", COUNT(CASE WHEN category = 'MANAGEMENT' THEN 1 END) AS management_count"+
			", COUNT(CASE WHEN category = 'MANAGEMENT' AND status = 'success' AND action IN ? THEN 1 END) AS permission_change_count",
			auditPermissionChangeActions)
	} else {
		dailyQuery = dailyQuery.Select(columns)
	}
	if err := dailyQuery.Scan(&daily).Error; err != nil {
		return auditSummaryResponse{}, err
	}
	// Shanghai is UTC+08 for this date range. Group the indexed UTC input by
	// local hour after applying the UTC range predicate.
	var rows []auditCountRow
	if err := query.Session(&gorm.Session{}).Select(auditHourExpression(tx) + " AS bucket, " + columns).
		Group("bucket").Scan(&rows).Error; err != nil {
		return auditSummaryResponse{}, err
	}
	byHour := [24]auditCountRow{}
	for _, row := range rows {
		if row.Bucket < 0 || row.Bucket >= len(byHour) {
			return auditSummaryResponse{}, fail("DEPENDENCY_UNAVAILABLE", 503)
		}
		byHour[row.Bucket] = row
	}
	coverage := auditSummaryCoverage{Source: "CORE_STORED_AUDIT", EmployeeScope: "UNVERIFIED"}
	if verified {
		coverage.EmployeeScope = "VERIFIED_BUSINESS_ACTORS"
	}
	result := auditSummaryResponse{Date: start.Format(time.DateOnly), Timezone: auditShanghai.String(),
		WindowStart: start, WindowEnd: end, AsOf: asOf, Coverage: coverage, Totals: daily.summary(verified),
		Hourly: make([]auditSummaryHour, 24)}
	if includeManagement {
		result.Totals.ManagementEvents = &daily.ManagementCount
		result.Totals.PermissionChanges = &daily.PermissionChangeCount
	}
	for i := range result.Hourly {
		hour := start.Add(time.Duration(i) * time.Hour)
		bucket := auditSummaryHour{Start: hour}
		if !asOf.Before(hour) {
			bucket.Partial = asOf.Before(hour.Add(time.Hour))
			bucket.auditSummaryCounts = byHour[i].summary(verified)
		}
		result.Hourly[i] = bucket
	}
	return result, nil
}
