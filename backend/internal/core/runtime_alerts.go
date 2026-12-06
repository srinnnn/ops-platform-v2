package core

import (
	"cmp"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"slices"
	"time"

	"gorm.io/gorm"
)

var alertServices = map[string]string{"P1": "P1 Functions", "P2": "P2 Functions", "P3": "P3 Functions", "P4": "P4 Functions", "CORE": "Core", "PORTAL": "Portal", "DATABASE": "数据库", "GATEWAY": "网关", "STORAGE": "共享存储", "SCHEDULER": "调度服务"}
var alertCategories = map[string]string{"ERROR_RATE": "错误率", "LATENCY": "响应延迟", "AVAILABILITY": "服务可用性", "CAPACITY": "资源容量", "DISPATCH": "任务派发"}
var alertSeverities = map[string]string{"INFO": "提示", "WARNING": "警告", "CRITICAL": "严重"}
var alertStatuses = map[string]string{"OPEN": "待核查", "ACKNOWLEDGED": "处理中", "RESOLVED": "已恢复"}

func parseRuntimeAlerts(raw []byte, from, to, checked time.Time) (runtimeAlerts, error) {
	invalid := errors.New("invalid public alert snapshot")
	var entries []map[string]json.RawMessage
	if json.Unmarshal(raw, &entries) != nil || entries == nil {
		return runtimeAlerts{}, invalid
	}
	result := runtimeAlerts{State: "NO_DATA", Items: []runtimeAlert{}}
	seen := map[string]bool{}
	until := to.AddDate(0, 0, 1)
	for _, entry := range entries {
		var event runtimeAlert
		if len(entry) != 7 {
			return runtimeAlerts{}, invalid
		}
		for key, target := range map[string]any{"id": &event.ID, "occurred_at": &event.OccurredAt, "service": &event.Service, "category": &event.Category, "severity": &event.Severity, "request_id": &event.RequestID, "status": &event.Status} {
			if json.Unmarshal(entry[key], target) != nil {
				return runtimeAlerts{}, invalid
			}
		}
		event.Service = alertServices[event.Service]
		event.Category = alertCategories[event.Category]
		event.Severity = alertSeverities[event.Severity]
		event.Status = alertStatuses[event.Status]
		if event.Service == "" || event.Category == "" || event.Severity == "" || event.Status == "" || !validID(event.ID) || seen[event.ID] || event.RequestID != nil && !validID(*event.RequestID) || event.OccurredAt.Before(from) || !event.OccurredAt.Before(until) || event.OccurredAt.After(checked) {
			return runtimeAlerts{}, invalid
		}
		event.OccurredAt = event.OccurredAt.UTC()
		seen[event.ID] = true
		result.Items = append(result.Items, event)
	}
	if len(result.Items) > 0 {
		result.State = "AVAILABLE"
		slices.SortFunc(result.Items, func(a, b runtimeAlert) int {
			return cmp.Or(b.OccurredAt.Compare(a.OccurredAt), cmp.Compare(a.ID, b.ID))
		})
	}
	return result, nil
}

func (a *App) runtimeAlerts(db *gorm.DB, from, to, checked time.Time) runtimeAlerts {
	disconnected := runtimeAlerts{State: monitoringNotConnected, Items: []runtimeAlert{}}
	if !a.Config.RuntimeAlertsView {
		return disconnected
	}
	unavailable := runtimeAlerts{State: "UNAVAILABLE", Items: []runtimeAlert{}}
	if db.Dialector.Name() != "postgres" {
		return unavailable
	}
	ctx, cancel := context.WithTimeout(db.Statement.Context, time.Second)
	defer cancel()
	result := disconnected
	err := db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		// Do not transfer partial windows, oversized payloads, or non-public view fields.
		rows, err := tx.Raw(`SELECT complete, CASE WHEN complete AND octet_length(items::text)<=1048576 THEN items END AS public_items
 FROM public.ops_runtime_alert_snapshots WHERE from_date=CAST(? AS date) AND to_date=CAST(? AS date) LIMIT 2`, from.Format(time.DateOnly), to.Format(time.DateOnly)).Rows()
		if err != nil {
			return err
		}
		defer rows.Close()
		types, err := rows.ColumnTypes()
		if err != nil {
			return err
		}
		if types[0].DatabaseTypeName() != "BOOL" || types[1].DatabaseTypeName() != "JSONB" {
			return errors.New("invalid public alert columns")
		}
		if !rows.Next() {
			return rows.Err()
		}
		var complete bool
		var raw []byte
		if err := rows.Scan(&complete, &raw); err != nil {
			return err
		}
		if rows.Next() {
			return errors.New("duplicate public alert window")
		}
		if err := rows.Err(); err != nil {
			return err
		}
		if complete {
			result, err = parseRuntimeAlerts(raw, from, to, checked)
		}
		return err
	}, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return unavailable
	}
	return result
}
