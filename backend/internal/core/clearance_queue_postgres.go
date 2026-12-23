package core

import (
	"encoding/json"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

// PostgreSQL stores the envelope as text. Read it without a JSON cast so one
// damaged historical row cannot fail every shared claim. Probe without row
// locks, then lock only unchanged, eligible rows, preserving queue order.
func postgresSharedQueueCandidates(base *gorm.DB) ([]Execution, error) {
	type probeRow struct {
		ID        string
		CreatedAt *time.Time
		Envelope  *string
	}
	const pageSize, maxCandidates = 100, 100
	var candidates []Execution
	var cursorTime *time.Time
	var cursorID string
	for len(candidates) < maxCandidates {
		var rows []probeRow
		probe := base.Session(&gorm.Session{}).Select("id", "created_at", "envelope").Order("created_at, id").Limit(pageSize)
		if cursorID != "" {
			if cursorTime == nil {
				probe = probe.Where("created_at IS NULL AND id > ?", cursorID)
			} else {
				probe = probe.Where("created_at > ? OR (created_at = ? AND id > ?) OR created_at IS NULL", *cursorTime, *cursorTime, cursorID)
			}
		}
		if err := probe.Find(&rows).Error; err != nil {
			return nil, err
		}
		if len(rows) == 0 {
			break
		}
		var unchanged []clause.Expression
		for _, row := range rows {
			cursorTime, cursorID = row.CreatedAt, row.ID
			if row.Envelope == nil {
				continue
			}
			var envelope map[string]any
			if json.Unmarshal([]byte(*row.Envelope), &envelope) != nil || envelope == nil || mapString(envelope, "application_id") == clearanceWorkspaceApplication {
				continue
			}
			unchanged = append(unchanged, clause.And(clause.Eq{Column: "id", Value: row.ID}, clause.Eq{Column: "envelope", Value: *row.Envelope}))
			if len(unchanged) == maxCandidates-len(candidates) {
				break
			}
		}
		if len(unchanged) > 0 {
			var locked []Execution
			query := base.Session(&gorm.Session{}).Where(clause.Or(unchanged...)).
				Clauses(clause.Locking{Strength: "UPDATE", Options: "SKIP LOCKED"}).Order("created_at, id")
			if err := query.Find(&locked).Error; err != nil {
				return nil, err
			}
			candidates = append(candidates, locked...)
		}
	}
	return candidates, nil
}
