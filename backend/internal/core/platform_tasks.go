package core

import (
	"errors"
	"gorm.io/gorm"
	"net/http"
	"net/url"
	"sort"
	"time"
)

const platformExecutionSource = "core_executions"

type platformTask struct {
	ID      string    `json:"execution_id"`
	Task    string    `json:"task_id"`
	Brand   string    `json:"brand_id"`
	App     string    `json:"application_id"`
	State   string    `json:"state"`
	Created time.Time `json:"created_at"`
}
type platformGroup struct {
	Brand string `json:"brand_id"`
	App   string `json:"application_id"`
	State string `json:"state"`
	Count int    `json:"count"`
}

func platformQuery(r *http.Request, admin bool) (url.Values, error) {
	q, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	for k, v := range q {
		if len(v) != 1 {
			return nil, fail("VALIDATION_ERROR", 422)
		}
		switch k {
		case "brand_id", "application_id":
			if !validID(v[0]) {
				return nil, fail("VALIDATION_ERROR", 422)
			}
		case "cursor":
			if admin || !validID(v[0]) {
				return nil, fail("VALIDATION_ERROR", 422)
			}
		case "from", "to":
			if !admin {
				return nil, fail("VALIDATION_ERROR", 422)
			}
		default:
			return nil, fail("VALIDATION_ERROR", 422)
		}
	}
	return q, nil
}

