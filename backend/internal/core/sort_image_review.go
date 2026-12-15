package core

import (
	"encoding/json"
	"net/http"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

// Model billing and result receipts require both the real workload and the employee
// who owns the immutable collection request. Neither identity may substitute for the other.
func (a *App) sortImageReview(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	brand, ticket := r.PathValue("brand"), r.PathValue("ticket")
	if (brand != anfToolkitBrand && brand != hcoToolkitBrand) || !validSHA256(ticket) {
		return nil, fail("RESOURCE_NOT_FOUND", 404)
	}
	if p.Kind != "employee" || p.EmployeeID == "" || r.URL.RawQuery != "" {
		return nil, fail("PERMISSION_DENIED", 403)
	}
	bearer, err := sharedBearer(r, 8192)
	if err != nil {
		return nil, err
	}
	cfg, trust, err := a.sharedTrust()
	if err != nil {
		return nil, err
	}
	if err = trust.AuthenticateWorkload(r.Context(), cfg.ServiceID, bearer); err != nil {
		return nil, sharedTrustError(err)
	}
	action := "view"
	if r.Method != http.MethodGet {
		action = "execute"
	}
	if err = authorize(tx, p, brand, "P3", sortCollectApp, action); err != nil {
		return nil, err
	}
	scope := workspaceScope{service: "employee-sort-collections", module: "P3", app: sortCollectApp, brand: brand}
	var anchor serviceTaskWorkspace
	if err = authorizationLookup(tx.Select("task_key").Take(&anchor, "task_key = ? AND employee_id = ?", scope.key("request", p.EmployeeID, ticket), p.EmployeeID).Error, "RESOURCE_NOT_FOUND", 404); err != nil {
		return nil, err
	}
	record := r.PathValue("record")
	var in createWorkspaceRequest
	if r.Method == http.MethodPost {
		if err = decode(r, &in); err != nil {
			return nil, err
		}
		record = in.TaskID
		if in.EmployeeID != p.EmployeeID || in.IdempotencyKey != record || in.RequestSHA256 != record {
			return nil, fail("SORT_IMAGE_SCOPE", 422)
		}
	}
	if !validSHA256(record) {
		return nil, fail("RESOURCE_NOT_FOUND", 404)
	}
	key := scope.key("image-review", p.EmployeeID, record)
	var createdNonce string
	if r.Method == http.MethodPost {
		if err = validateSortImageRecord(in.Payload, in.Summary, brand, ticket, record); err != nil {
			return nil, err
		}
		row := serviceTaskWorkspace{TaskKey: key, OwnerKey: key, EmployeeScope: scope.key("image-review-employee", p.EmployeeID), CreationNonce: newID(), TaskID: record, EmployeeID: p.EmployeeID, IdempotencyKey: record, RequestSHA256: record, Revision: 1, Payload: workspaceJSON(in.Payload), Summary: workspaceJSON(in.Summary)}
		if err = tx.Clauses(clause.OnConflict{DoNothing: true}).Create(&row).Error; err != nil {
			return nil, err
		}
		createdNonce = row.CreationNonce
	}
	var stored serviceTaskWorkspace
	if err = authorizationLookup(tx.Take(&stored, "task_key = ? AND employee_id = ?", key, p.EmployeeID).Error, "TASK_WORKSPACE_NOT_FOUND", 404); err != nil {
		return nil, err
	}
	if err = validateSortImageRecord(json.RawMessage(stored.Payload), json.RawMessage(stored.Summary), brand, ticket, record); err != nil {
		return nil, err
	}
	if r.Method == http.MethodPut {
		var change replaceWorkspaceRequest
		if err = decode(r, &change); err != nil {
			return nil, err
		}
		if change.ExpectedRevision < 1 {
			return nil, fail("VALIDATION_ERROR", 422)
		}
		if err = validateSortImageRecord(change.Payload, change.Summary, brand, ticket, record); err != nil {
			return nil, err
		}
		var kind struct{ Kind string }
		if json.Unmarshal([]byte(stored.Summary), &kind) != nil || (kind.Kind != "batch" && kind.Kind != "image") || string(change.Summary) != string(stored.Summary) {
			return nil, fail("SORT_IMAGE_IMMUTABLE", 409)
		}
		res := tx.Model(&serviceTaskWorkspace{}).Where("task_key = ? AND revision = ?", key, change.ExpectedRevision).
			Updates(map[string]any{"revision": gorm.Expr("revision + 1"), "payload": string(change.Payload), "summary": string(change.Summary)})
		if res.Error != nil {
			return nil, res.Error
		}
		if res.RowsAffected != 1 {
			return nil, fail("TASK_WORKSPACE_REVISION_CONFLICT", 409)
		}
		stored.Revision, stored.Payload, stored.Summary = change.ExpectedRevision+1, workspaceJSON(change.Payload), workspaceJSON(change.Summary)
	}
	// A batch is one employee operation. Image receipts and source chunks are not batches.
	if record == ticket && (r.Method == http.MethodPut || createdNonce != "" && createdNonce == stored.CreationNonce) {
		event := "p3.sort.review.create"
		if r.Method == http.MethodPut {
			event = "p3.sort.review.update"
		}
		if err := audit(tx, p, event, brand, sortCollectApp, "success", map[string]any{"task_id": ticket, "revision": stored.Revision}); err != nil {
			return nil, err
		}
	}
	return stored.envelope(true), nil
}

func validateSortImageRecord(payload, summary json.RawMessage, brand, ticket, record string) error {
	if err := validateWorkspaceJSON(payload, summary); err != nil {
		return err
	}
	var body struct {
		Kind   string
		Brand  string `json:"brand_id"`
		Ticket string `json:"ticket"`
	}
	var head struct{ Kind string }
	if json.Unmarshal(payload, &body) != nil || json.Unmarshal(summary, &head) != nil || body.Brand != brand || body.Kind != head.Kind ||
		(body.Kind != "batch" && body.Kind != "image" && body.Kind != "source" && body.Kind != "source-chunk") ||
		((body.Kind == "source" || body.Kind == "source-chunk") && body.Ticket != ticket) || (body.Kind == "batch") != (ticket == record) {
		return fail("SORT_IMAGE_SCOPE", 422)
	}
	return nil
}
