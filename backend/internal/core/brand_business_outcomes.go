package core

import (
	"database/sql"
	"net/http"
	"net/url"
	"time"

	"gorm.io/gorm"
)

type brandBusinessOutcome struct {
	BrandID                string `json:"brand_id"`
	State                  string `json:"state"`
	Total                  *int64 `json:"total"`
	Completed              *int64 `json:"completed"`
	Failed                 *int64 `json:"failed"`
	Unknown                *int64 `json:"unknown"`
	ConfirmedTerminalCount *int64 `json:"confirmed_terminal_count"`
}

func (a *App) brandBusinessOutcomes(db *gorm.DB, r *http.Request, p Principal) (any, error) {
	ctx, cancel := auditQueryContext(r)
	defer cancel()
	db = db.WithContext(ctx)
	if err := requireAdmin(db, p); err != nil {
		return nil, err
	}
	q, brands, err := outcomeWindowQuery(r, true)
	if err != nil {
		return nil, err
	}
	if q.Get("date_basis") == "task_created" {
		return a.nativeBrandBusinessOutcomes(db, p, q, brands)
	}
	var windows map[string]*brandOutcomeWindow
	if a.Config.BusinessOutcomesView {
		err = db.Transaction(func(tx *gorm.DB) error {
			var readErr error
			windows, readErr = readBusinessOutcomeWindows(tx, q.Get("from"), q.Get("to"), brands, q.Get("application_id"))
			return readErr
		}, &sql.TxOptions{ReadOnly: true})
		if err != nil {
			return nil, fail("DEPENDENCY_UNAVAILABLE", 503)
		}
		if err := requireAdmin(db, p); err != nil {
			return nil, err
		}
	}
	items := make([]brandBusinessOutcome, 0, len(brands))
	for _, b := range brands {
		item := brandBusinessOutcome{BrandID: b, State: "NOT_CONNECTED"}
		if w := windows[b]; w != nil {
			if w.invalid {
				item.State = "UNAVAILABLE"
			} else if all, ok := w.scopes["ALL"]; ok {
				item = brandBusinessOutcome{b, all.State, all.Total, all.Completed, all.Failed, all.Unknown, all.ConfirmedTerminalCount}
			}
		}
		items = append(items, item)
	}
	return Result{Status: 200, Headers: map[string]string{"Cache-Control": "no-store"}, Body: map[string]any{"from": q.Get("from"), "to": q.Get("to"), "application_id": q.Get("application_id"), "items": items}}, nil
}

func outcomeWindowQuery(r *http.Request, batch bool) (url.Values, []string, error) {
	q, err := url.ParseQuery(r.URL.RawQuery)
	invalid := fail("VALIDATION_ERROR", 422)
	if err != nil {
		return nil, nil, invalid
	}
	for k := range q {
		switch k {
		case "from", "to", "brand_id":
		case "date_basis":
			if len(q[k]) != 1 || q.Get(k) != "task_created" {
				return nil, nil, invalid
			}
		case "application_id":
			id := q.Get(k)
			if len(q[k]) != 1 || (id != "" && !validID(id)) {
				return nil, nil, invalid
			}
		default:
			return nil, nil, invalid
		}
	}
	brands, err := brandWindowIDs(q)
	if err != nil || (batch && len(brands) == 0) || (!batch && len(brands) > 1) {
		return nil, nil, invalid
	}
	return q, brands, nil
}

// Validate the exact Shanghai window and the explicit batch of brands before querying a projection.
func brandWindowIDs(q url.Values) ([]string, error) {
	invalid := fail("VALIDATION_ERROR", 422)
	if len(q["from"]) != 1 || len(q["to"]) != 1 || len(q["brand_id"]) > 100 {
		return nil, invalid
	}
	start, startErr := time.ParseInLocation(time.DateOnly, q.Get("from"), auditShanghai)
	end, endErr := time.ParseInLocation(time.DateOnly, q.Get("to"), auditShanghai)
	if startErr != nil || endErr != nil || end.Before(start) {
		return nil, invalid
	}
	seen := map[string]bool{}
	for _, id := range q["brand_id"] {
		if !validID(id) || seen[id] {
			return nil, invalid
		}
		seen[id] = true
	}
	return q["brand_id"], nil
}
