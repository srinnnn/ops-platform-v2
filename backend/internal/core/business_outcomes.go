package core

import (
	"database/sql"
	"errors"
	"net/http"

	"gorm.io/gorm"
)

type businessOutcomeCounts struct {
	State                  string `json:"state"`
	Total                  *int64 `json:"total"`
	Completed              *int64 `json:"completed"`
	Pending                *int64 `json:"pending"`
	Failed                 *int64 `json:"failed"`
	Unknown                *int64 `json:"unknown"`
	ConfirmedTerminalCount *int64 `json:"confirmed_terminal_count"`
}

type domainOutcomes struct {
	ModuleID string `json:"module_id"`
	businessOutcomeCounts
	domainObservation
}

func (a *App) businessOutcomes(db *gorm.DB, r *http.Request, p Principal) (any, error) {
	ctx, cancel := auditQueryContext(r)
	defer cancel()
	db = db.WithContext(ctx)
	if err := requireAdmin(db, p); err != nil {
		return nil, err
	}
	q, _, err := outcomeWindowQuery(r, false)
	if err != nil {
		return nil, err
	}
	if q.Get("date_basis") == "task_created" {
		return a.nativeBusinessOutcomes(db, p, q)
	}
	// Dispatch and receipt records establish platform activity, not final business outcomes.
	missing := businessOutcomeCounts{State: "NOT_CONNECTED"}
	domains := make([]domainOutcomes, 0, 4)
	for _, id := range []string{"P1", "P2", "P3", "P4"} {
		domains = append(domains, domainOutcomes{id, missing, emptyDomainObservation("NOT_CONNECTED")})
	}
	totals := missing
	if a.Config.BusinessOutcomesView {
		var observed map[string]businessOutcomeCounts
		err := db.Transaction(func(tx *gorm.DB) error {
			var readErr error
			observed, readErr = readBusinessOutcomeSnapshots(tx, q.Get("from"), q.Get("to"), q.Get("brand_id"), q.Get("application_id"))
			return readErr
		}, &sql.TxOptions{ReadOnly: true})
		if err != nil {
			return nil, fail("DEPENDENCY_UNAVAILABLE", http.StatusServiceUnavailable)
		}
		if result, ok := observed["ALL"]; ok {
			totals = result
		}
		for i, domain := range domains {
			if result, ok := observed[domain.ModuleID]; ok {
				domains[i].businessOutcomeCounts = result
			}
		}
		if err := requireAdmin(db, p); err != nil {
			return nil, err
		}
	}
	if a.Config.DomainObservationsView {
		var observations map[string]domainObservation
		err := db.Transaction(func(tx *gorm.DB) error {
			var readErr error
			observations, readErr = readDomainObservations(tx, q)
			return readErr
		}, &sql.TxOptions{ReadOnly: true})
		for i, domain := range domains {
			if err != nil {
				domains[i].domainObservation = emptyDomainObservation("UNAVAILABLE")
			} else if observation, ok := observations[domain.ModuleID]; ok {
				domains[i].domainObservation = observation
			}
		}
		if err := requireAdmin(db, p); err != nil {
			return nil, err
		}
	}
	return Result{Status: http.StatusOK, Headers: map[string]string{"Cache-Control": "no-store"}, Body: map[string]any{"from": q.Get("from"), "to": q.Get("to"), "brand_id": q.Get("brand_id"), "application_id": q.Get("application_id"), "domains": domains, "totals": totals}}, nil
}

type brandOutcomeWindow struct {
	scopes  map[string]businessOutcomeCounts
	invalid bool
}

func (w *brandOutcomeWindow) add(scope *string, c businessOutcomeCounts) {
	if scope == nil || (*scope != "ALL" && !checkModule(*scope)) {
		w.invalid = true
		return
	}
	if _, duplicate := w.scopes[*scope]; duplicate {
		w.invalid = true
		return
	}
	for _, n := range []*int64{c.Total, c.Completed, c.Pending, c.Failed, c.Unknown, c.ConfirmedTerminalCount} {
		if n == nil || *n < 0 || *n > 1<<53-1 {
			w.invalid = true
			return
		}
	}
	if *c.Completed+*c.Failed > *c.ConfirmedTerminalCount || *c.ConfirmedTerminalCount+*c.Pending+*c.Unknown > *c.Total {
		w.invalid = true
		return
	}
	w.scopes[*scope] = c
}

func (w *brandOutcomeWindow) validateTotal() {
	all, ok := w.scopes["ALL"]
	if !ok {
		return
	}
	var sum int64
	for scope, d := range w.scopes {
		if scope == "ALL" {
			continue
		}
		if *d.Total > *all.Total {
			w.invalid = true
			return
		}
		sum += *d.Total
	}
	if len(w.scopes) == 5 && *all.Total > sum {
		w.invalid = true
	}
}

func readBusinessOutcomeWindows(db *gorm.DB, from, to string, brands []string, application string) (map[string]*brandOutcomeWindow, error) {
	if db.Dialector.Name() != "postgres" {
		return nil, errors.New("outcome view requires PostgreSQL")
	}
	// There are at most five legal scopes per brand. Six rows already prove a malformed window.
	rows, err := db.Raw(`SELECT brand_scope,module_scope,total,completed,pending,failed,unknown,confirmed_terminal_count
	FROM (SELECT brand_scope,module_scope,total,completed,pending,failed,unknown,confirmed_terminal_count,
	row_number() OVER (PARTITION BY brand_scope) AS n
	FROM public.ops_business_outcome_snapshots AS snapshot
	WHERE from_date=CAST(? AS date) AND to_date=CAST(? AS date) AND brand_scope IN ?
	AND coalesce(to_jsonb(snapshot)->'application_scope', '""'::jsonb)=to_jsonb(CAST(? AS text))) AS window_rows
	WHERE n<=6`, from, to, brands, application).Rows()
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	types, err := rows.ColumnTypes()
	if err != nil {
		return nil, err
	}
	for _, column := range types[2:] {
		if column.DatabaseTypeName() != "INT8" {
			return nil, errors.New("invalid outcome column type")
		}
	}
	windows := map[string]*brandOutcomeWindow{}
	for rows.Next() {
		var brand string
		var scope *string
		c := businessOutcomeCounts{State: "AVAILABLE"}
		if err := rows.Scan(&brand, &scope, &c.Total, &c.Completed, &c.Pending, &c.Failed, &c.Unknown, &c.ConfirmedTerminalCount); err != nil {
			return nil, err
		}
		if windows[brand] == nil {
			windows[brand] = &brandOutcomeWindow{scopes: map[string]businessOutcomeCounts{}}
		}
		windows[brand].add(scope, c)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	for _, window := range windows {
		window.validateTotal()
	}
	return windows, nil
}

func readBusinessOutcomeSnapshots(db *gorm.DB, from, to, brand, application string) (map[string]businessOutcomeCounts, error) {
	windows, err := readBusinessOutcomeWindows(db, from, to, []string{brand}, application)
	if err != nil {
		return nil, err
	}
	w := windows[brand]
	if w == nil {
		return nil, nil
	}
	if w.invalid {
		return nil, errors.New("invalid business outcome snapshot")
	}
	return w.scopes, nil
}
