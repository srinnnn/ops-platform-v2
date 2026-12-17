package core

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	"gorm.io/gorm"
)

const platformExecutionSource = "core_executions"

type platformTask struct {
	ID              string     `json:"execution_id"`
	Task            string     `json:"task_id"`
	DisplayName     string     `json:"display_name,omitempty"`
	ExecutionDevice string     `json:"execution_device,omitempty"`
	Brand           string     `json:"brand_id"`
	App             string     `json:"application_id"`
	State           string     `json:"state"`
	Created         time.Time  `json:"created_at"`
	ScheduledFor    *time.Time `json:"scheduled_for,omitempty"`
	ScheduleStatus  string     `json:"schedule_status,omitempty"`
	moduleID        string
}
type platformGroup struct {
	Brand    string `json:"brand_id"`
	App      string `json:"application_id"`
	ModuleID string `json:"module_id"`
	State    string `json:"state"`
	Count    int    `json:"count"`
}

var platformStatusStates = map[string][]string{
	"scheduled":  {"SCHEDULED"},
	"pending":    {"SCHEDULED", "QUEUED"},
	"running":    {"CLAIMED", "RUNNING", "UPLOAD_PENDING", "VALIDATING"},
	"waiting":    {"WAITING_FOR_USER", "AUTH_EXPIRED"},
	"completed":  {"EXECUTION_COMPLETED"},
	"failed":     {"FAILED"},
	"unknown":    {"OUTCOME_UNKNOWN"},
	"cancelling": {"CANCEL_REQUESTED", "CLEANUP_PENDING"},
	"cancelled":  {"CANCELLED"},
	"expired":    {"EXPIRED"},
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
		case "module_id":
			if admin || !checkModule(v[0]) {
				return nil, fail("VALIDATION_ERROR", 422)
			}
		case "view":
			if admin || v[0] != "tasks" {
				return nil, fail("VALIDATION_ERROR", 422)
			}
		case "include_counts":
			if admin || q.Get("view") != "tasks" || (v[0] != "true" && v[0] != "false") || (v[0] == "true" && q.Has("cursor")) {
				return nil, fail("VALIDATION_ERROR", 422)
			}
		case "cursor":
			if admin || !validID(v[0]) {
				return nil, fail("VALIDATION_ERROR", 422)
			}
		case "status":
			if admin || len(platformStatusStates[v[0]]) == 0 {
				return nil, fail("VALIDATION_ERROR", 422)
			}
		case "q":
			term := strings.TrimSpace(v[0])
			if admin || term == "" || !utf8.ValidString(term) || utf8.RuneCountInString(term) > 100 {
				return nil, fail("VALIDATION_ERROR", 422)
			}
			q.Set(k, strings.ToLower(term))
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

// Browser reviews retain the historical EMPLOYEE_AGENT envelope target. Only
// the matching Core execution kind and activity review identify the device.
func platformReviewDevice(ex Execution) string {
	body := ex.Envelope
	if ex.SourceApplication != "ops-p4-review" || mapString(body, "source_application") != ex.SourceApplication ||
		!anfActivityScope(ex.BrandID, mapString(body, "application_id")) || mapString(body, "brand_id") != ex.BrandID ||
		!validID(mapString(body, "task_id")) || !reviewDispatchEnvelope(body) ||
		mapString(body, "target_account_ref") != digest([]string{ex.BrandID, releasedReviewShop(ex.BrandID)}) {
		return ""
	}
	switch {
	case ex.Kind == browserReviewKind && mapString(body, "task_type") == browserReviewType:
		return "browser"
	case ex.Kind == "EMPLOYEE_AGENT" && mapString(body, "task_type") == "review":
		return "employee"
	}
	return ""
}

// The claim query excludes expired rows before the periodic sweep persists EXPIRED.
// Keep the stored state intact for authorization and recovery.
func platformExecutionState(ex Execution, at time.Time) string {
	if ex.SourceApplication == "ops-p4-review" && (ex.Kind == "EMPLOYEE_AGENT" || ex.Kind == browserReviewKind) && ex.State == "QUEUED" &&
		ex.ResourceID == "" && ex.LeaseID == "" && ex.Fence == 0 && !ex.ExpiresAt.IsZero() && !ex.ExpiresAt.After(at) {
		return "EXPIRED"
	}
	return ex.State
}

// Both immediate and scheduled Rapido tasks have an execution expiry. Only
// confirmed Chrome coupon appointments have the additional pickup deadline.
// Read in batches before counts and filtering, leaving the stored execution intact.
func expiredCouponPickups(db *gorm.DB, rows []Execution, at time.Time) (map[string]bool, error) {
	expired := map[string]bool{}
	candidates := map[string]Execution{}
	ids := []string{}
	for _, e := range rows {
		if e.SourceApplication == "ops-p4-review" && e.Kind == "EMPLOYEE_AGENT" && e.State == "QUEUED" && e.ResourceID == "" && e.LeaseID == "" && e.Fence == 0 && rapidoScope(e.BrandID, mapString(e.Envelope, "application_id")) {
			if platformExecutionState(e, at) == "EXPIRED" {
				expired[e.ID] = true
				continue
			}
			ids = append(ids, e.ID)
			candidates[e.ID] = e
		}
	}
	if len(ids) == 0 {
		return expired, nil
	}
	db = db.Session(&gorm.Session{NewDB: true})
	var migration SchemaMigration
	if err := db.Select("version").Take(&migration, "version = ?", scheduleSchema).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return expired, nil
		}
		return nil, err
	}
	var plans []reviewSchedule
	if err := db.Select("execution_id,employee_id,task_id,brand_id,application_id,due_at").Where("execution_id IN ? AND status = ? AND due_at <= ?", ids, "DISPATCHED", at.Add(-scheduledPickupWindow)).Find(&plans).Error; err != nil {
		return nil, err
	}
	keys := []string{}
	byKey := map[string]reviewSchedule{}
	for _, s := range plans {
		e, ok := candidates[s.ExecutionID]
		if !ok || s.EmployeeID != e.EmployeeID || s.BrandID != e.BrandID || s.ApplicationID != mapString(e.Envelope, "application_id") || s.TaskID != mapString(e.Envelope, "task_id") || !scheduledPickupExpired(s, e, at) {
			continue
		}
		key := reviewSourceKeyFor(reviewStartScope, s.ExecutionID)
		keys = append(keys, key)
		byKey[key] = s
	}
	if len(keys) == 0 {
		return expired, nil
	}
	var records []IdempotencyRecord
	if err := db.Select("key_hash,response,request_hash").Where("key_hash IN ?", keys).Find(&records).Error; err != nil {
		return nil, err
	}
	for _, record := range records {
		s, ok := byKey[record.KeyHash]
		var in reviewStart
		if ok && json.Unmarshal([]byte(record.Response), &in) == nil && digest(in) == record.RequestHash && in.ExecutionID == s.ExecutionID && in.TaskID == s.TaskID && in.BrandID == s.BrandID && in.ApplicationID == s.ApplicationID && in.ChromeRapidoCoupon && in.ScheduledReviews && matchingChromeDue(in, s.DueAt) {
			expired[s.ExecutionID] = true
		}
	}
	return expired, nil
}