// Keyset batches release the result set before additional authorization reads.
func scanPlatformExecutions(db *gorm.DB, q url.Values, cursor Execution, visit func(Execution, platformTask) (bool, error)) error {
	if brand := q.Get("brand_id"); brand != "" {
		db = db.Where("brand_id = ?", brand)
	}
	for {
		page := db.Session(&gorm.Session{}).Select("id, employee_id, source_application, brand_id, envelope, state, created_at")
		if cursor.ID != "" {
			page = page.Where("created_at < ? OR (created_at = ? AND id < ?)", cursor.CreatedAt, cursor.CreatedAt, cursor.ID)
		}
		var rows []Execution
		if err := page.Order("created_at DESC, id DESC").Limit(128).Find(&rows).Error; err != nil {
			return err
		}
		for _, row := range rows {
			app := mapString(row.Envelope, "application_id")
			if serviceModules[row.SourceApplication] == "" || !validID(app) || !validID(row.BrandID) || (q.Get("application_id") != "" && app != q.Get("application_id")) {
				continue
			}
			task := mapString(row.Envelope, "task_id")
			if !validID(task) {
				task = ""
			}
			stop, err := visit(row, platformTask{row.ID, task, row.BrandID, app, row.State, row.CreatedAt})
			if stop || err != nil {
				return err
			}
		}
		if len(rows) < 128 {
			return nil
		}
		cursor = rows[len(rows)-1]
	}
}
func platformReviewScope(module, app string) bool {
	return module == "P4" && (app == "p4-biore-review" || additionalReviewApplication(app))
}
func (a *App) platformTasks(db *gorm.DB, r *http.Request, p Principal) (any, error) {
	if p.Kind != "employee" {
		return nil, fail("PERMISSION_DENIED", 403)
	}
	q, err := platformQuery(r, false)
	if err != nil {
		return nil, err
	}
	ctx, cancel := auditQueryContext(r)
	defer cancel()
	db = db.WithContext(ctx)
	if brand := q.Get("brand_id"); brand != "" {
		var membership BrandMembership
		err := db.Model(&BrandMembership{}).Select("brand_memberships.brand_id").
			Joins("JOIN brands ON brands.id = brand_memberships.brand_id AND brands.epoch = brand_memberships.epoch").
			Where("brand_memberships.employee_id = ? AND brand_memberships.brand_id = ? AND brand_memberships.active = ? AND brands.status = ?", p.EmployeeID, brand, true, "ACTIVE").
			Take(&membership).Error
		if err != nil {
			return nil, authorizationLookup(err, "PERMISSION_DENIED", 403)
		}
	}
	type permissionKey struct{ brand, module, app string }
	permissions := map[permissionKey]bool{}
	permitted := func(brand, module, app string) (bool, error) {
		key := permissionKey{brand, module, app}
		if allowed, ok := permissions[key]; ok {
			return allowed, nil
		}
		err := authorizeAccess(db, p, brand, module, app, "view", false)
		if err == nil && platformReviewScope(module, app) {
			if a.Config.SharedWorkload == nil || a.Config.SharedWorkload.VerifierRef == "" || !a.reviewScopeEnabled(brand, app) {
				err = fail("PERMISSION_DENIED", 403)
			} else {
				err = authorizeAccess(db, p, brand, module, app, "execute", false)
			}
		}
		if err != nil && !isAuthorizationDenial(err) {
			return false, err
		}
		permissions[key] = err == nil
		return permissions[key], nil
	}
	if brand, app := q.Get("brand_id"), q.Get("application_id"); brand != "" && app != "" {
		var application Application
		if err := db.Select("module_id").Take(&application, "id = ?", app).Error; err != nil {
			return nil, authorizationLookup(err, "PERMISSION_DENIED", 403)
		}
		allowed, err := permitted(brand, application.ModuleID, app)
		if err != nil {
			return nil, err
		}
		if !allowed {
			return nil, fail("PERMISSION_DENIED", 403)
		}
	}
	owned := db.Model(&Execution{}).Where("employee_id = ?", p.EmployeeID)
	var cursor Execution
	if id := q.Get("cursor"); id != "" {
		if err := owned.Session(&gorm.Session{}).Select("id,created_at").Take(&cursor, "id = ?", id).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return nil, fail("VALIDATION_ERROR", 422)
			}
			return nil, err
		}
	}
	items := []platformTask{}
	next := ""
	err = scanPlatformExecutions(owned, q, cursor, func(ex Execution, t platformTask) (bool, error) {
		module := serviceModules[ex.SourceApplication]
		allowed, err := permitted(t.Brand, module, t.App)
		if err != nil || !allowed {
			return false, err
		}
		if platformReviewScope(module, t.App) {
			if err := a.reviewExecutionAuthorized(db, ex); err != nil {
				if isAuthorizationDenial(err) {
					return false, nil
				}
				return false, err
			}
		}
		if len(items) == 50 {
			next = items[49].ID
			return true, nil
		}
		items = append(items, t)
		return false, nil
	})
	if err != nil {
		return nil, err
	}
	return map[string]any{"source": platformExecutionSource, "items": items, "next_cursor": next}, nil
}
func (a *App) platformTaskSummary(db *gorm.DB, r *http.Request, p Principal) (any, error) {
	ctx, cancel := auditQueryContext(r)
	defer cancel()
	db = db.WithContext(ctx)
	if err := requireAdmin(db, p); err != nil {
		return nil, err
	}
	q, err := platformQuery(r, true)
	if err != nil {
		return nil, err
	}
	from, e1 := time.ParseInLocation(time.DateOnly, q.Get("from"), auditShanghai)
	to, e2 := time.ParseInLocation(time.DateOnly, q.Get("to"), auditShanghai)
	if e1 != nil || e2 != nil || to.Before(from) {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	groups := map[[3]string]int{}
	total := 0
	err = scanPlatformExecutions(db.Model(&Execution{}).Where("created_at >= ? AND created_at < ?", from.UTC(), to.AddDate(0, 0, 1).UTC()), q, Execution{}, func(_ Execution, t platformTask) (bool, error) {
		groups[[3]string{t.Brand, t.App, t.State}]++
		total++
		return false, nil
	})
	if err != nil {
		return nil, err
	}
	items := []platformGroup{}
	for k, n := range groups {
		items = append(items, platformGroup{k[0], k[1], k[2], n})
	}
	sort.Slice(items, func(i, j int) bool {
		a, b := items[i], items[j]
		if a.Brand != b.Brand {
			return a.Brand < b.Brand
		}
		if a.App != b.App {
			return a.App < b.App
		}
		return a.State < b.State
	})
	return map[string]any{"source": platformExecutionSource, "from": q.Get("from"), "to": q.Get("to"), "items": items, "total": total}, nil
}
