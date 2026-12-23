package core

import (
	"bytes"
	"encoding/json"
	"net/http"
	"time"

	"gorm.io/gorm"
)

const clearanceSourceDevicePattern = "POST /api/core/v1/automation/resources/{resource_id}/clearance-source-collection"

type clearanceSourceCollection struct {
	CollectionID string          `json:"collection_id"`
	EmployeeID   string          `json:"employee_id"`
	BrandID      string          `json:"brand_id"`
	ShopID       string          `json:"shop_id"`
	ResourceID   string          `json:"resource_id"`
	Generation   int64           `json:"resource_generation"`
	Gender       string          `json:"gender"`
	CategoryDate string          `json:"category_date"`
	ExpiresAt    time.Time       `json:"expires_at"`
	State        string          `json:"state"`
	Snapshot     json.RawMessage `json:"snapshot,omitempty"`
}

func clearanceSourceKey(brand, id string) string {
	return digest([]string{"p3-clearance-source", brand, id})
}

func (a *App) clearanceSourceAuthorization(tx *gorm.DB, employee, brand, resource string, generation int64) error {
	if !a.clearanceSessionEnabled() || !validID(employee) || !validID(resource) || generation < 1 || generation > 9007199254740991 ||
		(brand != anfToolkitBrand && brand != hcoToolkitBrand) {
		return fail("PERMISSION_DENIED", 403)
	}
	grant, ok := a.taskWorkspaceGrants[taskWorkspaceScopeKey{"P3", clearanceWorkspaceApplication, brand}]
	if !ok || grant.verifier == "" || grant.report != "" {
		return fail("PERMISSION_DENIED", 403)
	}
	if err := authorize(tx, Principal{Kind: "employee", EmployeeID: employee}, brand, "P3", clearanceWorkspaceApplication, "view"); err != nil {
		return err
	}
	var device employeeDeviceBinding
	if err := authorizationLookup(tx.Take(&device, "resource_id = ? AND employee_id = ? AND generation = ?", resource, employee, generation).Error, "PERMISSION_DENIED", 403); err != nil {
		return err
	}
	_, err := a.activeReviewDevice(tx, device, false)
	return err
}

