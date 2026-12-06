package core

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"slices"
	"strconv"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

const sortCollectApp = "p3-anf-hco-new-product-sort"
const sortCaptureLimit = 2 << 20

// The two immutable records never appear in generic files or service workspace listings.
func (a *App) registerSortCollections() {
	a.Auth("PUT "+sortExecutionPath, a.sortExecution)
	a.Auth("GET "+sortExecutionPath, a.sortExecution)
	a.Auth("POST "+sortExecutionPath+"/claim", a.sortExecution)
	a.Auth("POST "+sortExecutionPath+"/check", a.sortExecution)
	a.Auth("PUT "+sortExecutionPath+"/result", a.sortExecution)
	const path = "/api/core/v1/p3-sort-collections/{brand}/{ticket}"
	a.Auth("GET "+path, a.sortCollection)
	a.Auth("GET "+path+"/collection-request", a.sortCollection)
	a.Auth("GET /api/core/v1/p3-sort-collections/{brand}", a.sortCollection)
	a.Auth("PUT "+path+"/request", a.sortCollection)
	a.Auth("PUT "+path+"/capture", a.sortCollection)
	a.Auth("POST "+path+"/image-reviews", a.sortImageReview)
	a.Auth("GET "+path+"/image-reviews/{record}", a.sortImageReview)
	a.Auth("PUT "+path+"/image-reviews/{record}", a.sortImageReview)
}

