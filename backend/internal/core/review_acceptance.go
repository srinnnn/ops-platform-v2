package core

import (
	"encoding/json"
	"errors"
	"slices"
	"time"

	"gorm.io/gorm"
)

// Acceptance never grants authority. Ordinary login, task ownership, released
// scope and device/lease checks still run. Only exact SIT tasks can select the
// fixed synthetic source instead of opening a real merchant browser.
type ReviewAcceptanceTask struct {
	TaskID         string    `json:"task_id"`
	ExecutionID    string    `json:"execution_id"`
	EmployeeID     string    `json:"employee_id"`
	BrandID        string    `json:"brand_id"`
	StandardSHA256 string    `json:"standard_sha256"`
	ExpiresAt      time.Time `json:"expires_at"`
}

const reviewAcceptanceMode = "SIT_SYNTHETIC_ACCEPTANCE"
const reviewAcceptanceDataset = "paired-device-link-v1"
const reviewAcceptanceOrigin = "https://rscsiyu-sit.baozun.com"

func (c Config) validateReviewAcceptance() error {
	if len(c.ReviewAcceptanceTasks) == 0 {
		return nil
	}
	invalid := errors.New("INVALID_REVIEW_ACCEPTANCE_CONFIGURATION")
	if len(c.ReviewAcceptanceTasks) > 16 || c.PublicOrigin != reviewAcceptanceOrigin ||
		c.HA == nil || c.HA.DeploymentEnvironment != "sit" || !c.PortableReviewSessions {
		return invalid
	}
	seen := map[string]bool{}
	for _, item := range c.ReviewAcceptanceTasks {
		if !validID(item.TaskID) || !validID(item.ExecutionID) || !validID(item.EmployeeID) ||
			!validSHA256(item.StandardSHA256) || item.ExpiresAt.IsZero() || seen[item.TaskID] ||
			(item.BrandID != reviewProfiles["primary"].BrandID && item.BrandID != reviewProfiles["partner"].BrandID) ||
			!slices.Contains(c.ReleasedReviewScopes, ReviewPilotScope{BrandID: item.BrandID, ApplicationID: reviewProfiles["primary"].ApplicationID}) {
			return invalid
		}
		seen[item.TaskID] = true
	}
	return nil
}

func (a *App) reviewAcceptanceSource(tx *gorm.DB, g reviewSessionGrant) (map[string]any, error) {
	for _, item := range a.Config.ReviewAcceptanceTasks {
		if item.TaskID != g.TaskID {
			continue
		}
		if a.Config.validateReviewAcceptance() != nil || g.ApplicationID != reviewProfiles["primary"].ApplicationID ||
			item.EmployeeID != g.EmployeeID || item.BrandID != g.BrandID ||
			item.ExecutionID != g.ExecutionID || !item.ExpiresAt.After(now()) {
			return nil, fail("REVIEW_ACCEPTANCE_SCOPE_MISMATCH", 409)
		}
		row, ok := a.releasedReviewWorkspace(tx, g.BrandID, g.ApplicationID, g.TaskID, g.EmployeeID)
		var summary map[string]any
		var payload struct {
			Task map[string]any `json:"task"`
		}
		if !ok || json.Unmarshal([]byte(row.Summary), &summary) != nil ||
			json.Unmarshal([]byte(row.Payload), &payload) != nil ||
			mapString(summary, "standard_sha256") != item.StandardSHA256 ||
			mapString(payload.Task, "standard_sha256") != item.StandardSHA256 {
			return nil, fail("REVIEW_ACCEPTANCE_INPUT_MISMATCH", 409)
		}
		return map[string]any{"mode": reviewAcceptanceMode, "dataset_id": reviewAcceptanceDataset,
			"task_id": g.TaskID, "execution_id": g.ExecutionID, "brand_id": g.BrandID,
			"application_id": g.ApplicationID, "standard_sha256": item.StandardSHA256}, nil
	}
	return nil, nil
}