// Keyset batches release the result set before additional authorization reads.
func scanPlatformExecutions(db *gorm.DB, q url.Values, cursor Execution, visit func(Execution, platformTask) (bool, error)) error {
	if brand := q.Get("brand_id"); brand != "" {
		db = db.Where("brand_id = ?", brand)
	}
	if module := q.Get("module_id"); module != "" {
		sources := []string{}
		for source, boundModule := range serviceModules {
			if boundModule == module {
				sources = append(sources, source)
			}
		}
		db = db.Where("source_application IN ?", sources)
	}
	at := now()
	for {
		page := db.Session(&gorm.Session{}).Select("id, employee_id, source_application, brand_id, envelope, state, created_at, kind, expires_at, resource_id, lease_id, fence")
		if cursor.ID != "" {
			page = page.Where("created_at < ? OR (created_at = ? AND id < ?)", cursor.CreatedAt, cursor.CreatedAt, cursor.ID)
		}
		var rows []Execution
		if err := page.Order("created_at DESC, id DESC").Limit(128).Find(&rows).Error; err != nil {
			return err
		}
		ids := make([]string, len(rows))
		for i, row := range rows {
			ids[i] = row.ID
		}
		names, err := readExecutionDisplayNames(db, ids)
		if err != nil {
			return err
		}
		expired, err := expiredCouponPickups(db, rows, at)
		if err != nil {
			return err
		}
		for _, row := range rows {
			moduleID := serviceModules[row.SourceApplication]
			app := mapString(row.Envelope, "application_id")
			if moduleID == "" || !validID(app) || !validID(row.BrandID) || (q.Get("application_id") != "" && app != q.Get("application_id")) {
				continue
			}
			task := mapString(row.Envelope, "task_id")
			if !validID(task) {
				task = ""
			}
			state := platformExecutionState(row, at)
			if expired[row.ID] {
				state = "EXPIRED"
			}
			stop, err := visit(row, platformTask{ID: row.ID, Task: task, DisplayName: names[row.ID].DisplayName, ExecutionDevice: platformReviewDevice(row), Brand: row.BrandID, App: app, State: state, Created: row.CreatedAt, moduleID: moduleID})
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
			Where("brand_memberships.employee_id = ? AND brand_memberships.brand_id = ? AND brand_memberships.active = ? AND brand_memberships.confirmed = ? AND brands.status = ?", p.EmployeeID, brand, true, true, "ACTIVE").
			Take(&membership).Error
		if err != nil {
			return nil, authorizationLookup(err, "PERMISSION_DENIED", 403)
		}
	}
	permitted, canRead := a.platformTaskAccess(db, p)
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
		// The anchor uses immutable ordering fields so status transitions do not invalidate a page.
		if err := owned.Session(&gorm.Session{}).Select("id,created_at").Take(&cursor, "id = ?", id).Error; err != nil {
			return nil, authorizationLookup(err, "VALIDATION_ERROR", 422)
		}
	}
	includeCounts := q.Get("include_counts") == "true"
	states := platformStatusStates[q.Get("status")]
	taskView := q.Get("view") == "tasks"
	if !taskView && len(states) > 0 {
		candidates := states
		if q.Get("status") == "expired" {
			candidates = []string{"EXPIRED", "QUEUED"}
		}
		owned = owned.Where("state IN ?", candidates)
	}
	counts := map[string]int{"all": 0, "pending": 0, "running": 0, "waiting": 0, "failed": 0}
	items := []platformTask{}
	next := ""
	term := q.Get("q")
	brandNames := map[string]string{}
	// Recent authorized records win even when a newer state or title no longer
	// matches the filter. Retain keys across the cursor to suppress prior-page repeats.
	type taskKey struct{ brand, module, application, task, execution string }
	seen := map[taskKey]bool{}
	scanStart := cursor
	pastAnchor := true
	if taskView && cursor.ID != "" {
		scanStart = Execution{}
		pastAnchor = false
	}
	err = scanPlatformExecutions(owned, q, scanStart, func(ex Execution, t platformTask) (bool, error) {
		key := taskKey{brand: t.Brand, module: t.moduleID, application: t.App, task: t.Task}
		if t.Task == "" {
			key.execution = t.ID
		}
		if taskView && seen[key] {
			return false, nil
		}
		if allowed, err := canRead(ex, t); err != nil || !allowed {
			return false, err
		}
		if taskView {
			seen[key] = true
			if !pastAnchor {
				if t.ID == cursor.ID {
					pastAnchor = true
				}
				return false, nil
			}
		}
		if includeCounts {
			counts["all"]++
			for _, group := range []string{"pending", "running", "waiting", "failed"} {
				if contains(platformStatusStates[group], t.State) {
					counts[group]++
					break
				}
			}
		}
		if len(states) > 0 && !contains(states, t.State) {
			return false, nil
		}
		if term != "" && !strings.Contains(strings.ToLower(t.Task), term) && !strings.Contains(strings.ToLower(t.ID), term) && !strings.Contains(strings.ToLower(t.DisplayName), term) {
			name, found := brandNames[t.Brand]
			if !found {
				var brand Brand
				if err := db.Select("name").Take(&brand, "id = ?", t.Brand).Error; err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
					return false, err
				}
				name = strings.ToLower(brand.Name)
				brandNames[t.Brand] = name
			}
			if !strings.Contains(name, term) {
				return false, nil
			}
		}
		if len(items) == 50 {
			next = items[49].ID
			return !includeCounts, nil
		}
		items = append(items, t)
		return false, nil
	})
	if err != nil {
		return nil, err
	}
	if !pastAnchor {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	if err := readPlatformScheduleTimes(db, p.EmployeeID, items); err != nil {
		return nil, err
	}
	result := map[string]any{"source": platformExecutionSource, "items": items, "next_cursor": next}
	if includeCounts {
		result["counts"] = counts
	}
	return result, nil
}

