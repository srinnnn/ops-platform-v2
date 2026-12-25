package core

import (
	"encoding/json"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

type couponRecoveryGate struct {
	active     HAContract
	compatible HAContract
	previous   *HAContract
}

// Hold the same registration row as restore until the private file commits.
func (gate *couponRecoveryGate) allow(tx *gorm.DB) error {
	var live HAContract
	if err := tx.Clauses(clause.Locking{Strength: "SHARE"}).Take(&live, "id = ?", "core").Error; err != nil {
		return err
	}
	if live != gate.active && live != gate.compatible && (gate.previous == nil || live != *gate.previous) {
		return fail("REVIEW_COMPATIBLE_IMAGE_REQUIRED", 503)
	}
	return nil
}

type partnerAdmission struct {
	contract  HAContract
	accepting bool
}

// Serialize new approvals with restore. A request can reach an old active pod
// after it has passed the ordinary HTTP readiness check.
func (g partnerAdmission) allow(tx *gorm.DB) error {
	var row HAContract
	if !g.accepting {
		return fail("REVIEW_DRAINING", 503)
	}
	if err := lock(tx).Take(&row, "id = ?", "core").Error; err != nil {
		return err
	}
	if row != g.contract {
		return fail("REVIEW_DRAINING", 503)
	}
	return nil
}

func isPartnerClosureScope(brand, application string) bool {
	if brand == "" || application == "" {
		return false
	}
	return brand == reviewProfiles["partner"].BrandID && application == reviewProfiles["partner"].ApplicationID
}

func (a *App) partnerGateFor(brand, application string) *partnerAdmission {
	if isPartnerClosureScope(brand, application) {
		return a.partnerAdmission
	}
	return nil
}

func (a *App) checkPartnerReviewShop(tx *gorm.DB, ex Execution) error {
	if a.partnerGateFor(ex.BrandID, mapString(ex.Envelope, "application_id")) == nil {
		return nil
	}
	task := mapString(ex.Envelope, "task_id")
	scope := workspaceScope{service: a.Config.SharedWorkload.ServiceID, module: "P4", app: reviewProfiles["partner"].ApplicationID, brand: reviewProfiles["partner"].BrandID}
	row, err := findWorkspace(lock(tx).Select("task_id", "employee_id", "summary"), scope, task)
	if err != nil {
		return err
	}
	var p struct {
		Brand       string `json:"brand_id"`
		Application string `json:"application_id"`
		Shop        string `json:"shop_id"`
		Employee    string `json:"employee_id"`
		Task        string `json:"task_id"`
		Execution   string `json:"execution_id"`
	}
	if json.Unmarshal([]byte(row.Summary), &p) != nil || row.EmployeeID != ex.EmployeeID || row.TaskID != task ||
		p.Brand != ex.BrandID || p.Application != scope.app || p.Shop != reviewProfiles["partner"].ShopID || p.Employee != ex.EmployeeID || p.Task != task || p.Execution != ex.ID {
		return fail("PERMISSION_DENIED", 403)
	}
	return nil
}
