package core

import (
	"net/http"
	"net/url"

	"gorm.io/gorm"
)

type workbenchTaskEntry struct {
	BrandID       string `json:"brand_id"`
	ApplicationID string `json:"application_id"`
	ModuleID      string `json:"module_id"`
	Entry         string `json:"entry"`
	Reason        string `json:"reason"`
}

// After checking the employee's view permission, both the task entry and
// workspace require the same verified brand and explicit operation grants.
func promotionReadiness(tx *gorm.DB, p Principal, brand, application string) (string, error) {
	var record Brand
	if err := authorizationLookup(tx.First(&record, "id = ?", brand).Error, "RESOURCE_NOT_FOUND", 404); err != nil {
		return "", err
	}
	var expected string
	switch application {
	case bapePromotionApp:
		expected = "BAPE"
	case "p3-aape-promotion-config":
		expected = "AAPE"
	default:
		return "NOT_RELEASED", nil
	}
	if record.ID != brand || brand != plannedBrandID(expected) || record.Name != expected || record.VerificationStatus != "VERIFIED" {
		return "NOT_RELEASED", nil
	}
	for _, action := range []string{"execute", "file.upload", "file.download"} {
		if err := authorizeAccess(tx, p, brand, "P3", application, action, false); err != nil {
			if !isAuthorizationDenial(err) {
				return "", err
			}
			return "NO_EXECUTE_PERMISSION", nil
		}
	}
	return "AVAILABLE", nil
}

func (a *App) readWorkbenchTaskEntry(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	if p.Kind != "employee" {
		return nil, fail("PERMISSION_DENIED", http.StatusForbidden)
	}
	query, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil || len(query) != 2 || len(query["brand_id"]) != 1 || len(query["application_id"]) != 1 {
		return nil, fail("VALIDATION_ERROR", http.StatusUnprocessableEntity)
	}
	brand, application := query.Get("brand_id"), query.Get("application_id")
	if !validID(brand) || !validID(application) {
		return nil, fail("VALIDATION_ERROR", http.StatusUnprocessableEntity)
	}
	var app Application
	if err := authorizationLookup(tx.Select("module_id").Take(&app, "id = ?", application).Error, "RESOURCE_NOT_FOUND", http.StatusNotFound); err != nil {
		return nil, err
	}
	if err := authorizeAccess(tx, p, brand, app.ModuleID, application, "view", false); err != nil {
		if isAuthorizationDenial(err) {
			return nil, fail("RESOURCE_NOT_FOUND", http.StatusNotFound)
		}
		return nil, err
	}
	result := workbenchTaskEntry{BrandID: brand, ApplicationID: application, ModuleID: app.ModuleID, Reason: "NOT_RELEASED"}
	if app.ModuleID == "P3" && (application == bapePromotionApp || application == "p3-aape-promotion-config") {
		result.Reason, err = promotionReadiness(tx, p, brand, application)
		if result.Reason == "AVAILABLE" {
			result.Entry = "P3_PROMOTION_PREVIEW"
		}
		return result, err
	}
	if app.ModuleID == "P4" && a.registeredPilotScope(brand, application) {
		for _, action := range []string{"execute", "file.upload"} {
			if err := authorizeAccess(tx, p, brand, app.ModuleID, application, action, false); err != nil {
				if !isAuthorizationDenial(err) {
					return nil, err
				}
				result.Reason = "NO_EXECUTE_PERMISSION"
				return result, nil
			}
		}
		result.Entry, result.Reason = "P4_COLLECTOR_REVIEW", "AVAILABLE"
		if application == ritualsPriceAuditApp {
			result.Entry = "RITUALS_REVIEW"
		}
		return result, nil
	}
	if scope := a.platformValidationScope(); scope != nil && brand == scope.BrandID && application == scope.ApplicationID {
		if _, err := a.platformValidationOwner(tx, p); err != nil {
			if isAuthorizationDenial(err) {
				return nil, fail("RESOURCE_NOT_FOUND", 404)
			}
			return nil, err
		}
		result.Entry = "PLATFORM_VALIDATION"
		result.Reason = "AVAILABLE"
		return result, nil
	}
	if a.releasedReviewScope(brand, application) && app.ModuleID == "P4" {
		if err := authorizeWorkbenchUse(tx, p, brand, app.ModuleID, application); err != nil {
			if !isAuthorizationDenial(err) {
				return nil, err
			}
			result.Reason = "NO_EXECUTE_PERMISSION"
			return result, nil
		}
		result.Entry, result.Reason = "ANF_HCO_REVIEW", "AVAILABLE"
		return result, nil
	}
	if brand != bioreToolkitBrand || application != bioreToolkitApp || app.ModuleID != "P4" {
		return result, nil
	}
	if err := authorizeWorkbenchUse(tx, p, brand, app.ModuleID, application); err != nil {
		if !isAuthorizationDenial(err) {
			return nil, err
		}
		result.Reason = "NO_EXECUTE_PERMISSION"
		return result, nil
	}
	// A legacy Bioré workspace verifier proves enrollment, not approval to reopen
	// the business module. Keep the entry closed even when that verifier exists.
	return result, nil
}

// Called after the current employee's view scope has been verified.
func authorizeWorkbenchUse(tx *gorm.DB, p Principal, brand, module, application string) error {
	if err := authorizeAccess(tx, p, brand, module, application, "execute", false); err != nil {
		return err
	}
	if brand == bioreToolkitBrand && module == "P4" && application == bioreToolkitApp {
		return authorizeAccess(tx, p, brand, module, application, "file.upload", false)
	}
	return nil
}