func readPlatformScheduleTimes(db *gorm.DB, employee string, items []platformTask) error {
	ids := make([]string, 0, len(items))
	for _, item := range items {
		if item.State == "SCHEDULED" || item.moduleID == "P4" && item.State == "CANCELLED" && item.Task != "" {
			ids = append(ids, item.ID)
		}
	}
	if len(ids) == 0 {
		return nil
	}
	var migration SchemaMigration
	err := db.Select("version").Take(&migration, "version = ?", scheduleSchema).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil
	}
	if err != nil {
		return err
	}
	var rows []reviewSchedule
	if err := db.Select("execution_id,task_id,brand_id,application_id,due_at,status").Where("employee_id = ? AND status IN ? AND execution_id IN ?",
		employee, []string{"SCHEDULED", "BLOCKED"}, ids).Find(&rows).Error; err != nil {
		return err
	}
	byID := make(map[string]reviewSchedule, len(rows))
	for _, row := range rows {
		byID[row.ExecutionID] = row
	}
	for i := range items {
		item := &items[i]
		row, ok := byID[item.ID]
		if !ok || row.TaskID != item.Task || row.BrandID != item.Brand || row.ApplicationID != item.App || row.DueAt.IsZero() {
			continue
		}
		switch {
		case item.State == "SCHEDULED" && row.Status == "SCHEDULED":
			due := row.DueAt.UTC()
			item.ScheduledFor = &due
		case item.moduleID == "P4" && item.State == "CANCELLED" && row.Status == "BLOCKED":
			item.ScheduleStatus = "BLOCKED"
		}
	}
	return nil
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
	type groupKey struct{ brand, app, state, moduleID string }
	groups := map[groupKey]int{}
	total := 0
	err = scanPlatformExecutions(db.Model(&Execution{}).Where("created_at >= ? AND created_at < ?", from.UTC(), to.AddDate(0, 0, 1).UTC()), q, Execution{}, func(_ Execution, t platformTask) (bool, error) {
		groups[groupKey{brand: t.Brand, app: t.App, state: t.State, moduleID: t.moduleID}]++
		total++
		return false, nil
	})
	if err != nil {
		return nil, err
	}
	items := []platformGroup{}
	for k, n := range groups {
		items = append(items, platformGroup{Brand: k.brand, App: k.app, ModuleID: k.moduleID, State: k.state, Count: n})
	}
	sort.Slice(items, func(i, j int) bool {
		a, b := items[i], items[j]
		if a.Brand != b.Brand {
			return a.Brand < b.Brand
		}
		if a.App != b.App {
			return a.App < b.App
		}
		if a.State != b.State {
			return a.State < b.State
		}
		return a.ModuleID < b.ModuleID
	})
	return map[string]any{"source": platformExecutionSource, "from": q.Get("from"), "to": q.Get("to"), "items": items, "total": total}, nil
}

