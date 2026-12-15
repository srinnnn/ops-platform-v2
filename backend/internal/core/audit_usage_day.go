package core

import (
	"gorm.io/gorm"
	"net/url"
	"time"
)

type dailyUsageRow struct {
	Source        string `json:"source_application"`
	Category      string `json:"category"`
	ActorID       string `json:"actor_id"`
	BrandID       string `json:"brand_id"`
	ModuleID      string `json:"module_id"`
	ApplicationID string `json:"application_id"`
	Action        string `json:"action"`
	Status        string `json:"status"`
	Count         int64  `json:"count"`
}

// Group on the immutable audit identities. The catalog is only used to label
// known apps, so an unmatched legacy ID cannot become a current module.
func dailyAuditUsage(tx *gorm.DB, raw string, verified bool) (any, error) {
	q, err := url.ParseQuery(raw)
	if err != nil || validateAuditDashboardQuery(q, "date", "actor_id", "brand_id", "application_id", "action", "module_id") != nil || q.Get("date") == "" {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	at := now()
	day, err := auditSummaryDate(q.Get("date"), at)
	if err != nil {
		return nil, err
	}
	f, err := parseAuditEventFilters(q)
	if err != nil {
		return nil, err
	}
	sql := f.apply(tx.Model(&AuditEvent{})).Where("occurred_at >= ? AND occurred_at < ? AND received_at <= ?", day.UTC(), day.AddDate(0, 0, 1).UTC(), at)
	if v := q.Get("action"); v != "" {
		if !validID(v) {
			return nil, fail("VALIDATION_ERROR", 422)
		}
		sql = sql.Where("action = ?", v)
	}
	mod := q.Get("module_id")
	if mod != "" && !checkModule(mod) {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	var apps []Application
	if err := tx.Select("id,module_id").Find(&apps).Error; err != nil {
		return nil, err
	}
	labels := map[string]string{}
	for _, app := range apps {
		labels[app.ID] = app.ModuleID
	}
	const groups = "source, category, actor_id, brand_id, application_id, action, status"
	var rows []dailyUsageRow
	if err := sql.Select(groups + ",count(*) AS count").Group(groups).Order(groups).Scan(&rows).Error; err != nil {
		return nil, err
	}
	items := []dailyUsageRow{}
	users, logins := map[string]bool{}, map[string]bool{}
	var actions int64
	for _, r := range rows {
		r.ModuleID = labels[r.ApplicationID]
		if mod != "" && r.ModuleID != mod {
			continue
		}
		items = append(items, r)
		if r.ActorID == "" || r.Status != "success" {
			continue
		}
		if r.Source == "ops-core" && r.Category == "AUTHENTICATION" && r.Action == "identity.login.success" {
			logins[r.ActorID] = true
		}
		if contains([]string{"ops-p1-data", "ops-p2-image", "ops-p3-config", "ops-p4-review"}, r.Source) && serviceModules[r.Source] == r.ModuleID && r.Category == "BUSINESS" && r.ModuleID != "" && r.Action == "execute" {
			users[r.ActorID] = true
			actions += r.Count
		}
	}
	var active any
	if verified {
		active = len(users)
	}
	var logged any = len(logins)
	if mod != "" || f.brandID != "" || f.applicationID != "" || q.Get("action") != "" {
		logged = nil
	}
	return map[string]any{"date": day.Format(time.DateOnly), "items": items, "login_employee_count": logged, "business_employee_count": active, "business_execute_count": actions, "as_of": at}, nil
}
