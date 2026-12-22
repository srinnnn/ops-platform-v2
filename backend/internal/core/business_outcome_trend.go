package core

import (
	"database/sql"
	"errors"
	"net/http"
	"net/url"
	"time"

	"gorm.io/gorm"
)

type dailyOutcome struct {
	Date      string `json:"date"`
	State     string `json:"state"`
	Completed *int64 `json:"completed"`
	Failed    *int64 `json:"failed"`
	Unknown   *int64 `json:"unknown"`
}

func (a *App) businessOutcomeTrend(db *gorm.DB, r *http.Request, p Principal) (any, error) {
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
		if q.Get("date_basis") != "business_completed" {
			return nil, fail("VALIDATION_ERROR", 422)
		}
		return a.nativeBusinessOutcomeTrend(db, p, q)
	}
	brand, app, module := q.Get("brand_id"), q.Get("application_id"), q.Get("module_id")
	var observed map[string]dailyOutcome
	if a.Config.BusinessOutcomeTrendView {
		err = db.Transaction(func(tx *gorm.DB) error {
			var readErr error
			observed, readErr = readDailyOutcomes(tx, q.Get("from"), q.Get("to"), brand, app, module)
			return readErr
		}, &sql.TxOptions{ReadOnly: true})
		if err != nil {
			return nil, fail("DEPENDENCY_UNAVAILABLE", 503)
		}
		if err := requireAdmin(db, p); err != nil {
			return nil, err
		}
	}
	items := []dailyOutcome{}
	for day := start; !day.After(end); day = day.AddDate(0, 0, 1) {
		date := day.Format(time.DateOnly)
		item, ok := observed[date]
		if !ok {
			item = dailyOutcome{Date: date, State: "NOT_CONNECTED"}
		}
		items = append(items, item)
	}
	return Result{Status: 200, Headers: map[string]string{"Cache-Control": "no-store"}, Body: map[string]any{"from": q.Get("from"), "to": q.Get("to"), "brand_id": brand, "application_id": app, "module_id": module, "items": items}}, nil
}

func readDailyOutcomes(db *gorm.DB, from, to, brand, application, module string) (map[string]dailyOutcome, error) {
	invalid := errors.New("invalid business trend projection")
	if db.Dialector.Name() != "postgres" {
		return nil, invalid
	}
	rows, err := db.Raw(`SELECT measurement_date,complete,completed,failed,unknown FROM (
 SELECT measurement_date,complete,completed,failed,unknown,row_number() OVER(PARTITION BY measurement_date) AS n
 FROM public.ops_business_outcome_daily AS snapshot WHERE measurement_date BETWEEN CAST(? AS date) AND CAST(? AS date)
 AND brand_scope=? AND application_scope=?
 AND coalesce(to_jsonb(snapshot)->'module_scope', '""'::jsonb)=to_jsonb(CAST(? AS text))) AS observed WHERE n<=2`, from, to, brand, application, module).Rows()
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	cols, err := rows.ColumnTypes()
	if err != nil {
		return nil, err
	}
	for i, typ := range []string{"DATE", "BOOL", "INT8", "INT8", "INT8"} {
		if cols[i].DatabaseTypeName() != typ {
			return nil, invalid
		}
	}
	out := map[string]dailyOutcome{}
	today := now().In(auditShanghai).Format(time.DateOnly)
	for rows.Next() {
		var day time.Time
		var complete *bool
		var completed, failed, unknown *int64
		if err := rows.Scan(&day, &complete, &completed, &failed, &unknown); err != nil {
			return nil, err
		}
		date := day.Format(time.DateOnly)
		item := dailyOutcome{Date: date, State: "UNAVAILABLE"}
		if _, duplicate := out[date]; !duplicate && complete != nil {
			if !*complete {
				item.State = "NOT_CONNECTED"
			} else if date <= today && validDailyCount(completed) && validDailyCount(failed) && validDailyCount(unknown) {
				item = dailyOutcome{date, "AVAILABLE", completed, failed, unknown}
			}
		}
		out[date] = item
	}
	return out, rows.Err()
}

func validDailyCount(count *int64) bool { return count != nil && *count >= 0 && *count <= 1<<53-1 }

func businessObservationScope(r *http.Request) (url.Values, time.Time, time.Time, error) {
	q, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil {
		return nil, time.Time{}, time.Time{}, fail("VALIDATION_ERROR", 422)
	}
	for key, values := range q {
		if len(values) != 1 {
			return nil, time.Time{}, time.Time{}, fail("VALIDATION_ERROR", 422)
		}
		switch key {
		case "from", "to":
		case "date_basis":
			if !contains([]string{"task_created", "business_completed"}, values[0]) {
				return nil, time.Time{}, time.Time{}, fail("VALIDATION_ERROR", 422)
			}
		case "brand_id", "application_id":
			if !validID(values[0]) {
				return nil, time.Time{}, time.Time{}, fail("VALIDATION_ERROR", 422)
			}
		case "module_id":
			if !checkModule(values[0]) {
				return nil, time.Time{}, time.Time{}, fail("VALIDATION_ERROR", 422)
			}
		default:
			return nil, time.Time{}, time.Time{}, fail("VALIDATION_ERROR", 422)
		}
	}
	start, se := time.ParseInLocation(time.DateOnly, q.Get("from"), auditShanghai)
	end, ee := time.ParseInLocation(time.DateOnly, q.Get("to"), auditShanghai)
	if se != nil || ee != nil || end.Before(start) || end.After(start.AddDate(0, 0, 89)) {
		return nil, time.Time{}, time.Time{}, fail("VALIDATION_ERROR", 422)
	}
	return q, start, end, nil
}