func readSortObject(r *http.Request) (map[string]json.RawMessage, error) {
	data, err := io.ReadAll(io.LimitReader(r.Body, sortCaptureLimit+1))
	if err != nil {
		return nil, err
	}
	if len(data) > sortCaptureLimit {
		return nil, fail("BODY_TOO_LARGE", 413)
	}
	var obj map[string]json.RawMessage
	if json.Unmarshal(data, &obj) != nil || obj == nil {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	return obj, nil
}

func sortString(raw json.RawMessage) string {
	var s string
	_ = json.Unmarshal(raw, &s)
	return s
}

func sortHasFields(obj map[string]json.RawMessage, keys ...string) bool {
	if len(obj) != len(keys) {
		return false
	}
	for _, k := range keys {
		if len(obj[k]) == 0 || bytes.Equal(obj[k], []byte("null")) {
			return false
		}
	}
	return true
}

type sortRuleQuery struct {
	Category string `json:"category"`
	Code     string `json:"code"`
}
type sortReadPlan struct {
	Rules    []sortRuleQuery `json:"rule_queries"`
	Products [][]string      `json:"product_queries"`
}

func validSortPlan(obj map[string]json.RawMessage) bool {
	var plan sortReadPlan
	if json.Unmarshal(obj["rule_queries"], &plan.Rules) != nil || json.Unmarshal(obj["product_queries"], &plan.Products) != nil ||
		len(plan.Rules) == 0 || len(plan.Rules) > 5 || len(plan.Products) == 0 || len(plan.Products) > 255 {
		return false
	}
	if _, err := time.Parse(time.DateOnly, sortString(obj["listing_date"])); err != nil {
		return false
	}
	seen := map[string]bool{}
	for _, q := range plan.Rules {
		if q.Category == "" || q.Code == "" || seen[q.Category] {
			return false
		}
		seen[q.Category] = true
	}
	for _, chunk := range plan.Products {
		if len(chunk) == 0 || len(chunk) > 20 {
			return false
		}
		for _, code := range chunk {
			if code == "" {
				return false
			}
		}
	}
	return true
}

func matchesSortPlan(raw workspaceJSON, obj map[string]json.RawMessage) bool {
	var plan sortReadPlan
	var rules []struct {
		Category string
		Response struct{ Success bool }
	}
	var products []struct {
		Codes    []string `json:"requested_codes"`
		Response struct{ Success bool }
	}
	if _, err := time.Parse(time.RFC3339Nano, sortString(obj["observed_at"])); err != nil {
		return false
	}
	if json.Unmarshal([]byte(raw), &plan) != nil || json.Unmarshal(obj["rules"], &rules) != nil ||
		json.Unmarshal(obj["products"], &products) != nil || len(rules) != len(plan.Rules) || len(products) != len(plan.Products) {
		return false
	}
	for i, row := range rules {
		if row.Category != plan.Rules[i].Category || !row.Response.Success {
			return false
		}
	}
	for i, row := range products {
		if !slices.Equal(row.Codes, plan.Products[i]) || !row.Response.Success {
			return false
		}
	}
	return true
}

func (a *App) sortCollection(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	brand, ticket := r.PathValue("brand"), r.PathValue("ticket")
	if p.Kind != "employee" || p.EmployeeID == "" {
		return nil, fail("PERMISSION_DENIED", 403)
	}
	stores := map[string]string{anfToolkitBrand: "ANF0S01", hcoToolkitBrand: "HCO0S01"}
	store := stores[brand]
	if store == "" || (ticket != "" && !validSHA256(ticket)) {
		return nil, fail("RESOURCE_NOT_FOUND", 404)
	}
	action := "view"
	if r.Method == http.MethodPut || r.Pattern == "GET /api/core/v1/p3-sort-collections/{brand}/{ticket}/collection-request" {
		action = "execute"
	}
	if err := authorize(tx, p, brand, "P3", sortCollectApp, action); err != nil {
		return nil, err
	}
	scope := workspaceScope{service: "employee-sort-collections", module: "P3", app: sortCollectApp, brand: brand}
	if ticket == "" {
		return listSortCollections(tx, scope, p.EmployeeID, r)
	}
	key := func(stage string) string { return scope.key(stage, p.EmployeeID, ticket) }
	read := func(stage string) (serviceTaskWorkspace, error) {
		var row serviceTaskWorkspace
		err := authorizationLookup(tx.Take(&row, "task_key = ? AND employee_id = ?", key(stage), p.EmployeeID).Error, "RESOURCE_NOT_FOUND", 404)
		return row, err
	}
	write := func(stage string, obj map[string]json.RawMessage) error {
		raw, err := json.Marshal(obj)
		if err != nil {
			return err
		}
		summary := []byte("{}")
		if stage == "request" {
			summary, err = json.Marshal(map[string]json.RawMessage{"listing_date": obj["listing_date"], "source_sha256": obj["source_sha256"]})
			if err != nil {
				return err
			}
		}
		if stage == "capture" {
			summary, err = json.Marshal(map[string]json.RawMessage{"observed_at": obj["observed_at"]})
			if err != nil {
				return err
			}
		}
		pk := key(stage)
		row := serviceTaskWorkspace{TaskKey: pk, OwnerKey: pk, EmployeeScope: scope.key("employee", p.EmployeeID), CreationNonce: newID(), TaskID: ticket, EmployeeID: p.EmployeeID, IdempotencyKey: stage, RequestSHA256: textHash(string(raw)), Revision: 1, Payload: workspaceJSON(raw), Summary: workspaceJSON(summary)}
		written := tx.Clauses(clause.OnConflict{DoNothing: true}).Create(&row)
		if written.Error != nil {
			return written.Error
		}
		if written.RowsAffected > 0 {
			if err := audit(tx, p, "p3.sort."+stage, brand, sortCollectApp, "success", map[string]any{"task_id": ticket}); err != nil {
				return err
			}
		}
		actual, err := read(stage)
		if err != nil {
			return err
		}
		if actual.RequestSHA256 != row.RequestSHA256 {
			return fail("SORT_RECEIPT_CONFLICT", 409)
		}
		return nil
	}
	if r.Pattern == "PUT /api/core/v1/p3-sort-collections/{brand}/{ticket}/request" {
		obj, err := readSortObject(r)
		if err != nil {
			return nil, err
		}
		if !sortHasFields(obj, "brand_id", "store_code", "source_sha256", "listing_date", "rule_queries", "product_queries", "collection_sha256") || sortString(obj["brand_id"]) != brand || sortString(obj["store_code"]) != store || sortString(obj["collection_sha256"]) != ticket || !validSHA256(sortString(obj["source_sha256"])) || !validSortPlan(obj) {
			return nil, fail("SORT_REQUEST_SCOPE", 422)
		}
		if err = write("request", obj); err != nil {
			return nil, err
		}
	}
	request, err := read("request")
	if err != nil {
		return nil, err
	}
	if textHash(string(request.Payload)) != request.RequestSHA256 {
		return nil, fail("SORT_RECEIPT_INTEGRITY_ERROR", 503)
	}
	if r.Pattern == "PUT /api/core/v1/p3-sort-collections/{brand}/{ticket}/capture" {
		if r.Header.Get("X-P3-Collection-Employee") != p.EmployeeID {
			return nil, fail("RESOURCE_NOT_FOUND", 404)
		}
		obj, err := readSortObject(r)
		if err != nil {
			return nil, err
		}
		if !sortHasFields(obj, "collection_sha256", "observed_at", "rules", "products") || sortString(obj["collection_sha256"]) != ticket || !matchesSortPlan(request.Payload, obj) {
			return nil, fail("SORT_CAPTURE_SCOPE", 422)
		}
		if err = write("capture", obj); err != nil {
			return nil, err
		}
	}
	result := map[string]any{"employee_id": p.EmployeeID, "brand_id": brand, "application_id": sortCollectApp, "task_id": ticket, "request": json.RawMessage(request.Payload), "status": "COLLECTION_REQUIRED"}
	var capture serviceTaskWorkspace
	found := tx.Where("task_key = ? AND employee_id = ?", key("capture"), p.EmployeeID).Limit(1).Find(&capture)
	if found.Error != nil {
		return nil, found.Error
	}
	if found.RowsAffected != 0 {
		if textHash(string(capture.Payload)) != capture.RequestSHA256 {
			return nil, fail("SORT_RECEIPT_INTEGRITY_ERROR", 503)
		}
		result["status"] = "COLLECTED"
		result["capture_sha256"] = capture.RequestSHA256
		result["capture"] = json.RawMessage(capture.Payload)
	}
	return result, nil
}

func listSortCollections(tx *gorm.DB, scope workspaceScope, employee string, r *http.Request) (any, error) {
	q := tx.Select("sequence_id", "task_id", "summary").Where("employee_scope = ? AND employee_id = ? AND idempotency_key = ?", scope.key("employee", employee), employee, "request")
	if cursor := r.URL.Query().Get("cursor"); cursor != "" {
		id, err := strconv.ParseInt(cursor, 10, 64)
		if err != nil || id <= 0 || strconv.FormatInt(id, 10) != cursor {
			return nil, fail("VALIDATION_ERROR", 422)
		}
		q = q.Where("sequence_id < ?", id)
	}
	var rows []serviceTaskWorkspace
	if err := q.Order("sequence_id DESC").Limit(workspacePageSize + 1).Find(&rows).Error; err != nil {
		return nil, err
	}
	var next *string
	if len(rows) > workspacePageSize {
		rows = rows[:workspacePageSize]
		cursor := strconv.FormatInt(rows[len(rows)-1].SequenceID, 10)
		next = &cursor
	}
	ids := make([]string, 0, len(rows))
	for _, row := range rows {
		ids = append(ids, row.TaskID)
	}
	completed := map[string]workspaceJSON{}
	if len(ids) > 0 {
		var captures []serviceTaskWorkspace
		err := tx.Select("task_id", "summary").Where("employee_scope = ? AND employee_id = ? AND idempotency_key = ? AND task_id IN ?", scope.key("employee", employee), employee, "capture", ids).Find(&captures).Error
		if err != nil {
			return nil, err
		}
		for _, row := range captures {
			completed[row.TaskID] = row.Summary
		}
	}
	items := make([]map[string]any, 0, len(rows))
	for _, row := range rows {
		item := map[string]any{"task_id": row.TaskID, "summary": json.RawMessage(row.Summary), "status": "COLLECTION_REQUIRED"}
		if summary, ok := completed[row.TaskID]; ok {
			item["status"] = "COLLECTED"
			item["capture_summary"] = json.RawMessage(summary)
		}
		items = append(items, item)
	}
	return map[string]any{"items": items, "next_cursor": next}, nil
}