// Share current scope and delegated historical binding checks between list and detail.
func (a *App) platformTaskAccess(db *gorm.DB, p Principal) (func(string, string, string) (bool, error), func(Execution, platformTask) (bool, error)) {
	type permissionKey struct{ brand, module, app string }
	permissions := map[permissionKey]bool{}
	history := a.Config.HistoricalReviewAccess
	permitted := func(brand, module, app string) (bool, error) {
		key := permissionKey{brand, module, app}
		if allowed, ok := permissions[key]; ok {
			return allowed, nil
		}
		err := authorizeAccess(db, p, brand, module, app, "view", false)
		if err == nil && platformReviewScope(module, app) {
			grantedScope := a.Config.SharedWorkload != nil && a.Config.SharedWorkload.VerifierRef != "" && a.reviewScopeEnabled(brand, app)
			if history != nil {
				grantedScope = history.includesScope(brand, app)
			}
			if !grantedScope {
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
	canRead := func(ex Execution, t platformTask) (bool, error) {
		allowed, err := permitted(t.Brand, t.moduleID, t.App)
		if err != nil || !allowed {
			return false, err
		}
		if platformReviewScope(t.moduleID, t.App) {
			var err error
			if history != nil {
				err = history.authorizeExecution(db, ex, t)
			} else {
				err = a.reviewExecutionAuthorized(db, ex)
			}
			if err != nil {
				if isAuthorizationDenial(err) {
					return false, nil
				}
				return false, err
			}
		}
		return true, nil
	}
	return permitted, canRead
}
