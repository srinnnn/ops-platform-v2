package core

import (
	"encoding/json"
	"math"
	"net/http"
	"net/url"
	"time"

	"gorm.io/gorm"
)

type measuredAverage struct {
	count int64
	mean  float64
}

func (m *measuredAverage) add(value *int64, end *time.Time, from, until time.Time) {
	if value == nil || *value < 0 || *value > 1<<53-1 || end == nil || end.Before(from) || !end.Before(until) || end.After(now()) {
		return
	}
	m.count++
	m.mean += (float64(*value) - m.mean) / float64(m.count)
}
func (m measuredAverage) average() *int64 {
	if m.count == 0 {
		return nil
	}
	n := int64(math.Round(m.mean))
	return &n
}

// Applications publish only measured intervals in the optional timing projection.
// The workspace task key authenticates the publisher scope independently of its JSON.
func (a *App) readExecutionTiming(db *gorm.DB, r *http.Request, p Principal) (any, error) {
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
	for k, v := range q {
		if len(v) != 1 || k != "from" && k != "to" && k != "brand_id" {
			return nil, fail("VALIDATION_ERROR", 422)
		}
	}
	brand := q.Get("brand_id")
	from, e1 := time.ParseInLocation(time.DateOnly, q.Get("from"), auditShanghai)
	to, e2 := time.ParseInLocation(time.DateOnly, q.Get("to"), auditShanghai)
	if e1 != nil || e2 != nil || to.Before(from) || (brand != "" && !validID(brand)) {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	until := to.AddDate(0, 0, 1)
	var execution, delivery measuredAverage
	if len(a.taskWorkspaceGrants) > 0 {
		service, _, err := a.sharedTrust()
		if err != nil {
			return nil, err
		}
		rows, err := db.Model(&serviceTaskWorkspace{}).Select("task_id, task_key, summary").Rows()
		if err != nil {
			return nil, err
		}
		defer rows.Close()
		for rows.Next() {
			var id, key string
			var raw []byte
			if err := rows.Scan(&id, &key, &raw); err != nil {
				return nil, err
			}
			var data struct {
				TaskID                                  string `json:"task_id"`
				BrandID                                 string `json:"brand_id"`
				AppID                                   string `json:"application_id"`
				ExecutionFinishedAt, DeliveryFinishedAt *time.Time
				Timing                                  struct{ ExecutionMs, DeliveryMs *int64 }
			}
			if json.Unmarshal(raw, &data) != nil || id != data.TaskID || brand != "" && brand != data.BrandID {
				continue
			}
			for trusted := range a.taskWorkspaceGrants {
				if trusted.brand != data.BrandID || trusted.application != data.AppID {
					continue
				}
				scope := workspaceScope{service: service.ServiceID, module: trusted.module, app: trusted.application, brand: trusted.brand}
				if key != scope.key("task", id) {
					continue
				}
				execution.add(data.Timing.ExecutionMs, data.ExecutionFinishedAt, from, until)
				delivery.add(data.Timing.DeliveryMs, data.DeliveryFinishedAt, from, until)
				break
			}
		}
		if err := rows.Err(); err != nil {
			return nil, err
		}
		if err := rows.Close(); err != nil {
			return nil, err
		}
	}
	if err := requireAdmin(db, p); err != nil {
		return nil, err
	}
	return map[string]any{"execution_count": execution.count, "execution_avg_ms": execution.average(), "delivery_count": delivery.count, "delivery_avg_ms": delivery.average(), "source": "应用任务工作区耗时回执"}, nil
}
