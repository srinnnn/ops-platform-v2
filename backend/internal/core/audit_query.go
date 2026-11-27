package core

import (
	"net/http"
	"net/url"

	"gorm.io/gorm"
)

type auditEventFilters struct {
	brandID       string
	actorID       string
	applicationID string
}

func parseAuditEventFilters(query url.Values) (auditEventFilters, error) {
	filters := auditEventFilters{query.Get("brand_id"), query.Get("actor_id"), query.Get("application_id")}
	for _, value := range []string{filters.brandID, filters.actorID, filters.applicationID} {
		if value != "" && !validID(value) {
			return auditEventFilters{}, fail("VALIDATION_ERROR", http.StatusUnprocessableEntity)
		}
	}
	return filters, nil
}

func (f auditEventFilters) cursorScope() string {
	return "audit:" + f.brandID + ":" + f.actorID + ":" + f.applicationID
}

func (filters auditEventFilters) apply(query *gorm.DB) *gorm.DB {
	if filters.brandID != "" {
		query = query.Where("brand_id = ?", filters.brandID)
	}
	if filters.actorID != "" {
		query = query.Where("actor_id = ?", filters.actorID)
	}
	if filters.applicationID != "" {
		query = query.Where("application_id = ?", filters.applicationID)
	}
	return query
}

func readAuditEventRows(tx *gorm.DB, filters auditEventFilters) ([]AuditEvent, error) {
	rows := []AuditEvent{}
	err := filters.apply(tx.Order("id")).Find(&rows).Error
	return rows, err
}

func (a *App) readAuditEvents(tx *gorm.DB, r *http.Request, principal Principal) (any, error) {
	if err := requireAdmin(tx, principal); err != nil {
		return nil, err
	}
	params := r.URL.Query()
	// Preserve the legacy query parser for callers using the original mode.
	newMode := hasAuditChronologicalOptions(r.URL.RawQuery)
	if newMode {
		var err error
		params, err = url.ParseQuery(r.URL.RawQuery)
		if err != nil {
			return nil, fail("VALIDATION_ERROR", 422)
		}
	}
	filters, err := parseAuditEventFilters(params)
	if err != nil {
		return nil, err
	}
	if newMode {
		return a.readChronologicalAuditEvents(tx, r, principal, params, filters)
	}
	rows, err := readAuditEventRows(tx, filters)
	if err != nil {
		return nil, err
	}
	return a.mgPage(r, principal, filters.cursorScope(), rows)
}
