package core

import (
	"encoding/json"
	"errors"
	"time"

	"gorm.io/gorm"
)

type promotionReader struct {
	ID       string          `json:"task_id"`
	Module   string          `json:"module"`
	Rule     string          `json:"rule_id"`
	Action   string          `json:"action"`
	Scope    json.RawMessage `json:"scope"`
	Version  int64           `json:"version"`
	Claim    string          `json:"claim_id,omitempty"`
	Deadline time.Time       `json:"deadline"`
	State    string          `json:"state"`
	Reason   string          `json:"reason,omitempty"`
}

func (s promotionStore) lastCatalog(module string) (serviceTaskWorkspace, error) {
	var row serviceTaskWorkspace
	err := s.rows(s.key("completed", module, "")).Order("sequence_id DESC").Take(&row).Error
	if err != nil {
		return row, err
	}
	var task promotionReader
	return row, readPromotionRow(row, &task)
}

func (s promotionStore) activity(module, rule string) (string, json.RawMessage, error) {
	row, err := s.lastCatalog(module)
	if err != nil {
		return "", nil, authorizationLookup(err, "ACTIVITY_REQUIRED", 409)
	}
	var catalog struct {
		Activities []json.RawMessage `json:"activities"`
	}
	if json.Unmarshal([]byte(row.Payload), &catalog) != nil {
		return "", nil, fail("PROMOTION_INTEGRITY_FAILED", 503)
	}
	for _, scope := range catalog.Activities {
		var item struct {
			Rule string `json:"rule_id"`
		}
		if json.Unmarshal(scope, &item) == nil && item.Rule == rule {
			return row.TaskID, scope, nil
		}
	}
	return "", nil, fail("ACTIVITY_REQUIRED", 409)
}

func (s promotionStore) stored(module string) (any, error) {
	row, err := s.lastCatalog(module)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return map[string]any{"result": nil}, nil
	}
	if err != nil {
		return nil, err
	}
	return s.catalogView(row, module)
}

// Project only this employee's latest confirmation and report per rule. The live
// catalog remains the sole authority for writing standards and starting reads.
func (s promotionStore) catalogView(row serviceTaskWorkspace, module string) (any, error) {
	latest := s.rows(s.key("standards")).Model(&serviceTaskWorkspace{}).Select("MAX(sequence_id)").Group("task_id")
	var versions []serviceTaskWorkspace
	if err := s.db.Select("task_id", "summary").Where("sequence_id IN (?)", latest).Find(&versions).Error; err != nil {
		return nil, err
	}
	records := map[string]json.RawMessage{}
	previous := map[string]json.RawMessage{}
	for _, v := range versions {
		var snapshot promotionSnapshot
		if json.Unmarshal([]byte(v.Summary), &snapshot) != nil || snapshot.ConfirmedBy != s.user.EmployeeID || snapshot.ConfirmedAt == nil {
			return nil, fail("PROMOTION_INTEGRITY_FAILED", 503)
		}
		records[v.TaskID] = snapshot.Record
		if module == "P3" {
			previous[v.TaskID] = snapshot.Record
		}
	}
	if module == "P4" {
		lastReports := s.rows(s.key("reports")).Model(&serviceTaskWorkspace{}).Select("MAX(sequence_id)").Group("idempotency_key")
		var reports []serviceTaskWorkspace
		if err := s.db.Select("task_id", "idempotency_key", "summary").Where("sequence_id IN (?)", lastReports).Find(&reports).Error; err != nil {
			return nil, err
		}
		for _, v := range reports {
			var t promotionReader
			if json.Unmarshal([]byte(v.Summary), &t) != nil || t.ID != v.TaskID || t.Rule != v.IdempotencyKey ||
				t.Action != "capture" || t.Module != "P4" || t.State != "COMPLETE" {
				return nil, fail("PROMOTION_INTEGRITY_FAILED", 503)
			}
			previous[t.Rule] = t.Scope
		}
	}
	return map[string]any{"result": json.RawMessage(row.Payload), "records": records, "previous": previous}, nil
}

func samePromotionIdentity(scope, record json.RawMessage) bool {
	type identity struct {
		Rule string `json:"rule_id"`
		Name string `json:"name"`
		Kind string `json:"kind"`
	}
	var actual, original identity
	return json.Unmarshal(scope, &actual) == nil && json.Unmarshal(record, &original) == nil &&
		actual == original && original.Rule != "" && original.Name != "" && original.Kind != ""
}

func (s promotionStore) start(module, rule string) (any, error) {
	if err := s.allow(module, true); err != nil {
		return nil, err
	}
	task := promotionReader{ID: newID(), Module: module, Rule: rule, Action: "catalog", State: "WAITING", Deadline: now().Add(150 * time.Second)}
	if rule != "" {
		_, scope, err := s.activity(module, rule)
		if err != nil {
			return nil, err
		}
		task.Action, task.Scope = "capture", scope
		current, err := s.snapshot(rule, 0)
		if err != nil {
			return nil, err
		}
		if current != nil {
			if !samePromotionIdentity(scope, current.Record) {
				return nil, fail("ACTIVITY_REQUIRED", 409)
			}
			task.Version = current.Version
		}
	}
	row := serviceTaskWorkspace{TaskKey: s.key("reader", task.ID), TaskID: task.ID, EmployeeScope: s.key("pending", module, rule), IdempotencyKey: task.ID}
	if rule != "" {
		// The reader task is unique by task key. Group reports by their original rule.
		row.IdempotencyKey = rule
	}
	if err := s.save(row, task, json.RawMessage("{}")); err != nil {
		return nil, err
	}
	return task, s.log(module, "request", "success", task.audit())
}

