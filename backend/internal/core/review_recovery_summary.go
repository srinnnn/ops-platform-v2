package core

import (
	"encoding/json"
	"gorm.io/gorm"
)

type reviewRecoverySummary struct {
	State        string `json:"state"`
	DeviceSuffix string `json:"device_suffix"`
	Held         bool   `json:"store_held"`
	Mode         string `json:"recovery_mode"`
	Seconds      *int64 `json:"recovery_seconds,omitempty"`
}

// Load only the visible administrative page. The input references originate
// from Core bindings. Neither device secrets nor merchant payloads are read.
func (a *App) reviewRecoveryPage(db *gorm.DB, brand, app string, tasks map[string]string) (map[string]reviewRecoverySummary, error) {
	out := map[string]reviewRecoverySummary{}
	if len(tasks) == 0 || !a.supportsReviewStart(brand, app) {
		return out, nil
	}
	var ids, keys []string
	for id := range tasks {
		if validID(id) {
			ids = append(ids, id)
			keys = append(keys, reviewSourceKeyFor(reviewStartScope, id), releaseTimingKey(id))
		}
	}
	if len(ids) == 0 {
		return out, nil
	}
	var executions []Execution
	if err := db.Where("id IN ? AND brand_id = ? AND source_application = ? AND kind = ?", ids, brand, "ops-p4-review", "EMPLOYEE_AGENT").Find(&executions).Error; err != nil {
		return nil, err
	}
	var locks []AccountLock
	if err := db.Where("execution_id IN ?", ids).Find(&locks).Error; err != nil {
		return nil, err
	}
	held := map[string]string{}
	for _, l := range locks {
		held[l.ExecutionID] = l.AccountRef
	}
	var records []IdempotencyRecord
	if err := db.Select("key_hash,request_hash,response").Where("key_hash IN ?", keys).Find(&records).Error; err != nil {
		return nil, err
	}
	index := map[string]IdempotencyRecord{}
	for _, row := range records {
		index[row.KeyHash] = row
	}
	expired, err := expiredExportPickups(db, executions, now())
	if err != nil {
		return nil, err
	}
	for _, ex := range executions {
		if expired[ex.ID] {
			ex.State = "EXPIRED"
		}
		task := tasks[ex.ID]
		if task == "" || task != mapString(ex.Envelope, "task_id") || mapString(ex.Envelope, "application_id") != app || ex.AccountRef == "" {
			continue
		}
		s := reviewRecoverySummary{State: ex.State, Held: held[ex.ID] == ex.AccountRef, Mode: reviewRecoveryMode(ex)}
		src := index[reviewSourceKeyFor(reviewStartScope, ex.ID)]
		var in reviewStart
		if json.Unmarshal([]byte(src.Response), &in) == nil && src.RequestHash == digest(in) && in.ExecutionID == ex.ID && in.BrandID == brand && in.ApplicationID == app && in.TaskID == task {
			s.DeviceSuffix = reviewSuffix(in.BindingID)
		}
		row := index[releaseTimingKey(ex.ID)]
		var seconds int64
		if ex.ClosureState == "RECEIVED" && json.Unmarshal([]byte(row.Response), &seconds) == nil && seconds >= 0 && digest(seconds) == row.RequestHash {
			s.Seconds = &seconds
		}
		out[ex.ID] = s
	}
	return out, nil
}
