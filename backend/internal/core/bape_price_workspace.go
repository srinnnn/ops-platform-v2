package core

import (
	"encoding/json"
	"net/http"
	"path/filepath"
	"strconv"
	"strings"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

const bapePriceApp = "p3-bape-price-adjustment"
const bapePriceFileScope = "bape.employee.price.file."

// Released Core images already enforce employee ownership on this lineage prefix.
const bapePriceLineage = rapidoTaskFileLineage + "bape-p3-"
const bapePriceFileLimit = 20 << 20

func isBAPEEmployeeArchive(access serviceArchiveAccess) bool {
	s := access.scope
	return ((s.ModuleID == "P3" && s.ApplicationID == bapePriceApp) || (s.ModuleID == "P4" && s.ApplicationID == bapeToolkitApp)) && s.BrandID == bapeToolkitBrand &&
		access.principal.Kind == "employee" && strings.HasPrefix(access.receiptScope, bapePriceFileScope)
}

func (a *App) archiveFileLimit(access serviceArchiveAccess) int64 {
	if isBAPEEmployeeArchive(access) {
		return bapePriceFileLimit
	}
	return a.Config.MaxFileBytes
}

func (a *App) registerBAPEPriceWorkspace() {
	if !a.shanghaiPortalConfigured() && !a.Identity.Synthetic() {
		return
	}
	const base = "/api/core/v1/bape/price-workspaces/{shop}"
	a.Auth("GET "+base+"/application", a.bapePriceApplication)
	a.Auth("GET "+base+"/status", a.bapePriceStatus)
	a.Auth("GET "+base+"/batches", a.bapePriceHistory)
	a.Auth("GET "+base+"/batches/{batch}", a.bapePriceBatch)
	a.Auth("PUT "+base+"/batches/{batch}", a.bapePriceBatch)
	for _, prefix := range []string{base, bapeVerificationBase} {
		a.Mux.HandleFunc("POST "+prefix+"/files", a.bapePriceUpload)
		a.Mux.HandleFunc("PUT "+prefix+"/files/{file}", a.bapePriceFile)
		a.Mux.HandleFunc("GET "+prefix+"/files/{file}", a.bapePriceFile)
		a.Mux.HandleFunc("GET "+prefix+"/files/{file}/content", a.bapePriceFile)
		a.Auth("PUT "+prefix+"/pending", a.bapePending)
		a.Auth("GET "+prefix+"/pending", a.bapePending)
	}
}

func pricePermission(tx *gorm.DB, p Principal, shop, action string) error {
	return bapeWorkPermission(tx, p, shop, priceScope(shop), action)
}

func bapeWorkPermission(tx *gorm.DB, p Principal, shop string, s workspaceScope, action string) error {
	if !validID(shop) || p.Kind != "employee" || p.EmployeeID == "" {
		return fail("RESOURCE_NOT_FOUND", 404)
	}
	if err := authorize(tx, p, s.brand, s.module, s.app, "view"); err != nil {
		return err
	}
	if action != "view" {
		return authorize(tx, p, s.brand, s.module, s.app, action)
	}
	return nil
}

func priceScope(shop string) workspaceScope {
	return workspaceScope{service: "employee-bape-price-" + shop, module: "P3", app: bapePriceApp, brand: bapeToolkitBrand}
}

func (a *App) bapePriceApplication(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	shop := r.PathValue("shop")
	if err := pricePermission(tx, p, shop, "view"); err != nil {
		return nil, err
	}
	caps := map[string]bool{"history": true}
	for name, action := range map[string]string{"create": "execute", "upload": "file.upload", "download": "file.download"} {
		err := pricePermission(tx, p, shop, action)
		if err != nil {
			if e, ok := err.(*APIError); !ok || e.Status != 403 {
				return nil, err
			}
		}
		caps[name] = err == nil
	}
	return map[string]any{"instance_id": "bape-adjust-" + priceScope(shop).key("employee", p.EmployeeID)[:16], "workflow": "ADJUST",
		"brands": []map[string]string{{"brand_code": "BAPE", "shop_id": shop, "store_name": shop}}, "capabilities": caps}, nil
}

func (a *App) bapePriceStatus(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	if err := pricePermission(tx, p, r.PathValue("shop"), "view"); err != nil {
		return nil, err
	}
	return map[string]any{"browser": map[string]string{"state": "UNKNOWN"}, "catalog_export": map[string]any{"available": false}}, nil
}

func priceArchive(p Principal, shop, id string) serviceArchiveAccess {
	return employeeWorkbookArchive(p, priceScope(shop), id)
}

func employeeWorkbookArchive(p Principal, s workspaceScope, id string) serviceArchiveAccess {
	return serviceArchiveAccess{principal: p, receiptScope: bapePriceFileScope + s.key("employee", p.EmployeeID),
		scope: SharedTaskScope{ModuleID: s.module, BrandID: s.brand, ApplicationID: s.app, TaskID: id}}
}

func (a *App) bapePriceFile(w http.ResponseWriter, r *http.Request) {
	p, err := a.Identity.Authenticate(a, r)
	if err != nil {
		a.error(w, err)
		return
	}
	shop, id := r.PathValue("shop"), r.PathValue("file")
	if !validSHA256(id) || r.URL.RawQuery != "" {
		a.error(w, fail("RESOURCE_NOT_FOUND", 404))
		return
	}
	readBytes := strings.HasSuffix(r.Pattern, "/content")
	action := "view"
	if r.Method == "PUT" {
		action = "file.upload"
	} else if readBytes {
		action = "file.download"
	}
	access := a.bapeWorkbookAccess(r, p, shop, id, action)
	if err := access.authorize(a.DB.WithContext(r.Context())); err != nil {
		a.error(w, err)
		return
	}
	a.bapeAuthorizedFile(w, r, access, id, readBytes)
}

func (a *App) bapeWorkbookAccess(r *http.Request, p Principal, shop, id, action string) serviceArchiveAccess {
	scope := bapeEmployeeScope(r)
	access := employeeWorkbookArchive(p, scope, id)
	access.authorize = func(db *gorm.DB) error {
		if !a.Identity.Synthetic() {
			session, err := readLoginSessionDB(db, r)
			if err != nil {
				return err
			}
			if session.EmployeeID != p.EmployeeID {
				return fail("UNAUTHENTICATED", 401)
			}
		}
		if err := checkPrincipalEmployee(db, p); err != nil {
			return err
		}
		return bapeWorkPermission(db, p, shop, scope, action)
	}
	return access
}

func (a *App) bapeAuthorizedFile(w http.ResponseWriter, r *http.Request, access serviceArchiveAccess, id string, readBytes bool) {
	if r.Method == "PUT" || r.Method == "POST" {
		in, err := archiveInput(r, access.scope, bapePriceFileLimit)
		if err != nil {
			a.error(w, err)
			return
		}
		ext := strings.ToLower(filepath.Ext(in.Filename))
		if in.Role != "original" || in.Size < 1 || in.SHA256 != id || (ext != ".xlsx" && ext != ".xlsb") {
			a.error(w, fail("BAPE_ORIGINAL_INVALID", 422))
			return
		}
		a.putArchive(w, r, access, id)
		return
	}
	if readBytes {
		a.readArchiveOriginal(w, r, access, id)
		return
	}
	record, err := lookupServiceArchive(a.DB.WithContext(r.Context()), access, id)
	if err != nil {
		a.error(w, err)
		return
	}
	if record == nil {
		a.error(w, fail("RESOURCE_NOT_FOUND", 404))
		return
	}
	a.respond(w, map[string]any{"file_id": id, "name": record.Filename, "size": record.Size, "source_sha256": record.SHA256})
}

type priceRequest struct {
	File        string            `json:"file_id"`
	Mapping     json.RawMessage   `json:"mapping"`
	Exclusions  map[string]string `json:"exclusions"`
	Mode        string            `json:"mode"`
	EffectiveAt string            `json:"effective_at,omitempty"`
	Promotion   json.RawMessage   `json:"promotion,omitempty"`
	Collection  struct {
		Task string `json:"task_id"`
		Shop string `json:"shop_id"`
	} `json:"collection"`
}

func (a *App) validatePriceReference(tx *gorm.DB, p Principal, shop string, req priceRequest) error {
	if !validSHA256(req.File) || req.Collection.Shop != shop || !validUploadKey(req.Collection.Task) ||
		(req.Mode != "DIRECT" && req.Mode != "PROMOTION") || len(req.Mapping) < 2 || req.Mapping[0] != '{' ||
		len(req.Exclusions) > 5000 || len(req.Promotion) > 4096 {
		return fail("INVALID_BAPE_PRICE_REQUEST", 422)
	}
	if err := authorize(tx, p, bapeToolkitBrand, "P4", bapeToolkitApp, "view"); err != nil {
		return err
	}
	if a.Config.SharedWorkload == nil {
		return fail("TASK_WORKSPACE_UNAVAILABLE", 503)
	}
	scope := workspaceScope{service: a.Config.SharedWorkload.ServiceID, module: "P4", app: bapeToolkitApp, brand: bapeToolkitBrand}
	row, err := findWorkspace(tx, scope, req.Collection.Task)
	if err != nil {
		return err
	}
	var archived struct {
		Archive struct {
			Inputs struct {
				State string            `json:"state"`
				Files []json.RawMessage `json:"files"`
			} `json:"inputs"`
		} `json:"archive"`
		Task struct {
			ID        string         `json:"task_id"`
			Employee  string         `json:"employee_id"`
			Shop      string         `json:"shop_id"`
			Source    string         `json:"standard_sha256"`
			Execution string         `json:"execution_id"`
			Brand     string         `json:"brand_id"`
			App       string         `json:"application_id"`
			Tool      string         `json:"tool"`
			Operation string         `json:"operation"`
			Result    map[string]any `json:"result"`
			Receipt   struct {
				ID        string `json:"task_id"`
				Execution string `json:"execution_id"`
				Digest    string `json:"result_sha256"`
				Run       string `json:"result_id"`
			} `json:"result_receipt"`
		} `json:"task"`
	}
	if json.Unmarshal([]byte(row.Payload), &archived) != nil {
		return fail("TASK_WORKSPACE_RESPONSE_INVALID", 503)
	}
	t := archived.Task
	if row.EmployeeID != p.EmployeeID || t.Employee != p.EmployeeID || t.Shop != shop || t.ID != req.Collection.Task {
		return fail("RESOURCE_NOT_FOUND", 404)
	}
	if t.Brand != bapeToolkitBrand || t.App != bapeToolkitApp || t.Tool != "bape" || t.Operation != "price_review" {
		return fail("RESOURCE_NOT_FOUND", 404)
	}
	if archived.Archive.Inputs.State != "VERIFIED" || len(archived.Archive.Inputs.Files) != 1 {
		return fail("BAPE_ORIGINAL_NOT_ARCHIVED", 409)
	}
	resultBytes, err := json.Marshal(t.Result)
	if err != nil {
		return fail("TASK_WORKSPACE_RESPONSE_INVALID", 503)
	}
	evidence, _ := t.Result["evidence_sha256"].(string)
	if t.Source != req.File || t.Result["source_sha256"] != req.File || t.Execution == "" || t.Result["computed_by"] != "functions" ||
		t.Receipt.ID != t.ID || t.Receipt.Execution != t.Execution || !validUploadKey(t.Receipt.Run) || !validSHA256(evidence) || t.Receipt.Digest != textHash(string(resultBytes)) {
		return fail("BAPE_COLLECTION_RECEIPT_REQUIRED", 409)
	}
	return nil
}

func (a *App) bapePriceBatch(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	shop, id := r.PathValue("shop"), r.PathValue("batch")
	action := "view"
	if r.Method == "PUT" {
		action = "execute"
	}
	if err := pricePermission(tx, p, shop, action); err != nil {
		return nil, err
	}
	if !validUploadKey(id) {
		return nil, fail("RESOURCE_NOT_FOUND", 404)
	}
	scope := priceScope(shop)
	key := scope.key("request", p.EmployeeID, id)
	var row serviceTaskWorkspace
	if r.Method == "PUT" {
		var req priceRequest
		if err := decode(r, &req); err != nil {
			return nil, err
		}
		if err := a.validatePriceReference(tx, p, shop, req); err != nil {
			return nil, err
		}
		raw, err := json.Marshal(req)
		if err != nil {
			return nil, err
		}
		row = serviceTaskWorkspace{TaskID: id, TaskKey: key, OwnerKey: key, CreationNonce: newID(), EmployeeScope: scope.key("employee", p.EmployeeID),
			EmployeeID: p.EmployeeID, IdempotencyKey: "request", Revision: 1, RequestSHA256: textHash(string(raw)), Payload: workspaceJSON(raw), Summary: "{}"}
		if result := tx.Clauses(clause.OnConflict{DoNothing: true}).Create(&row); result.Error != nil {
			return nil, result.Error
		} else if result.RowsAffected == 1 {
			if err := audit(tx, p, "bape.price.batch.create", bapeToolkitBrand, bapePriceApp, "success", map[string]any{"batch_id": id, "shop_id": shop}); err != nil {
				return nil, err
			}
		}
		row = serviceTaskWorkspace{}
		if err := tx.Take(&row, "task_key = ? AND employee_id = ?", key, p.EmployeeID).Error; err != nil {
			return nil, err
		}
		if row.RequestSHA256 != textHash(string(raw)) {
			return nil, fail("IDEMPOTENCY_CONFLICT", 409)
		}
	} else if err := authorizationLookup(tx.Take(&row, "task_key = ? AND employee_id = ?", key, p.EmployeeID).Error, "RESOURCE_NOT_FOUND", 404); err != nil {
		return nil, err
	}
	return map[string]any{"id": id, "shop_id": shop, "version": row.Revision, "workflow": "ADJUST", "state": "RECORDED", "request": json.RawMessage(row.Payload)}, nil
}

func (a *App) bapePriceHistory(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	shop := r.PathValue("shop")
	if err := pricePermission(tx, p, shop, "view"); err != nil {
		return nil, err
	}
	if w := r.URL.Query().Get("workflow"); w != "" && w != "ADJUST" {
		return nil, fail("INVALID_WORKFLOW", 422)
	}
	q := tx.Select("sequence_id", "task_id", "revision").Where("employee_scope = ? AND employee_id = ? AND idempotency_key = ?",
		priceScope(shop).key("employee", p.EmployeeID), p.EmployeeID, "request")
	if value := r.URL.Query().Get("cursor"); value != "" && value != "0" {
		n, err := strconv.ParseInt(value, 10, 64)
		if err != nil || n < 1 {
			return nil, fail("INVALID_CURSOR", 422)
		}
		q = q.Where("sequence_id < ?", n)
	}
	var rows []serviceTaskWorkspace
	if err := q.Order("sequence_id DESC").Limit(workspacePageSize + 1).Find(&rows).Error; err != nil {
		return nil, err
	}
	var next *string
	if len(rows) > workspacePageSize {
		rows = rows[:workspacePageSize]
		n := strconv.FormatInt(rows[len(rows)-1].SequenceID, 10)
		next = &n
	}
	items := make([]map[string]any, 0, len(rows))
	for _, row := range rows {
		items = append(items, map[string]any{"id": row.TaskID, "state": "RECORDED", "version": row.Revision})
	}
	return map[string]any{"items": items, "next_cursor": next}, nil
}
