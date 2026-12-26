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
	if err := authorizationLookup(tx.Select("module_id", "actions").Take(&app, "id = ?", application).Error, "RESOURCE_NOT_FOUND", http.StatusNotFound); err != nil {
		return nil, err
	}
	if err := authorizeAccess(tx, p, brand, app.ModuleID, application, "view", false); err != nil {
		if isAuthorizationDenial(err) {
			return nil, fail("RESOURCE_NOT_FOUND", http.StatusNotFound)
		}
		return nil, err
	}
	result := workbenchTaskEntry{BrandID: brand, ApplicationID: application, ModuleID: app.ModuleID, Reason: "NOT_RELEASED"}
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
		if application == reviewProfiles["document"].ApplicationID {
			result.Entry = "DOCUMENT_REVIEW"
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
		result.Entry, result.Reason = "PAIRED_REVIEW", "AVAILABLE"
		return result, nil
	}
	if a.genericWorkspaceScope(app.ModuleID, brand, application) {
		actions := []string{"execute"}
		if contains(app.Actions, "file.upload") {
			actions = append(actions, "file.upload")
		}
		for _, action := range actions {
			if err := authorizeAccess(tx, p, brand, app.ModuleID, application, action, false); err != nil {
				if !isAuthorizationDenial(err) {
					return nil, err
				}
				result.Reason = "NO_EXECUTE_PERMISSION"
				return result, nil
			}
		}
		switch app.ModuleID {
		case "P1":
			result.Entry = "P1_REPORT_WORKSPACE"
		case "P3":
			result.Entry = "P3_CONFIG_WORKSPACE"
		case "P4":
			result.Entry = "P4_COLLECTOR_REVIEW"
		default:
			return result, nil
		}
		result.Reason = "AVAILABLE"
		return result, nil
	}
	if brand != reviewProfiles["legacy"].BrandID || application != reviewProfiles["legacy"].ApplicationID || app.ModuleID != "P4" {
		return result, nil
	}
	if err := authorizeWorkbenchUse(tx, p, brand, app.ModuleID, application); err != nil {
		if !isAuthorizationDenial(err) {
			return nil, err
		}
		result.Reason = "NO_EXECUTE_PERMISSION"
		return result, nil
	}
	// A legacy dedicated workspace verifier proves enrollment, not approval to reopen
	// the business module. Keep the entry closed even when that verifier exists.
	return result, nil
}

// Called after the current employee's view scope has been verified.
func authorizeWorkbenchUse(tx *gorm.DB, p Principal, brand, module, application string) error {
	if err := authorizeAccess(tx, p, brand, module, application, "execute", false); err != nil {
		return err
	}
	if brand == reviewProfiles["legacy"].BrandID && module == "P4" && application == reviewProfiles["legacy"].ApplicationID {
		return authorizeAccess(tx, p, brand, module, application, "file.upload", false)
	}
	return nil
}