func (t promotionReader) audit() map[string]any {
	return map[string]any{"task_id": t.ID, "operation": t.Action, "rule_id": t.Rule, "version": t.Version, "state": t.State, "reason": t.Reason}
}

func (s promotionStore) reader(op string, in promotionRequest) (any, error) {
	if !rapidoActivityID.MatchString(in.Task) {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	var row serviceTaskWorkspace
	if err := s.db.Take(&row, "task_key = ? AND employee_id = ?", s.key("reader", in.Task), s.user.EmployeeID).Error; err != nil {
		return nil, authorizationLookup(err, "RESOURCE_NOT_FOUND", 404)
	}
	var task promotionReader
	if err := readPromotionRow(row, &task); err != nil {
		return nil, err
	}
	if task.ID != in.Task || row.TaskID != task.ID {
		return nil, fail("PROMOTION_INTEGRITY_FAILED", 503)
	}
	if err := s.allow(task.Module, task.State != "COMPLETE"); err != nil {
		return nil, err
	}
	response := map[string]any{"task": &task}
	if task.State == "COMPLETE" || task.State == "FAILED" {
		if op != "task" {
			return nil, fail("TASK_CONFLICT", 409)
		}
		if task.State == "COMPLETE" {
			if task.Action == "catalog" {
				body, err := s.catalogView(row, task.Module)
				if err != nil {
					return nil, err
				}
				response["catalog"] = body
			} else {
				response["result"] = json.RawMessage(row.Payload)
			}
		}
		return response, nil
	}
	if !now().Before(task.Deadline) {
		return nil, fail("TASK_EXPIRED", 409)
	}
	if task.Action == "catalog" {
		// A late reply must never publish over a newer directory request.
		var newer int64
		groups := []string{s.key("pending", task.Module, ""), s.key("completed", task.Module, "")}
		if err := s.db.Model(&serviceTaskWorkspace{}).Where("employee_scope IN ? AND sequence_id > ?", groups, row.SequenceID).Count(&newer).Error; err != nil {
			return nil, err
		}
		if newer != 0 {
			return nil, fail("TASK_CONFLICT", 409)
		}
	} else {
		current, err := s.snapshot(task.Rule, 0)
		if err != nil {
			return nil, err
		}
		version := int64(0)
		if current != nil {
			version = current.Version
		}
		if version != task.Version {
			return nil, fail("REVISION_CONFLICT", 409)
		}
		if op == "task" && task.State == "CLAIMED" && in.Claim == task.Claim {
			response["standard"] = current
		}
	}
	data := json.RawMessage("{}")
	switch op {
	case "task":
		return response, nil
	case "claim":
		if task.State != "WAITING" {
			return nil, fail("TASK_CONFLICT", 409)
		}
		task.State, task.Claim = "CLAIMED", newID()
	case "complete", "fail":
		if task.State != "CLAIMED" || task.Claim == "" || in.Claim != task.Claim {
			return nil, fail("TASK_CONFLICT", 409)
		}
		task.Claim = ""
		if op == "fail" {
			switch in.Reason {
			case "LOGIN", "UNAVAILABLE", "MISMATCH", "INTERRUPTED":
				task.State, task.Reason = "FAILED", in.Reason
			default:
				return nil, fail("VALIDATION_ERROR", 422)
			}
		} else {
			if len(in.Payload) == 0 {
				return nil, fail("VALIDATION_ERROR", 422)
			}
			if task.Action == "capture" {
				var report struct {
					Task       string `json:"task_id"`
					Rule       string `json:"rule_id"`
					Comparison *struct {
						Record struct {
							Version int64 `json:"version"`
						} `json:"record"`
					} `json:"comparison"`
				}
				if json.Unmarshal(in.Payload, &report) != nil || report.Task != task.ID || report.Rule != task.Rule ||
					(report.Comparison == nil) != (task.Version == 0) || report.Comparison != nil && report.Comparison.Record.Version != task.Version {
					return nil, fail("REVISION_CONFLICT", 409)
				}
			}
			task.State, data = "COMPLETE", in.Payload
			row.EmployeeScope = s.key("completed", task.Module, task.Rule)
			if task.Action == "capture" {
				row.EmployeeScope = s.key("reports")
			}
		}
	}
	if err := s.save(row, task, data); err != nil {
		return nil, err
	}
	return response, s.log(task.Module, op, "success", task.audit())
}

func (s promotionStore) reports(rule string) (any, error) {
	var rows []serviceTaskWorkspace
	if err := s.rows(s.key("reports")).Where("idempotency_key = ?", rule).Order("sequence_id DESC").Limit(10).Find(&rows).Error; err != nil {
		return nil, err
	}
	reports := make([]json.RawMessage, 0, len(rows))
	for _, row := range rows {
		var task promotionReader
		if err := readPromotionRow(row, &task); err != nil {
			return nil, err
		}
		if task.Rule != rule || task.Action != "capture" || task.State != "COMPLETE" || task.ID != row.TaskID {
			return nil, fail("PROMOTION_INTEGRITY_FAILED", 503)
		}
		reports = append(reports, json.RawMessage(row.Payload))
	}
	return map[string]any{"reports": reports}, nil
}
