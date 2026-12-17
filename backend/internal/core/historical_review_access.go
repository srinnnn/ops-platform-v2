package core

import (
	"errors"
	"net/http"
	"slices"

	"gorm.io/gorm"
)

// HistoricalReviewAccessConfig carries only the identities needed to read
// existing review bindings in the base image. It cannot enroll a workload.
type HistoricalReviewAccessConfig struct {
	ServiceID string             `json:"service_id"`
	Scopes    []ReviewPilotScope `json:"scopes"`
}

func (c Config) validateHistoricalReviewAccess() error {
	history := c.HistoricalReviewAccess
	if history == nil {
		return nil
	}
	invalid := errors.New("INVALID_HISTORICAL_REVIEW_ACCESS")
	if !basePlatformDelivery || c.SharedWorkload != nil || !validID(history.ServiceID) || len(history.Scopes) == 0 {
		return invalid
	}
	seen := make(map[ReviewPilotScope]bool, len(history.Scopes))
	for _, scope := range history.Scopes {
		if !validID(scope.BrandID) || scope.ApplicationID == ritualsPriceAuditApp || scope.ApplicationID == nespressoReviewApp || scope.ApplicationID == aapeReviewApp || !platformReviewScope("P4", scope.ApplicationID) || seen[scope] {
			return invalid
		}
		seen[scope] = true
	}
	return nil
}

func (h HistoricalReviewAccessConfig) includesScope(brand, application string) bool {
	return slices.Contains(h.Scopes, ReviewPilotScope{BrandID: brand, ApplicationID: application})
}

func (h HistoricalReviewAccessConfig) authorizeExecution(db *gorm.DB, ex Execution, task platformTask) error {
	scope := SharedTaskScope{ModuleID: "P4", BrandID: task.Brand, ApplicationID: task.App, TaskID: task.Task}
	if !scope.valid() {
		return fail("PERMISSION_DENIED", http.StatusForbidden)
	}
	binding, err := readActiveReviewBinding(db, h.ServiceID, scope)
	if err != nil {
		return err
	}
	if binding.ServiceID != h.ServiceID || binding.ExecutionID != ex.ID || !binding.matchesExecution(ex) {
		return fail("PERMISSION_DENIED", http.StatusForbidden)
	}
	return nil
}
