package core

import (
	"encoding/json"
	"math/big"
	"net/http"
	"net/url"
	"time"

	"gorm.io/gorm"
)

const maxTimingMilliseconds = 1<<53 - 1

type measuredAverage struct {
	count   int64
	totalMS big.Int
}

func (m *measuredAverage) add(valueJSON, endJSON json.RawMessage, from *time.Time, until time.Time) {
	var value *int64
	var end *time.Time
	if json.Unmarshal(valueJSON, &value) != nil || json.Unmarshal(endJSON, &end) != nil {
		return
	}
	if value == nil || *value < 0 || *value > maxTimingMilliseconds || end == nil || (from != nil && end.Before(*from)) || !end.Before(until) || end.After(now()) {
		return
	}
	m.count++
	m.totalMS.Add(&m.totalMS, big.NewInt(*value))
}

func (m *measuredAverage) total() *int64 {
	if m.count == 0 || m.totalMS.BitLen() > 53 {
		return nil
	}
	n := m.totalMS.Int64()
	return &n
}

func (m *measuredAverage) average() *int64 {
	if m.count == 0 {
		return nil
	}
	// Keep half-millisecond ties independent of database row order.
	var rounded big.Int
	rounded.Add(&m.totalMS, big.NewInt(m.count/2))
	n := rounded.Quo(&rounded, big.NewInt(m.count)).Int64()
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
		if len(v) != 1 || k != "from" && k != "to" && k != "brand_id" && k != "module_id" && k != "date_basis" && k != "application_id" {
			return nil, fail("VALIDATION_ERROR", 422)
		}
	}
	if q.Has("date_basis") {
		if q.Get("date_basis") != "task_created" || (q.Has("application_id") && !validID(q.Get("application_id"))) ||
			(q.Has("brand_id") && !validID(q.Get("brand_id"))) || (q.Has("module_id") && !checkModule(q.Get("module_id"))) {
			return nil, fail("VALIDATION_ERROR", 422)
		}
		return a.nativeExecutionTiming(db, p, q)
	}
	if q.Has("application_id") {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	brand := q.Get("brand_id")
	_, brandPresent := q["brand_id"]
	module := q.Get("module_id")
	_, modulePresent := q["module_id"]
	to, err := time.ParseInLocation(time.DateOnly, q.Get("to"), auditShanghai)
	if err != nil || (brandPresent && !validID(brand)) || (modulePresent && !checkModule(module)) {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	var from *time.Time
	if values, present := q["from"]; present {
		start, err := time.ParseInLocation(time.DateOnly, values[0], auditShanghai)
		if err != nil || to.Before(start) {
			return nil, fail("VALIDATION_ERROR", 422)
		}
		from = &start
	}
	until := to.AddDate(0, 0, 1)
	var execution, delivery measuredAverage
	timingState := "NOT_CONNECTED"
	var selectedScopes []taskWorkspaceScopeKey
	for scope := range a.taskWorkspaceGrants {
		if (brandPresent && scope.brand != brand) || (modulePresent && scope.module != module) {
			continue
		}
		selectedScopes = append(selectedScopes, scope)
		// A workspace grant enables storage. Only these publishers document a timing projection.
		if scope == legacyWorkspaceScope || (scope.module == "P1" &&
			(scope.application == legacyDailyApp || scope.application == pairedDailyWorkspaceApp)) {
			timingState = "NO_DATA"
		}
	}
	if len(selectedScopes) > 0 {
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
				ExecutionFinishedAt, DeliveryFinishedAt json.RawMessage
				Timing                                  struct{ ExecutionMs, DeliveryMs json.RawMessage }
			}
			if json.Unmarshal(raw, &data) != nil || id != data.TaskID || brand != "" && brand != data.BrandID {
				continue
			}
			for _, trusted := range selectedScopes {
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
	human := a.humanEffort(db, from, to, brand, module)
	if err := requireAdmin(db, p); err != nil {
		return nil, err
	}
	if execution.count > 0 || delivery.count > 0 {
		timingState = "AVAILABLE"
	}
	return map[string]any{
		"execution_count": execution.count, "execution_avg_ms": execution.average(), "execution_total_ms": execution.total(),
		"delivery_count": delivery.count, "delivery_avg_ms": delivery.average(),
		"source": "应用任务工作区耗时回执", "timing_state": timingState,
		"human_effort": human,
	}, nil
}
