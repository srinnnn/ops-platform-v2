package core

import (
	"errors"

	"gorm.io/gorm"
)

const reviewFreezeWriteScope = "core.review-freeze.v1"

func afReviewWriteScope(scope SharedTaskScope) bool {
	return scope.ModuleID == "P4" && scope.BrandID == anfToolkitBrand &&
		scope.ApplicationID == anfHcoToolkitApp && scope.Report == "" && scope.TaskID != ""
}

func freezableReview(scope SharedTaskScope) bool {
	return afReviewWriteScope(scope) || scope.ModuleID == "P4" && scope.Report == "" && scope.TaskID != "" && bapeScope(scope.BrandID, scope.ApplicationID)
}

// Writers hold the binding lock until commit. Recovery takes the same lock
// before inserting the marker, so even a request started earlier must recheck.
func reviewWriteFrozen(tx *gorm.DB, binding serviceTaskBinding) (bool, error) {
	if !freezableReview(binding.SharedTaskScope) || binding.ExecutionID == "" {
		return false, nil
	}
	var marker IdempotencyRecord
	err := lock(tx).Select("owner").Where("key_hash = ?", reviewSourceKeyFor(reviewFreezeWriteScope, binding.ExecutionID)).Find(&marker).Error
	return marker.Owner == binding.ExecutionID, err
}

func checkReviewWrite(tx *gorm.DB, binding serviceTaskBinding) error {
	frozen, err := reviewWriteFrozen(tx, binding)
	if err != nil {
		return err
	}
	if frozen {
		return fail("TASK_BINDING_CONFLICT", 409)
	}
	return nil
}

// Employee uploads carry a task ID but do not use the service credential.
func (a *App) checkReviewUpload(tx *gorm.DB, fields map[string]string) error {
	scope := SharedTaskScope{ModuleID: fields["module_id"], BrandID: fields["brand_id"], ApplicationID: fields["application_id"], TaskID: fields["task_id"]}
	if !freezableReview(scope) {
		return nil
	}
	var service string
	if c := a.Config.SharedWorkload; c != nil {
		service = c.ServiceID
	} else if h := a.Config.HistoricalReviewAccess; h != nil {
		service = h.ServiceID
	} else {
		return nil
	}
	var binding serviceTaskBinding
	err := lock(tx).Take(&binding, "id = ?", bindingID(service, scope.TaskID)).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil
	}
	if err != nil {
		return err
	}
	if binding.SharedTaskScope != scope {
		return nil
	}
	if bapeScope(binding.BrandID, binding.ApplicationID) && binding.ExecutionID != "" {
		if grant, err := readBapeArchive(tx, binding.ExecutionID); err != nil || grant != nil {
			return fail("TASK_BINDING_CONFLICT", 409)
		}
	}
	return checkReviewWrite(tx, binding)
}
