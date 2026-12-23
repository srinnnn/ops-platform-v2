package core

import (
	"encoding/json"
	"errors"
	"slices"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

const anfActivityList = "anf_activity_list"
const anfActivityAgent = "1.1.0"

func anfActivityScope(brand, app string) bool {
	return app == hcoClosureApplication && (brand == anfToolkitBrand || brand == hcoToolkitBrand)
}

func reviewDispatchEnvelope(body map[string]any) bool {
	task := mapString(body, "task_id")
	kind := mapString(body, "task_type")
	browser := kind == browserReviewType && anfActivityScope(mapString(body, "brand_id"), mapString(body, "application_id"))
	return (kind == "review" || kind == anfActivityList || browser) && mapString(body, "execution_target") == "EMPLOYEE_AGENT" &&
		mapString(body, "payload_ref") == task && mapString(body, "idempotency_key") == task
}

func validActivityEnvelope(body map[string]any) bool {
	caps, _ := body["required_runtime_capabilities"].([]any)
	if mapString(body, "task_type") != anfActivityList {
		return !slices.Contains(caps, any(anfActivityList))
	}
	return anfActivityScope(mapString(body, "brand_id"), mapString(body, "application_id")) &&
		mapString(body, "source_application") == "ops-p4-review" &&
		mapString(body, "required_agent_version") == anfActivityAgent &&
		mapString(body, "payload_schema_version") == "1.0.0" && len(caps) == 1 && caps[0] == anfActivityList
}

// Activity collection has its own task type in the business service's
// authenticated workspace. Legacy reviews can predate workspace creation.
func (a *App) checkActivityWorkspace(tx *gorm.DB, binding serviceTaskBinding, ex Execution) error {
	if !anfActivityScope(ex.BrandID, binding.ApplicationID) {
		return nil
	}
	requested := mapString(ex.Envelope, "task_type")
	mismatch := fail("TASK_BINDING_CONFLICT", 409)
	key := taskWorkspaceScopeKey{binding.ModuleID, binding.ApplicationID, binding.BrandID}
	if _, ok := a.taskWorkspaceGrants[key]; !ok {
		if requested == anfActivityList {
			return mismatch
		}
		return nil
	}
	scope := workspaceScope{service: binding.ServiceID, module: key.module, app: key.application, brand: key.brand}
	var row serviceTaskWorkspace
	err := tx.Select("employee_id", "summary").Take(&row, "task_key = ?", scope.key("task", binding.TaskID)).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		if requested == anfActivityList {
			return mismatch
		}
		return nil
	}
	if err != nil {
		return err
	}
	var task struct {
		Type        string `json:"task_type"`
		Shop        string `json:"shop_id"`
		Brand       string `json:"brand_id"`
		Application string `json:"application_id"`
		Task        string `json:"task_id"`
	}
	if json.Unmarshal([]byte(row.Summary), &task) != nil {
		return mismatch
	}
	if task.Type != anfActivityList && requested != anfActivityList {
		return nil
	}
	if task.Type != requested || task.Task != binding.TaskID || row.EmployeeID != ex.EmployeeID ||
		task.Brand != binding.BrandID || task.Application != binding.ApplicationID || !validID(task.Shop) ||
		ex.AccountRef != digest([]string{task.Brand, task.Shop}) {
		return mismatch
	}
	if isHCOClosureScope(ex.BrandID, binding.ApplicationID) && task.Shop != hcoClosureShop {
		return mismatch
	}
	if gate := a.hcoGateFor(ex.BrandID, binding.ApplicationID); gate != nil {
		if err := gate.allow(tx); err != nil {
			return err
		}
	}
	if a.anfOnlyActivity && (ex.BrandID != anfToolkitBrand || !a.portableReviewScope(ex.BrandID, binding.ApplicationID)) {
		return fail("ANF_ACTIVITY_RELEASE_NOT_ACTIVE", 503)
	}
	return a.activityReleaseActive(tx)
}

// A bridging replica also serves the previous release. Admit new activity
// work only under this image's own registered source.
func (a *App) activityReleaseActive(tx *gorm.DB) error {
	if a.Config.HA == nil {
		return nil
	}
	var live HAContract
	if err := tx.Clauses(clause.Locking{Strength: "SHARE"}).Select("source_version").Take(&live, "id = ?", "core").Error; err != nil {
		return err
	}
	if live.SourceVersion != a.Config.HA.SourceVersion {
		return fail("ANF_ACTIVITY_RELEASE_NOT_ACTIVE", 503)
	}
	return nil
}

type reviewSessionRedemption struct {
	Verifier                 string   `json:"code_verifier"`
	ArchiveOnly              bool     `json:"archive_only,omitempty"`
	Version                  string   `json:"runtime_version"`
	Capabilities             []string `json:"capabilities"`
	CollectionSourceProtocol string   `json:"collection_source_protocol"`
}

func (d reviewSessionRedemption) registration(brand, app, taskType string) (string, []string, error) {
	caps := []string{"review", reviewCapability(brand, app), "p4-session"}
	if basePlatformDelivery && anfActivityScope(brand, app) {
		if taskType != "review" {
			return "", nil, fail("PERMISSION_DENIED", 403)
		}
		if d.Version == "" && d.Capabilities == nil {
			return "1.0.0", caps, nil
		}
		if !versionAtLeast(d.Version, "1.0.0") || len(d.Capabilities) != 1 || d.Capabilities[0] != "review" {
			return "", nil, fail("VALIDATION_ERROR", 422)
		}
		return d.Version, caps, nil
	}
	if d.Version == "" && d.Capabilities == nil {
		if taskType == anfActivityList {
			return "", nil, fail("REVIEW_AGENT_CAPABILITY_REQUIRED", 409)
		}
		return "1.0.0", caps, nil
	}
	if !anfActivityScope(brand, app) || !versionAtLeast(d.Version, anfActivityAgent) ||
		len(d.Capabilities) != 2 || !contains(d.Capabilities, "review") || !contains(d.Capabilities, anfActivityList) {
		return "", nil, fail("VALIDATION_ERROR", 422)
	}
	return d.Version, append(caps, anfActivityList), nil
}
