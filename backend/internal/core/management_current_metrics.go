package core

import (
	"net/url"
	"time"

	"gorm.io/gorm"
)

type authorizationSnapshot struct {
	State string    `json:"state"`
	AsOf  time.Time `json:"as_of"`
	Count int64     `json:"authorized_employee_count"`
}

// The candidates only bound the search; the existing permission algorithm is
// authoritative, including role actions, membership epochs and grant validity.
func currentAuthorizedEmployees(db *gorm.DB) (authorizationSnapshot, error) {
	out := authorizationSnapshot{State: "AVAILABLE", AsOf: now()}
	var grants []Grant
	if err := db.Where("status = ?", "ACTIVE").Find(&grants).Error; err != nil {
		return out, err
	}
	seen := map[string]bool{}
	for _, grant := range grants {
		if seen[grant.EmployeeID] {
			continue
		}
		var app Application
		if err := db.Where("id = ?", grant.ApplicationID).Find(&app).Error; err != nil {
			return out, err
		}
		if app.ID == "" {
			continue
		}
		for _, action := range app.Actions {
			err := authorizeAccess(db, Principal{Kind: "employee", Subject: grant.EmployeeID, EmployeeID: grant.EmployeeID}, grant.BrandID, app.ModuleID, app.ID, action, false)
			if err == nil {
				seen[grant.EmployeeID] = true
				out.Count++
				break
			}
			if !isAuthorizationDenial(err) {
				return out, err
			}
		}
	}
	return out, nil
}

type unknownOperationSnapshot struct {
	State     string    `json:"state"`
	AsOf      time.Time `json:"as_of"`
	Count     *int64    `json:"count"`
	TimeBasis string    `json:"time_basis"`
}

func (a *App) currentUnknownOperations(db *gorm.DB, filters auditEventFilters) (unknownOperationSnapshot, error) {
	out := unknownOperationSnapshot{State: "NOT_CONNECTED", AsOf: now(), TimeBasis: "CURRENT"}
	if !a.Config.OperationReceipts {
		return out, nil
	}
	// Unknown reservations do not carry a complete target brand/application.
	// Partial result references cannot establish an exact filtered population.
	if filters.brandID != "" || filters.applicationID != "" {
		out.State = "UNATTRIBUTABLE"
		return out, nil
	}
	q := db.Model(&OperationReceipt{}).Where("state = ?", receiptUnknown)
	if filters.actorID != "" {
		q = q.Where("employee_id = ?", filters.actorID)
	}
	var n int64
	if err := q.Count(&n).Error; err != nil {
		return out, err
	}
	out.State, out.Count = "AVAILABLE", &n
	return out, nil
}

// Only Core-generated, committed task operations are counted here. In
// particular, generic BUSINESS actors and identity/management events are not
// silently treated as verified employee activity.
func (a *App) nativeEmployeeActivity(db *gorm.DB, p Principal, q url.Values, brand string) (activityCount, error) {
	selected := url.Values{}
	for k, v := range q {
		selected[k] = append([]string(nil), v...)
	}
	if brand == "" {
		selected.Del("brand_id")
	} else {
		selected.Set("brand_id", brand)
	}
	selected.Del("from") // Submission may precede the actual operation day.
	facts, coverage, err := a.readReviewManagementFacts(db, p, selected, "task_created")
	coverage.DateBasis = "business_activity"
	if coverage.State != "NOT_CONNECTED" {
		coverage.State = "PARTIAL"
		coverage.MissingScope = true
	}
	out := activityCount{BrandID: brand, State: coverage.State, Coverage: &coverage, Source: "CORE_BUSINESS_ACTIVITY"}
	if err != nil || coverage.State == "NOT_CONNECTED" {
		return out, err
	}
	byExecution := map[string]reviewManagementFact{}
	for _, fact := range facts {
		byExecution[mapString(fact.Public, "execution_id")] = fact
	}
	start, until, err := reviewManagementWindow(q)
	if err != nil {
		return out, err
	}
	var events []AuditEvent
	if err := db.Select("id,action,actor_id,brand_id,application_id,details,occurred_at").Where("source = ? AND category = ? AND status = ? AND action IN ? AND occurred_at >= ? AND occurred_at < ? AND received_at <= ?", "ops-core", "MANAGEMENT", "success", []string{"automation.execution.submit", "automation.execution.event"}, start.UTC(), until.UTC(), now()).Find(&events).Error; err != nil {
		return out, err
	}
	// Query Action explicitly, too: a submission is a business operation, never
	// evidence that the submitting employee actually executed the task.
	actors := map[string]bool{}
	for _, event := range events {
		fact, ok := byExecution[mapString(event.Details, "execution_id")]
		if !ok || event.ActorID != mapString(fact.Public, "employee_id") || event.BrandID != fact.Scope.brand || event.OccurredAt.Before(fact.CreatedAt) {
			continue
		}
		if event.ApplicationID != "" && event.ApplicationID != fact.Scope.app {
			continue
		}
		if event.Action == "automation.execution.event" && !contains([]string{"RUNNING", "UPLOAD_PENDING", "VALIDATING", "EXECUTION_COMPLETED"}, mapString(event.Details, "state")) {
			continue
		}
		actors[event.ActorID] = true
	}
	n := int64(len(actors))
	out.Count = &n
	return out, nil
}