func (a *App) createClearanceSourceCollection(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	if p.Kind != "employee" || r.URL.RawQuery != "" {
		return nil, fail("PERMISSION_DENIED", 403)
	}
	var input struct {
		BrandID      string `json:"brand_id"`
		ShopID       string `json:"shop_id"`
		ResourceID   string `json:"resource_id"`
		Generation   int64  `json:"resource_generation"`
		Gender       string `json:"gender"`
		CategoryDate string `json:"category_date"`
	}
	r.Body = http.MaxBytesReader(nil, r.Body, 4096)
	if err := decode(r, &input); err != nil {
		return nil, err
	}
	day, err := time.Parse("2006-01-02", input.CategoryDate)
	if err != nil || day.Format("2006-01-02") != input.CategoryDate ||
		!contains([]string{"男", "女"}, input.Gender) ||
		(input.BrandID == anfToolkitBrand && input.ShopID != "ANF0S01") ||
		(input.BrandID == hcoToolkitBrand && input.ShopID != "HCO0S01") {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	if err := a.clearanceSourceAuthorization(tx, p.EmployeeID, input.BrandID, input.ResourceID, input.Generation); err != nil {
		return nil, err
	}
	value := clearanceSourceCollection{CollectionID: newID(), EmployeeID: p.EmployeeID, BrandID: input.BrandID,
		ShopID: input.ShopID, ResourceID: input.ResourceID, Generation: input.Generation, Gender: input.Gender,
		CategoryDate: input.CategoryDate, ExpiresAt: now().Add(30 * time.Minute).UTC(), State: "READY"}
	raw := mustJSON(value)
	key := clearanceSourceKey(value.BrandID, value.CollectionID)
	row := serviceTaskWorkspace{TaskKey: key, OwnerKey: key, EmployeeScope: digest([]string{"p3-clearance-source", p.EmployeeID, value.BrandID}),
		CreationNonce: newID(), TaskID: value.CollectionID, EmployeeID: p.EmployeeID, IdempotencyKey: value.CollectionID,
		RequestSHA256: textHash(string(raw)), Revision: 1, Payload: workspaceJSON(raw), Summary: workspaceJSON("{}")}
	if err := tx.Create(&row).Error; err != nil {
		return nil, err
	}
	if err := audit(tx, p, "p3.clearance-source.create", value.BrandID, value.CollectionID, "success", map[string]any{"resource_id": value.ResourceID}); err != nil {
		return nil, err
	}
	return value, nil
}

func clearanceSourceRead(tx *gorm.DB, brand, id, employee string, write bool) (serviceTaskWorkspace, clearanceSourceCollection, error) {
	var row serviceTaskWorkspace
	var value clearanceSourceCollection
	if !validID(id) || (brand != anfToolkitBrand && brand != hcoToolkitBrand) {
		return row, value, fail("RESOURCE_NOT_FOUND", 404)
	}
	if write {
		tx = lock(tx)
	}
	if err := authorizationLookup(tx.Take(&row, "task_key = ? AND employee_id = ?", clearanceSourceKey(brand, id), employee).Error, "RESOURCE_NOT_FOUND", 404); err != nil {
		return row, value, err
	}
	if textHash(string(row.Payload)) != row.RequestSHA256 || json.Unmarshal([]byte(row.Payload), &value) != nil ||
		value.CollectionID != id || value.EmployeeID != employee || value.BrandID != brand {
		return row, value, fail("CLEARANCE_SOURCE_INVALID", 503)
	}
	return row, value, nil
}

func (a *App) readClearanceSourceCollection(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	brand := r.URL.Query().Get("brand_id")
	if p.Kind != "employee" || len(r.URL.Query()) != 1 || len(r.URL.Query()["brand_id"]) != 1 || !a.clearanceSessionEnabled() {
		return nil, fail("RESOURCE_NOT_FOUND", 404)
	}
	if err := authorize(tx, p, brand, "P3", clearanceWorkspaceApplication, "view"); err != nil {
		return nil, err
	}
	_, value, err := clearanceSourceRead(tx, brand, r.PathValue("collection_id"), p.EmployeeID, false)
	if err != nil {
		return nil, err
	}
	return value, nil
}

func (a *App) useClearanceSourceCollection(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	if p.Kind != "resource" || !p.Scopes["device.heartbeat"] || r.URL.RawQuery != "" {
		return nil, fail("RESOURCE_NOT_FOUND", 404)
	}
	var input struct {
		BrandID      string          `json:"brand_id"`
		CollectionID string          `json:"collection_id"`
		Action       string          `json:"action"`
		Snapshot     json.RawMessage `json:"snapshot"`
	}
	r.Body = http.MaxBytesReader(nil, r.Body, 2<<20)
	if err := decode(r, &input); err != nil {
		return nil, err
	}
	if !contains([]string{"claim", "check", "complete"}, input.Action) || (input.Action != "complete" && len(input.Snapshot) != 0) {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	row, value, err := clearanceSourceRead(tx, input.BrandID, input.CollectionID, p.EmployeeID, true)
	if err != nil {
		return nil, err
	}
	if value.ResourceID != p.ResourceID || value.Generation != p.ResourceGeneration || !value.ExpiresAt.After(now()) {
		return nil, fail("PERMISSION_DENIED", 403)
	}
	if err := a.clearanceSourceAuthorization(tx, p.EmployeeID, value.BrandID, p.ResourceID, p.ResourceGeneration); err != nil {
		return nil, err
	}
	if input.Action == "check" {
		if value.State != "RUNNING" {
			return nil, fail("CLEARANCE_SOURCE_NOT_RUNNING", 409)
		}
		return value, nil
	}
	if input.Action == "claim" {
		if value.State != "READY" && value.State != "RUNNING" {
			return nil, fail("CLEARANCE_SOURCE_NOT_RUNNING", 409)
		}
		if value.State == "RUNNING" {
			return value, nil
		}
		value.State = "RUNNING"
	} else {
		var normalized bytes.Buffer
		if err := json.Compact(&normalized, input.Snapshot); err != nil {
			return nil, fail("CLEARANCE_SOURCE_INVALID", 422)
		}
		input.Snapshot = normalized.Bytes()
		var snapshot struct {
			BrandID    string            `json:"brand_id"`
			ObservedAt string            `json:"observed_at"`
			Categories []json.RawMessage `json:"categories"`
		}
		if json.Unmarshal(input.Snapshot, &snapshot) != nil || snapshot.BrandID != value.BrandID || len(snapshot.Categories) > 300 || snapshot.Categories == nil {
			return nil, fail("CLEARANCE_SOURCE_INVALID", 422)
		}
		observed, err := time.Parse(time.RFC3339Nano, snapshot.ObservedAt)
		if err != nil || observed.After(now().Add(time.Minute)) || observed.Before(value.ExpiresAt.Add(-30*time.Minute)) {
			return nil, fail("CLEARANCE_SOURCE_INVALID", 422)
		}
		if value.State == "COMPLETED" {
			if textHash(string(value.Snapshot)) != textHash(string(input.Snapshot)) {
				return nil, fail("CLEARANCE_SOURCE_CONFLICT", 409)
			}
			return value, nil
		}
		if value.State != "RUNNING" {
			return nil, fail("CLEARANCE_SOURCE_NOT_RUNNING", 409)
		}
		value.State, value.Snapshot = "COMPLETED", input.Snapshot
	}
	raw := mustJSON(value)
	result := tx.Model(&serviceTaskWorkspace{}).Where("task_key = ? AND revision = ?", row.TaskKey, row.Revision).
		Updates(map[string]any{"payload": string(raw), "request_sha256": textHash(string(raw)), "revision": row.Revision + 1})
	if result.Error != nil {
		return nil, result.Error
	}
	if result.RowsAffected != 1 {
		return nil, fail("REVISION_CONFLICT", 409)
	}
	return value, audit(tx, p, "p3.clearance-source."+input.Action, value.BrandID, value.CollectionID, "success", nil)
}
