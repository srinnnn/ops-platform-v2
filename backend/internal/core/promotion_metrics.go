package core

import (
	"encoding/json"
	"time"

	"gorm.io/gorm"
)

// Workspace progress is not a merchant outcome. Keep this projection outside
// the P1/P4 counters and never read the activity payload.
type promotionMetrics struct {
	BrandID       string          `json:"brand_id"`
	ApplicationID string          `json:"application_id"`
	AsOf          time.Time       `json:"as_of"`
	ReadOnly      promotionCounts `json:"readonly"`
	Isolated      promotionCounts `json:"isolated"`
}

type promotionCounts struct {
	Tasks              int64  `json:"tasks"`
	Processing         int64  `json:"processing"`
	Waiting            int64  `json:"waiting"`
	Preview            int64  `json:"preview"`
	Exceptions         int64  `json:"exceptions"`
	Verified           int64  `json:"verified"`
	MeanElapsedSeconds *int64 `json:"mean_elapsed_seconds"`
	elapsed            int64
}

func promotionScopeActive(db *gorm.DB) bool {
	var count int64
	err := db.Model(&BrandApplication{}).
		Joins("JOIN brands ON brands.id = brand_applications.brand_id AND brands.status = ? AND brands.name = ? AND brands.verification_status = ?", "ACTIVE", "BAPE", "VERIFIED").
		Joins("JOIN applications ON applications.id = brand_applications.application_id AND applications.module_id = ? AND applications.active = ?", "P3", true).
		Where("brand_applications.brand_id = ? AND brand_applications.application_id = ? AND brand_applications.active = ?", bapeToolkitBrand, bapePromotionApp, true).Count(&count).Error
	return err == nil && count == 1
}

func (m *promotionMetrics) observe(raw workspaceJSON, start time.Time) bool {
	var s struct {
		Phase            string    `json:"phase"`
		Kind             string    `json:"kind"`
		Environment      string    `json:"environment"`
		UpdatedAt        time.Time `json:"updated_at"`
		LastInterruption *string   `json:"last_interruption"`
		ElapsedSeconds   *int64    `json:"elapsed_seconds"`
	}
	if json.Unmarshal([]byte(raw), &s) != nil || s.UpdatedAt.IsZero() || s.UpdatedAt.After(m.AsOf.Add(taskDashboardClockSkew)) {
		return false
	}
	if s.UpdatedAt.Before(start) {
		return true
	}
	if s.Kind != "COUPON" && s.Kind != "LADDER" && s.Kind != "SALE" {
		return false
	}
	c := &m.ReadOnly
	if s.Environment == "isolated" {
		c = &m.Isolated
	} else if s.Environment != "readonly" || (s.Phase != "collect" && s.Phase != "preview" && s.Phase != "blocked") {
		return false
	}
	switch {
	case s.LastInterruption != nil && *s.LastInterruption == "login":
		c.Waiting++
	case s.LastInterruption != nil || s.Phase == "uncertain" || s.Phase == "differences" || s.Phase == "blocked":
		c.Exceptions++
	case s.Phase == "collect" || s.Phase == "running" || s.Phase == "review":
		c.Processing++
	case s.Phase == "preview":
		c.Preview++
	case s.Phase == "passed":
		c.Verified++
	default:
		return false
	}
	if s.ElapsedSeconds == nil || *s.ElapsedSeconds < 0 || *s.ElapsedSeconds > s.UpdatedAt.Unix() {
		return false
	}
	c.Tasks++
	c.elapsed += *s.ElapsedSeconds
	mean := c.elapsed / c.Tasks
	c.MeanElapsedSeconds = &mean
	return true
}

func (a *App) promotionSnapshot(db *gorm.DB) *promotionMetrics {
	if _, ok := a.taskWorkspaceGrants[bapePromotionWorkspaceScope]; !ok {
		return nil
	}
	service, _, err := a.sharedTrust()
	if err != nil || !promotionScopeActive(db) {
		return nil
	}
	scope := workspaceScope{service: service.ServiceID, module: "P3", app: bapePromotionApp, brand: bapeToolkitBrand}
	snapshot := &promotionMetrics{BrandID: scope.brand, ApplicationID: scope.app, AsOf: now()}
	start := taskMetricWindow(snapshot.AsOf).WindowStart
	// One row per scoped task (unique task_key), replaced on every revision.
	// Indexed employee scopes isolate these tasks from other application data.
	var employees []string
	if db.Model(&Employee{}).Pluck("id", &employees).Error != nil {
		return nil
	}
	for len(employees) > 0 {
		keys := employees[:min(256, len(employees))]
		employees = employees[len(keys):]
		for i, id := range keys {
			keys[i] = scope.key("employee", id)
		}
		rows, err := db.Model(&serviceTaskWorkspace{}).Select("task_key, task_id, employee_scope, employee_id, summary").
			Where("employee_scope IN ?", keys).Rows()
		if err != nil {
			return nil
		}
		for rows.Next() {
			var row serviceTaskWorkspace
			if rows.Scan(&row.TaskKey, &row.TaskID, &row.EmployeeScope, &row.EmployeeID, &row.Summary) != nil ||
				row.TaskKey != scope.key("task", row.TaskID) || row.EmployeeScope != scope.key("employee", row.EmployeeID) ||
				!snapshot.observe(row.Summary, start) {
				rows.Close()
				return nil
			}
		}
		if rows.Close() != nil || rows.Err() != nil {
			return nil
		}
	}
	return snapshot
}
