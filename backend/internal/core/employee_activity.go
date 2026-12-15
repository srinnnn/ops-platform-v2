package core

import (
	"database/sql"
	"errors"
	"net/http"
	"net/url"

	"gorm.io/gorm"
)

type activityCount struct {
	BrandID string `json:"brand_id"`
	State   string `json:"state"`
	Count   *int64 `json:"active_employee_count"`
}

func (a *App) employeeActivity(db *gorm.DB, r *http.Request, p Principal) (any, error) {
	ctx, cancel := auditQueryContext(r)
	defer cancel()
	db = db.WithContext(ctx)
	if err := requireAdmin(db, p); err != nil {
		return nil, err
	}
	q, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	for key, v := range q {
		switch key {
		case "from", "to", "brand_id":
		case "application_id":
			if len(v) != 1 || !validID(v[0]) {
				return nil, fail("VALIDATION_ERROR", 422)
			}
		default:
			return nil, fail("VALIDATION_ERROR", 422)
		}
	}
	brands, err := brandWindowIDs(q)
	if err != nil {
		return nil, err
	}
	if len(brands) == 0 {
		brands = []string{""}
	}
	var values map[string]activityCount
	if a.Config.EmployeeActivityView {
		err = db.Transaction(func(tx *gorm.DB) error {
			var e error
			values, e = readEmployeeActivity(tx, q.Get("from"), q.Get("to"), q.Get("application_id"), brands)
			return e
		}, &sql.TxOptions{ReadOnly: true})
		if err != nil {
			return nil, fail("DEPENDENCY_UNAVAILABLE", 503)
		}
		if err := requireAdmin(db, p); err != nil {
			return nil, err
		}
	}
	items := make([]activityCount, 0, len(brands))
	for _, b := range brands {
		item, ok := values[b]
		if !ok {
			item = activityCount{BrandID: b, State: "NOT_CONNECTED"}
		}
		items = append(items, item)
	}
	return Result{Status: 200, Headers: map[string]string{"Cache-Control": "no-store"}, Body: map[string]any{"from": q.Get("from"), "to": q.Get("to"), "application_id": q.Get("application_id"), "items": items}}, nil
}

func readEmployeeActivity(db *gorm.DB, from, to, app string, brands []string) (map[string]activityCount, error) {
	invalid := errors.New("invalid employee activity projection")
	if db.Dialector.Name() != "postgres" {
		return nil, invalid
	}
	rows, err := db.Raw(`SELECT brand_scope,complete,active_employee_count FROM
 (SELECT brand_scope,complete,active_employee_count,row_number() OVER(PARTITION BY brand_scope) AS n
 FROM public.ops_employee_activity_snapshots WHERE from_date=CAST(? AS date) AND to_date=CAST(? AS date)
 AND application_scope=? AND brand_scope IN ?) AS observations WHERE n<=2`, from, to, app, brands).Rows()
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	cols, err := rows.ColumnTypes()
	if err != nil {
		return nil, err
	}
	if cols[1].DatabaseTypeName() != "BOOL" || cols[2].DatabaseTypeName() != "INT8" {
		return nil, invalid
	}
	values := map[string]activityCount{}
	for rows.Next() {
		var brand string
		var complete *bool
		var n *int64
		if err := rows.Scan(&brand, &complete, &n); err != nil {
			return nil, err
		}
		addActivitySnapshot(values, brand, complete, n)
	}
	return values, rows.Err()
}

func addActivitySnapshot(values map[string]activityCount, brand string, complete *bool, n *int64) {
	item := activityCount{BrandID: brand, State: "UNAVAILABLE"}
	if _, duplicate := values[brand]; !duplicate && complete != nil {
		if !*complete {
			item.State = "NOT_CONNECTED"
		} else if n != nil && *n >= 0 && *n <= 1<<53-1 {
			item.State = "AVAILABLE"
			item.Count = n
		}
	}
	values[brand] = item
}
