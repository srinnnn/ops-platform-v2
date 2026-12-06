package core

import (
	"context"
	"database/sql"
	"errors"
	"maps"
	"slices"
	"time"

	"gorm.io/gorm"
)

type effortGroup struct {
	Count int64 `json:"sample_count"`
	Saved int64 `json:"saved_ms"`
}
type weeklyEffort struct {
	WeekStart string `json:"week_start"`
	effortGroup
	Cumulative int64 `json:"cumulative_saved_ms"`
}
type moduleEffort struct {
	ModuleID string `json:"module_id"`
	effortGroup
}

func addEffort(groups map[string]effortGroup, key string, saved int64) {
	g := groups[key]
	g.Count++
	g.Saved += saved
	groups[key] = g
}

type humanEffortSummary struct {
	Operations   []effortOperation `json:"operations"`
	Weekly       []weeklyEffort    `json:"weekly"`
	ByModule     []moduleEffort    `json:"by_module"`
	State        string            `json:"state"`
	Baseline     *int64            `json:"manual_baseline_ms"`
	Intervention *int64            `json:"human_intervention_ms"`
	Saved        *int64            `json:"saved_ms"`
	Ratio        *float64          `json:"savings_ratio"`
	Count        *int64            `json:"sample_count"`
}

func emptyHumanEffort(state string) humanEffortSummary {
	return humanEffortSummary{State: state, Operations: []effortOperation{}, Weekly: []weeklyEffort{}, ByModule: []moduleEffort{}}
}

func (a *App) humanEffort(db *gorm.DB, from *time.Time, to time.Time, brand, module string) humanEffortSummary {
	return a.readHumanEffort(db, from, to, brand, module, nil)
}
func (a *App) readHumanEffort(db *gorm.DB, from *time.Time, to time.Time, brand, module string, page *effortSamplePage) humanEffortSummary {
	if !a.Config.HumanEffortView {
		return emptyHumanEffort("NOT_CONNECTED")
	}
	unavailable := emptyHumanEffort("UNAVAILABLE")
	if db.Dialector.Name() != "postgres" {
		return unavailable
	}
	ctx, cancel := context.WithTimeout(db.Statement.Context, time.Second)
	defer cancel()
	var result humanEffortSummary
	err := db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		// Strip Unicode whitespace without returning evidence references to the application.
		const whitespace = " \t\n\v\f\r\u0085\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000"
		query := tx.Table(`(SELECT base.*,count(*) OVER (PARTITION BY brand_id,module_id,projection->>'operation_id',projection->>'task_ref') AS public_occurrences FROM (SELECT task_key,measurement_date,brand_id,module_id,manual_baseline_ms,human_intervention_ms,
 baseline_approval_ref,execution_evidence_ref,scope_comparable,business_status,
 to_jsonb(s)->'public_operation' AS projection, count(*) OVER(PARTITION BY task_key) AS occurrences FROM public.ops_human_effort_samples AS s) AS base) AS samples`).
			Select("task_key,measurement_date,brand_id,module_id,manual_baseline_ms,human_intervention_ms,occurrences,projection,public_occurrences").
			Where("business_status = ? AND scope_comparable IS TRUE", "COMPLETED").
			Where("btrim(baseline_approval_ref, ?) <> '' AND btrim(execution_evidence_ref, ?) <> ''", whitespace, whitespace).
			Where("(measurement_date <= CAST(? AS date) OR measurement_date IS NULL)", to.Format(time.DateOnly))
		if from != nil {
			query = query.Where("(measurement_date >= CAST(? AS date) OR measurement_date IS NULL)", from.Format(time.DateOnly))
		}
		if brand != "" {
			query = query.Where("brand_id = ?", brand)
		}
		if module != "" {
			query = query.Where("module_id = ?", module)
		}
		if page != nil {
			query = query.Order(`(projection->>'task_ref') COLLATE "C"`)
		}
		rows, err := query.Rows()
		if err != nil {
			return err
		}
		defer rows.Close()
		columns, err := rows.ColumnTypes()
		if err != nil {
			return err
		}
		invalid := errors.New("invalid human effort sample")
		if columns[1].DatabaseTypeName() != "DATE" || columns[4].DatabaseTypeName() != "INT8" || columns[5].DatabaseTypeName() != "INT8" {
			return invalid
		}
		operations := map[operationKey]*effortOperation{}
		weeks, modules := map[string]effortGroup{}, map[string]effortGroup{}
		var count, baseline, intervention int64
		for rows.Next() {
			var key, b, m string
			var date time.Time
			var raw []byte
			var publicOccurrences int64
			var manual, actual, occurrences int64
			if err := rows.Scan(&key, &date, &b, &m, &manual, &actual, &occurrences, &raw, &publicOccurrences); err != nil {
				return err
			}
			if key == "" || !validID(b) || !checkModule(m) || occurrences != 1 || count >= maxTimingMilliseconds || manual < 0 || actual < 0 || manual > maxTimingMilliseconds-baseline || actual > maxTimingMilliseconds-intervention {
				return invalid
			}
			if err := collectEffortOperation(operations, raw, publicOccurrences, b, m, date, manual, actual, page); err != nil {
				return err
			}
			count++
			baseline += manual
			intervention += actual
			weekStart := date.AddDate(0, 0, -(int(date.Weekday())+6)%7).Format(time.DateOnly)
			addEffort(weeks, weekStart, manual-actual)
			addEffort(modules, m, manual-actual)
		}
		if err := rows.Err(); err != nil {
			return err
		}
		if count == 0 {
			result = emptyHumanEffort("NO_DATA")
			result.Count = &count
			return nil
		}
		saved := baseline - intervention
		result = humanEffortSummary{State: "AVAILABLE", Count: &count, Baseline: &baseline, Intervention: &intervention, Saved: &saved}
		result.Operations = make([]effortOperation, 0, len(operations))
		for _, group := range operations {
			result.Operations = append(result.Operations, *group)
		}
		slices.SortFunc(result.Operations, compareEffortOperations)
		var cumulative int64
		for _, key := range slices.Sorted(maps.Keys(weeks)) {
			group := weeks[key]
			cumulative += group.Saved
			result.Weekly = append(result.Weekly, weeklyEffort{key, group, cumulative})
		}
		for _, key := range slices.Sorted(maps.Keys(modules)) {
			result.ByModule = append(result.ByModule, moduleEffort{key, modules[key]})
		}
		if baseline > 0 {
			ratio := float64(saved) / float64(baseline)
			result.Ratio = &ratio
		}
		return nil
	}, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return unavailable
	}
	return result
}
