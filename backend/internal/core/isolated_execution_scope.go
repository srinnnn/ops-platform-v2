package core

import "gorm.io/gorm"

// isolatedExecutionScope is an internal execution boundary, never an HTTP DTO.
// A caller must construct it from its already validated module configuration.
// AccountRef and resource ownership are part of the boundary, not just labels.
type isolatedExecutionScope struct {
	EmployeeID, BrandID, ApplicationID, SourceApplication, AccountRef, ResourceID string
	TaskID                                                                        string
	// ClearanceExecutionID pins the claim to the employee's confirmed task.
	ClearanceExecutionID string
}

func (s *isolatedExecutionScope) valid() bool {
	return s != nil && validID(s.EmployeeID) && validID(s.BrandID) && validID(s.ApplicationID) &&
		validID(s.SourceApplication) && validID(s.AccountRef) && validID(s.ResourceID) && (s.TaskID == "" || validID(s.TaskID))
}

func (s *isolatedExecutionScope) matches(ex Execution) bool {
	return s.valid() && ex.EmployeeID == s.EmployeeID && ex.BrandID == s.BrandID &&
		ex.SourceApplication == s.SourceApplication && ex.AccountRef == s.AccountRef &&
		mapString(ex.Envelope, "application_id") == s.ApplicationID && (s.TaskID == "" || mapString(ex.Envelope, "task_id") == s.TaskID)
}

func (s *isolatedExecutionScope) executions(q *gorm.DB) *gorm.DB {
	q = q.Model(&Execution{})
	if !s.valid() {
		q.AddError(fail("PERMISSION_DENIED", 403))
		return q
	}
	q = q.Where("employee_id = ? AND brand_id = ? AND source_application = ? AND account_ref = ?",
		s.EmployeeID, s.BrandID, s.SourceApplication, s.AccountRef)
	switch q.Dialector.Name() {
	case "postgres":
		q = q.Where("CAST(envelope AS jsonb)->>'application_id' = ?", s.ApplicationID)
		if s.TaskID != "" {
			q = q.Where("CAST(envelope AS jsonb)->>'task_id' = ?", s.TaskID)
		}
		return q
	case "mysql":
		q = q.Where("JSON_UNQUOTE(JSON_EXTRACT(envelope, '$.application_id')) = ?", s.ApplicationID)
		if s.TaskID != "" {
			q = q.Where("JSON_UNQUOTE(JSON_EXTRACT(envelope, '$.task_id')) = ?", s.TaskID)
		}
		return q
	case "sqlite":
		q = q.Where("json_extract(envelope, '$.application_id') = ?", s.ApplicationID)
		if s.TaskID != "" {
			q = q.Where("json_extract(envelope, '$.task_id') = ?", s.TaskID)
		}
		return q
	default:
		q.AddError(fail("DEPENDENCY_UNAVAILABLE", 503))
		return q
	}
}

func (s *isolatedExecutionScope) notifications(q *gorm.DB) *gorm.DB {
	if s == nil {
		return q
	}
	return q.Where("execution_id IN (?)", s.executions(q.Session(&gorm.Session{NewDB: true}).Model(&Execution{})).Select("id"))
}
