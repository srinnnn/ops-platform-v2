package core

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"

	"gorm.io/gorm"
)

type mgNamed struct {
	Name     string           `json:"name"`
	UACLogin optionalUACLogin `json:"uac_login,omitempty"`
}
type mgPatch struct {
	Name     *string          `json:"name"`
	Status   *string          `json:"status"`
	Expected int64            `json:"expected_revision"`
	Reason   string           `json:"reason"`
	UACLogin optionalUACLogin `json:"uac_login,omitempty"`
}

func (b mgPatch) valid() bool {
	return b.Expected >= 1 && mgReason(b.Reason) && (b.Name != nil || b.Status != nil || b.UACLogin != "") &&
		(b.Name == nil || checkName(*b.Name)) && (b.Status == nil || *b.Status == "ACTIVE" || *b.Status == "INACTIVE")
}

// The zero value means omitted. Explicit null or empty cannot clear a login.
type optionalUACLogin string

func (v *optionalUACLogin) UnmarshalJSON(data []byte) error {
	var account string
	if err := json.Unmarshal(data, &account); err != nil || !validUACDomainAccount(account) || account != strings.ToLower(account) {
		return fail("VALIDATION_ERROR", 422)
	}
	*v = optionalUACLogin(account)
	return nil
}

type mgSuper struct {
	Enabled  *bool  `json:"enabled"`
	Expected int64  `json:"expected_revision"`
	Reason   string `json:"reason"`
}
type mgAppCreate struct {
	ID      string   `json:"application_id"`
	Module  string   `json:"module_id"`
	Name    string   `json:"name"`
	Actions []string `json:"actions"`
}
type mgAppPatch struct {
	Name     *string  `json:"name"`
	Active   *bool    `json:"active"`
	Actions  []string `json:"actions"`
	Expected int64    `json:"expected_revision"`
	Reason   string   `json:"reason"`
}
type mgOpening struct {
	Module   string `json:"module_id"`
	Enabled  *bool  `json:"enabled"`
	Expected int64  `json:"expected_revision"`
	Reason   string `json:"reason"`
}
type mgRole struct {
	Name        string       `json:"name"`
	Permissions []Permission `json:"permissions"`
	Expected    int64        `json:"expected_revision,omitempty"`
	Reason      string       `json:"reason,omitempty"`
}
type mgMembership struct {
	Active   *bool  `json:"active"`
	Expected int64  `json:"expected_revision"`
	Epoch    int64  `json:"expected_brand_epoch"`
	Reason   string `json:"reason"`
}
type mgGrant struct {
	Brand       string     `json:"brand_id"`
	Module      string     `json:"module_id"`
	Application string     `json:"application_id"`
	Role        *string    `json:"role_id"`
	Actions     []string   `json:"actions"`
	Starts      *time.Time `json:"starts_at,omitempty"`
	Expires     *time.Time `json:"expires_at"`
	Expected    int64      `json:"expected_revision"`
	Reason      string     `json:"reason"`
}
type mgRevoke struct {
	Brand    string `json:"brand_id"`
	Expected int64  `json:"expected_revision"`
	Reason   string `json:"reason"`
}

func mgReason(s string) bool { return strings.TrimSpace(s) != "" && len([]rune(s)) <= 500 }
func mgActions(xs []string) bool {
	if len(xs) < 1 || len(xs) > 100 {
		return false
	}
	seen := map[string]bool{}
	for _, s := range xs {
		if !validID(s) || seen[s] {
			return false
		}
		seen[s] = true
	}
	return true
}
func mgFind(tx *gorm.DB, out any, query string, args ...any) error {
	e := lock(tx).Where(query, args...).First(out).Error
	if errors.Is(e, gorm.ErrRecordNotFound) {
		return fail("RESOURCE_NOT_FOUND", 404)
	}
	return e
}
func (a *App) mgPage(r *http.Request, p Principal, scope string, rows any) (any, error) {
	raw, e := json.Marshal(rows)
	if e != nil {
		return nil, e
	}
	items := []json.RawMessage{}
	if e = json.Unmarshal(raw, &items); e != nil {
		return nil, e
	}
	limit := 20
	if s := r.URL.Query().Get("limit"); s != "" {
		limit, e = strconv.Atoi(s)
		if e != nil || limit < 1 || limit > 100 {
			return nil, fail("VALIDATION_ERROR", 422)
		}
	}
	context := digest([]any{p.Subject, p.Kind, scope, rows})
	offset := 0
	if cursor := r.URL.Query().Get("cursor"); cursor != "" {
		b, err := base64.RawURLEncoding.DecodeString(cursor)
		if err != nil || len(b) < 32 {
			return nil, fail("CURSOR_INVALID", 422)
		}
		data, sig := b[:len(b)-32], b[len(b)-32:]
		mac := hmac.New(sha256.New, a.cursorKey)
		mac.Write(data)
		var parsed struct {
			Context string
			Offset  int
		}
		if !hmac.Equal(sig, mac.Sum(nil)) || json.Unmarshal(data, &parsed) != nil || parsed.Context != context || parsed.Offset < 0 {
			return nil, fail("CURSOR_INVALID", 422)
		}
		offset = parsed.Offset
	}
	if offset > len(items) {
		return nil, fail("CURSOR_INVALID", 422)
	}
	end := offset + limit
	if end > len(items) {
		end = len(items)
	}
	var cursor any
	if end < len(items) {
		b, _ := json.Marshal(struct {
			Context string
			Offset  int
		}{context, end})
		mac := hmac.New(sha256.New, a.cursorKey)
		mac.Write(b)
		cursor = base64.RawURLEncoding.EncodeToString(append(b, mac.Sum(nil)...))
	}
	return map[string]any{"items": items[offset:end], "next_cursor": cursor}, nil
}
func mgBrandAccess(tx *gorm.DB, p Principal, bid string) (Brand, error) {
	var b Brand
	var emp Employee
	if e := tx.First(&b, "id = ?", bid).Error; e != nil {
		if errors.Is(e, gorm.ErrRecordNotFound) {
			return b, fail("RESOURCE_NOT_FOUND", 404)
		}
		return b, e
	}
	if p.EmployeeID == "" {
		return b, fail("PERMISSION_DENIED", 403)
	}
	if e := tx.First(&emp, "id = ?", p.EmployeeID).Error; e != nil {
		return b, e
	}
	if !emp.Superadmin {
		var m BrandMembership
		if err := authorizationLookup(tx.First(&m, "employee_id = ? AND brand_id = ?", p.EmployeeID, bid).Error, "RESOURCE_NOT_FOUND", 404); err != nil {
			return b, err
		}
		if !m.Active || !m.Confirmed || m.Epoch != b.Epoch {
			return b, fail("RESOURCE_NOT_FOUND", 404)
		}
	}
	if b.Status != "ACTIVE" {
		return b, fail("BRAND_DISABLED", 403)
	}
	return b, nil
}
func mgManage(tx *gorm.DB, p Principal, bid, module, aid, action string) error {
	if p.Kind != "employee" {
		return fail("PERMISSION_DENIED", 403)
	}
	if err := requireAdmin(tx, p); err == nil {
		return nil
	} else {
		var denied *APIError
		if !errors.As(err, &denied) || denied.Code != "PERMISSION_DENIED" || denied.Status != 403 {
			return err
		}
	}
	if bid == "" || module == "" || aid == "" {
		return fail("PERMISSION_DENIED", 403)
	}
	return authorize(tx, p, bid, module, aid, action)
}
func mgRolePermissions(tx *gorm.DB, perms []Permission) error {
	if len(perms) < 1 || len(perms) > 500 {
		return fail("VALIDATION_ERROR", 422)
	}
	seen := map[Permission]bool{}
	for _, p := range perms {
		if !checkModule(p.ModuleID) || !validID(p.ApplicationID) || !validID(p.Action) || seen[p] {
			return fail("VALIDATION_ERROR", 422)
		}
		seen[p] = true
		var app Application
		if err := authorizationLookup(tx.First(&app, "id = ?", p.ApplicationID).Error, "VALIDATION_ERROR", 422); err != nil {
			return err
		}
		if retiredReportApplication(app.ID) || app.ModuleID != p.ModuleID || !contains(app.Actions, p.Action) {
			return fail("VALIDATION_ERROR", 422)
		}
	}
	return nil
}

func (a *App) registerManagement() {
	a.registerFeishuIdentities()
	a.Auth("GET /api/core/v1/me", func(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
		var e Employee
		if p.EmployeeID == "" {
			return nil, fail("PERMISSION_DENIED", 403)
		}
		err := tx.First(&e, "id = ?", p.EmployeeID).Error
		return e, err
	})
	a.Auth("GET /api/core/v1/employees", func(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
		if e := requireAdmin(tx, p); e != nil {
			return nil, e
		}
		rows := []Employee{}
		if e := tx.Order("id").Find(&rows).Error; e != nil {
			return nil, e
		}
		page, err := a.mgPage(r, p, "employees", rows)
		if err != nil {
			return nil, err
		}
		if r.Header.Get("X-Ops-Employee-Metrics") == "authorization" {
			snapshot, err := currentAuthorizedEmployees(tx)
			if err != nil {
				return nil, err
			}
			page.(map[string]any)["authorization_snapshot"] = snapshot
		}
		return page, nil
	})
	a.Auth("GET /api/core/v1/employees/{employee_id}/uac-registration", func(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
		if err := requireAdmin(tx, p); err != nil {
			return nil, err
		}
		employeeID := r.PathValue("employee_id")
		if !validID(employeeID) {
			return nil, fail("VALIDATION_ERROR", 422)
		}
		return a.adminLoginRegistration(tx, employeeID)
	})
	a.Auth("POST /api/core/v1/employees", func(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
		if e := requireAdmin(tx, p); e != nil {
			return nil, e
		}
		var b mgNamed
		if e := decode(r, &b); e != nil {
			return nil, e
		}
		if !checkName(b.Name) {
			return nil, fail("VALIDATION_ERROR", 422)
		}
		out, e := idem(tx, p, r.Header.Get("Idempotency-Key"), "employees:create", b, func() (any, error) {
			row := Employee{ID: newID(), Name: b.Name, Status: "ACTIVE", Revision: 1}
			if e := tx.Create(&row).Error; e != nil {
				return nil, e
			}
			if b.UACLogin != "" {
				if _, err := a.registerEmployeeLogin(tx, p, row.ID, string(b.UACLogin), ""); err != nil {
					return nil, err
				}
			}
			if e := audit(tx, p, "employee.create", "", "", "success", map[string]any{"employee_id": row.ID}); e != nil {
				return nil, e
			}
			return row, nil
		})
		return Result{Status: 201, Body: out}, e
	})
	a.Auth("PATCH /api/core/v1/employees/{employee_id}", func(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
		if e := requireAdmin(tx, p); e != nil {
			return nil, e
		}
		var b mgPatch
		if e := decode(r, &b); e != nil {
			return nil, e
		}
		if !b.valid() {
			return nil, fail("VALIDATION_ERROR", 422)
		}
		eid := r.PathValue("employee_id")
		return idem(tx, p, r.Header.Get("Idempotency-Key"), "employee:update:"+eid, b, func() (any, error) {
			admins := []Employee{}
			if e := lock(tx).Where("superadmin = ?", true).Order("id").Find(&admins).Error; e != nil {
				return nil, e
			}
			var row Employee
			if e := mgFind(tx, &row, "id = ?", eid); e != nil {
				return nil, e
			}
			if e := revision(row.Revision, b.Expected); e != nil {
				return nil, e
			}
			// Registering a login alone changes the registration, not the employee row.
			if b.Name == nil && b.Status == nil {
				_, err := a.registerEmployeeLogin(tx, p, eid, string(b.UACLogin), b.Reason)
				return row, err
			}
			count := 0
			for _, ad := range admins {
				if ad.Status == "ACTIVE" {
					count++
				}
			}
			if row.Superadmin && row.Status == "ACTIVE" && b.Status != nil && *b.Status == "INACTIVE" && count <= 1 {
				return nil, fail("LAST_SUPERADMIN", 409)
			}
			if b.Name != nil {
				row.Name = *b.Name
			}
			if b.Status != nil {
				row.Status = *b.Status
			}
			row.Revision++
			if e := saveRevision(tx, &row); e != nil {
				return nil, e
			}
			if b.UACLogin != "" {
				if _, err := a.registerEmployeeLogin(tx, p, eid, string(b.UACLogin), b.Reason); err != nil {
					return nil, err
				}
			}
			if b.Status != nil && *b.Status == "INACTIVE" {
				if e := a.disableEmployeeFeishu(tx, p, eid); e != nil {
					return nil, e
				}
			}
			if e := audit(tx, p, "employee.update", "", "", "success", map[string]any{"employee_id": eid, "reason": b.Reason}); e != nil {
				return nil, e
			}
			return row, nil
		})
	})
	a.Auth("PUT /api/core/v1/employees/{employee_id}/superadmin", func(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
		if e := requireAdmin(tx, p); e != nil {
			return nil, e
		}
		var b mgSuper
		if e := decode(r, &b); e != nil {
			return nil, e
		}
		if b.Enabled == nil || b.Expected < 1 || !mgReason(b.Reason) {
			return nil, fail("VALIDATION_ERROR", 422)
		}
		eid := r.PathValue("employee_id")
		return idem(tx, p, r.Header.Get("Idempotency-Key"), "employee:superadmin:"+eid, b, func() (any, error) {
			admins := []Employee{}
			if e := lock(tx).Where("superadmin = ?", true).Order("id").Find(&admins).Error; e != nil {
				return nil, e
			}
			var row Employee
			if e := mgFind(tx, &row, "id = ?", eid); e != nil {
				return nil, e
			}
			if e := revision(row.Revision, b.Expected); e != nil {
				return nil, e
			}
			count := 0
			for _, ad := range admins {
				if ad.Status == "ACTIVE" {
					count++
				}
			}
			if row.Superadmin && row.Status == "ACTIVE" && !*b.Enabled && count <= 1 {
				return nil, fail("LAST_SUPERADMIN", 409)
			}
			if *b.Enabled && row.Status != "ACTIVE" {
				return nil, fail("EMPLOYEE_DISABLED", 403)
			}
			row.Superadmin = *b.Enabled
			row.Revision++
			if e := saveRevision(tx, &row); e != nil {
				return nil, e
			}
			if e := audit(tx, p, "employee.superadmin.update", "", "", "success", map[string]any{"employee_id": eid, "reason": b.Reason}); e != nil {
				return nil, e
			}
			return row, nil
		})
	})
	a.Auth("GET /api/core/v1/admin/brands", func(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
		if e := requireAdmin(tx, p); e != nil {
			return nil, e
		}
		q, err := brandSearchQuery(r)
		if err != nil {
			return nil, err
		}
		rows := []Brand{}
		if e := tx.Order("id").Find(&rows).Error; e != nil {
			return nil, e
		}
		return a.mgPage(r, p, "admin-brands:"+brandKey(q), filterBrandSearch(rows, q))
	})
	a.Auth("GET /api/core/v1/brands", func(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
		if p.EmployeeID == "" {
			return nil, fail("PERMISSION_DENIED", 403)
		}
		q, err := brandSearchQuery(r)
		if err != nil {
			return nil, err
		}
		rows := []Brand{}
		all := []Brand{}
		if e := tx.Where("status = ?", "ACTIVE").Order("id").Find(&all).Error; e != nil {
			return nil, e
		}
		for _, b := range all {
			if _, e := mgBrandAccess(tx, p, b.ID); e == nil {
				rows = append(rows, b)
			} else {
				var api *APIError
				if !errors.As(e, &api) || api.Status != 404 {
					return nil, e
				}
			}
		}
		return a.mgPage(r, p, "brands:"+brandKey(q), filterBrandSearch(rows, q))
	})
	a.Auth("POST /api/core/v1/brands", a.createBrand)
	a.Auth("PATCH /api/core/v1/brands/{brand_id}", a.patchBrand)
	a.Auth("GET /api/core/v1/brands/{brand_id}", a.brandDetail)
	a.Auth("GET /api/core/v1/applications", func(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
		bid := r.URL.Query().Get("brand_id")
		if bid == "" {
			if e := requireAdmin(tx, p); e != nil {
				return nil, e
			}
		} else {
			if _, e := mgBrandAccess(tx, p, bid); e != nil {
				return nil, e
			}
		}
		type applicationEntry struct {
			Application
			PromotionPlatform bool `json:"promotion_platform,omitempty"`
		}
		rows := []applicationEntry{}
		all := []Application{}
		if e := tx.Order("id").Find(&all).Error; e != nil {
			return nil, e
		}
		for _, app := range all {
			if retiredReportApplication(app.ID) {
				// Only the administrator verifying their own application write
				// needs the catalog row. Never restore a business entry.
				if bid != "" || !a.Config.OperationReceipts {
					continue
				}
				var pending int64
				if e := tx.Model(&OperationReceipt{}).
					Where("employee_id = ? AND state = ? AND acknowledgement_state = ?", p.EmployeeID, receiptCommitted, receiptUnacknowledged).
					Where("operation_type IN ? AND result_type = ?", []string{"application.create", "application.update"}, "application").
					Where("result_id = ? AND result_module_id = ? AND result_revision BETWEEN 1 AND ?", app.ID, app.ModuleID, app.Revision).
					Count(&pending).Error; e != nil {
					return nil, e
				}
				if pending == 0 {
					continue
				}
			}
			if bid == "" {
				rows = append(rows, applicationEntry{Application: app})
				continue
			}
			for _, action := range app.Actions {
				err := authorize(tx, p, bid, app.ModuleID, app.ID, action)
				if err == nil {
					enrolled := bid == rapidoSITBrand && app.Active &&
						((app.ModuleID == "P3" && app.ID == rapidoPromotionApp) || (app.ModuleID == "P4" && app.ID == rapidoSITApplication)) &&
						a.registeredPilotScope(bid, rapidoSITApplication)
					rows = append(rows, applicationEntry{Application: app, PromotionPlatform: enrolled})
					break
				}
				if !isAuthorizationDenial(err) {
					return nil, err
				}
			}
		}
		return a.mgPage(r, p, "applications:"+bid, rows)
	})
	a.Auth("POST /api/core/v1/applications", func(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
		if e := requireAdmin(tx, p); e != nil {
			return nil, e
		}
		var b mgAppCreate
		if e := decode(r, &b); e != nil {
			return nil, e
		}
		if !validID(b.ID) || retiredReportApplication(b.ID) || !checkModule(b.Module) || !checkName(b.Name) || !mgActions(b.Actions) {
			return nil, fail("VALIDATION_ERROR", 422)
		}
		out, e := idem(tx, p, r.Header.Get("Idempotency-Key"), "applications:create", b, func() (any, error) {
			var existing Application
			if e := tx.First(&existing, "id = ?", b.ID).Error; e == nil {
				return nil, fail("APPLICATION_EXISTS", 409)
			} else if !errors.Is(e, gorm.ErrRecordNotFound) {
				return nil, e
			}
			row := Application{ID: b.ID, ModuleID: b.Module, Name: b.Name, Actions: b.Actions, Active: true, Revision: 1}
			if e := tx.Create(&row).Error; e != nil {
				return nil, e
			}
			if e := audit(tx, p, "application.create", "", row.ID, "success", nil); e != nil {
				return nil, e
			}
			return row, nil
		})
		return Result{Status: 201, Body: out}, e
	})
	a.Auth("PATCH /api/core/v1/applications/{application_id}", func(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
		if e := requireAdmin(tx, p); e != nil {
			return nil, e
		}
		var b mgAppPatch
		if e := decode(r, &b); e != nil {
			return nil, e
		}
		if b.Expected < 1 || !mgReason(b.Reason) || (b.Name == nil && b.Active == nil && b.Actions == nil) || (b.Name != nil && !checkName(*b.Name)) || (b.Actions != nil && !mgActions(b.Actions)) {
			return nil, fail("VALIDATION_ERROR", 422)
		}
		aid := r.PathValue("application_id")
		if retiredReportApplication(aid) && (b.Active == nil || *b.Active || b.Actions != nil || b.Name != nil) {
			return nil, fail("BRAND_NOT_ENABLED", 403)
		}
		return idem(tx, p, r.Header.Get("Idempotency-Key"), "application:update:"+aid, b, func() (any, error) {
			var row Application
			if e := mgFind(tx, &row, "id = ?", aid); e != nil {
				return nil, e
			}
			if e := revision(row.Revision, b.Expected); e != nil {
				return nil, e
			}
			if b.Name != nil {
				row.Name = *b.Name
			}
			if b.Active != nil {
				row.Active = *b.Active
			}
			if b.Actions != nil {
				row.Actions = b.Actions
			}
			row.Revision++
			if e := saveRevision(tx, &row); e != nil {
				return nil, e
			}
			if e := audit(tx, p, "application.update", "", aid, "success", map[string]any{"reason": b.Reason}); e != nil {
				return nil, e
			}
			return row, nil
		})
	})
	a.Auth("PUT /api/core/v1/brands/{brand_id}/applications/{application_id}", a.mgOpening)
	a.Auth("GET /api/core/v1/roles", func(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
		if e := requireAdmin(tx, p); e != nil {
			return nil, e
		}
		module := r.URL.Query().Get("module_id")
		if module != "" && !checkModule(module) {
			return nil, fail("VALIDATION_ERROR", 422)
		}
		bid := r.URL.Query().Get("brand_id")
		if bid != "" {
			var b Brand
			if e := mgFind(tx, &b, "id = ?", bid); e != nil {
				return nil, e
			}
		}
		all := []Role{}
		rows := []Role{}
		if e := tx.Order("id").Find(&all).Error; e != nil {
			return nil, e
		}
		for _, role := range all {
			include := module == ""
			for _, perm := range role.Permissions {
				if perm.ModuleID == module {
					include = true
				}
			}
			if include {
				rows = append(rows, role)
			}
		}
		return a.mgPage(r, p, "roles:"+bid+":"+module, rows)
	})
	a.Auth("POST /api/core/v1/roles", func(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
		if e := requireAdmin(tx, p); e != nil {
			return nil, e
		}
		var b mgRole
		if e := decode(r, &b); e != nil {
			return nil, e
		}
		if !checkName(b.Name) || b.Expected != 0 || b.Reason != "" {
			return nil, fail("VALIDATION_ERROR", 422)
		}
		if e := mgRolePermissions(tx, b.Permissions); e != nil {
			return nil, e
		}
		out, e := idem(tx, p, r.Header.Get("Idempotency-Key"), "roles:create", b, func() (any, error) {
			row := Role{ID: newID(), Name: b.Name, Permissions: b.Permissions, Revision: 1}
			if e := tx.Create(&row).Error; e != nil {
				return nil, e
			}
			if e := audit(tx, p, "role.create", "", "", "success", map[string]any{"role_id": row.ID}); e != nil {
				return nil, e
			}
			return row, nil
		})
		return Result{Status: 201, Body: out}, e
	})
	a.Auth("PATCH /api/core/v1/roles/{role_id}", func(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
		if e := requireAdmin(tx, p); e != nil {
			return nil, e
		}
		var b mgRole
		if e := decode(r, &b); e != nil {
			return nil, e
		}
		if b.Expected < 1 || !mgReason(b.Reason) || !checkName(b.Name) {
			return nil, fail("VALIDATION_ERROR", 422)
		}
		if e := mgRolePermissions(tx, b.Permissions); e != nil {
			return nil, e
		}
		rid := r.PathValue("role_id")
		return idem(tx, p, r.Header.Get("Idempotency-Key"), "role:update:"+rid, b, func() (any, error) {
			var row Role
			if e := mgFind(tx, &row, "id = ?", rid); e != nil {
				return nil, e
			}
			if e := revision(row.Revision, b.Expected); e != nil {
				return nil, e
			}
			row.Name, row.Permissions, row.Revision = b.Name, b.Permissions, row.Revision+1
			if e := saveRevision(tx, &row); e != nil {
				return nil, e
			}
			if e := audit(tx, p, "role.update", "", "", "success", map[string]any{"role_id": rid, "reason": b.Reason}); e != nil {
				return nil, e
			}
			return row, nil
		})
	})
	a.Auth("PUT /api/core/v1/employees/{employee_id}/brands/{brand_id}", a.mgMembership)
	a.Auth("PUT /api/core/v1/employees/{employee_id}/brands/{brand_id}/modules/{module_id}", a.mgMembership)
	a.Auth("POST /api/core/v1/employees/{employee_id}/grants", a.mgGrant)
	a.Auth("GET /api/core/v1/employees/{employee_id}/grants", func(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
		if e := requireAdmin(tx, p); e != nil {
			return nil, e
		}
		eid, bid := r.PathValue("employee_id"), r.URL.Query().Get("brand_id")
		if !validID(bid) {
			return nil, fail("VALIDATION_ERROR", 422)
		}
		var emp Employee
		var b Brand
		if e := authorizationLookup(tx.First(&emp, "id = ?", eid).Error, "RESOURCE_NOT_FOUND", 404); e != nil {
			return nil, e
		}
		if e := authorizationLookup(tx.First(&b, "id = ?", bid).Error, "RESOURCE_NOT_FOUND", 404); e != nil {
			return nil, e
		}
		rows := []Grant{}
		if e := tx.Where("employee_id = ? AND brand_id = ?", eid, bid).Order("id").Find(&rows).Error; e != nil {
			return nil, e
		}
		return a.mgPage(r, p, "grants:"+eid+":"+bid, rows)
	})
	a.Auth("POST /api/core/v1/employees/{employee_id}/grants/{grant_id}/revoke", a.mgRevoke)
	a.Auth("GET /api/core/v1/me/permissions", a.mgPermissions)
}

func (a *App) mgOpening(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	var b mgOpening
	if e := decode(r, &b); e != nil {
		return nil, e
	}
	bid, aid := r.PathValue("brand_id"), r.PathValue("application_id")
	if !checkModule(b.Module) || b.Enabled == nil || b.Expected < 0 || !mgReason(b.Reason) {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	if e := mgManage(tx, p, bid, b.Module, aid, "brand.application.manage"); e != nil {
		return nil, e
	}
	if *b.Enabled && retiredReportApplication(aid) {
		return nil, fail("BRAND_NOT_ENABLED", 403)
	}
	return idem(tx, p, r.Header.Get("Idempotency-Key"), "opening:"+bid+":"+aid, b, func() (any, error) {
		var brand Brand
		var app Application
		if e := mgFind(tx, &brand, "id = ?", bid); e != nil {
			return nil, e
		}
		if e := mgFind(tx, &app, "id = ?", aid); e != nil {
			return nil, e
		}
		if app.ModuleID != b.Module {
			return nil, fail("VALIDATION_ERROR", 422)
		}
		var row BrandApplication
		err := lock(tx).First(&row, "brand_id = ? AND application_id = ?", bid, aid).Error
		if errors.Is(err, gorm.ErrRecordNotFound) {
			if b.Expected != 0 {
				return nil, fail("REVISION_CONFLICT", 409)
			}
			row = BrandApplication{BrandID: bid, ApplicationID: aid, Active: *b.Enabled, Revision: 1}
			err = tx.Create(&row).Error
		} else if err == nil {
			if e := revision(row.Revision, b.Expected); e != nil {
				return nil, e
			}
			row.Active = *b.Enabled
			row.Revision++
			err = saveRevision(tx, &row)
		}
		if err != nil {
			return nil, err
		}
		if e := audit(tx, p, "brand.application.update", bid, aid, "success", map[string]any{"reason": b.Reason}); e != nil {
			return nil, e
		}
		return map[string]any{"brand_id": bid, "application_id": aid, "module_id": b.Module, "enabled": row.Active, "revision": row.Revision}, nil
	})
}
func (a *App) mgMembership(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	if e := requireAdmin(tx, p); e != nil {
		return nil, e
	}
	var b mgMembership
	if e := decode(r, &b); e != nil {
		return nil, e
	}
	eid, bid, module := r.PathValue("employee_id"), r.PathValue("brand_id"), r.PathValue("module_id")
	if b.Active == nil || b.Expected < 0 || b.Epoch < 1 || !mgReason(b.Reason) || (module != "" && !checkModule(module)) {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	var brand Brand
	var emp Employee
	if e := mgFind(tx, &brand, "id = ?", bid); e != nil {
		return nil, e
	}
	if e := mgFind(tx, &emp, "id = ?", eid); e != nil {
		return nil, e
	}
	if brand.Epoch != b.Epoch {
		return nil, fail("REVISION_CONFLICT", 409)
	}
	if *b.Active && (emp.Status != "ACTIVE" || brand.Status != "ACTIVE") {
		return nil, fail("PERMISSION_DENIED", 403)
	}
	return idem(tx, p, r.Header.Get("Idempotency-Key"), "membership:"+eid+":"+bid+":"+module, b, func() (any, error) {
		if module == "" {
			var row BrandMembership
			err := lock(tx).First(&row, "employee_id = ? AND brand_id = ?", eid, bid).Error
			if errors.Is(err, gorm.ErrRecordNotFound) {
				if b.Expected != 0 {
					return nil, fail("REVISION_CONFLICT", 409)
				}
				row = BrandMembership{EmployeeID: eid, BrandID: bid, Epoch: brand.Epoch, Active: *b.Active, Confirmed: *b.Active, Revision: 1}
				err = tx.Create(&row).Error
			} else if err == nil {
				if e := revision(row.Revision, b.Expected); e != nil {
					return nil, e
				}
				row.Active, row.Epoch, row.Revision, row.Confirmed = *b.Active, brand.Epoch, row.Revision+1, *b.Active
				err = saveRevision(tx, &row)
			}
			if err != nil {
				return nil, err
			}
			if e := audit(tx, p, "membership.update", bid, "", "success", map[string]any{"employee_id": eid, "reason": b.Reason}); e != nil {
				return nil, e
			}
			return row, nil
		}
		if *b.Active {
			var parent BrandMembership
			if err := authorizationLookup(tx.First(&parent, "employee_id = ? AND brand_id = ?", eid, bid).Error, "BRAND_MEMBERSHIP_REQUIRED", 403); err != nil {
				return nil, err
			}
			if !parent.Active || !parent.Confirmed || parent.Epoch != brand.Epoch {
				return nil, fail("BRAND_MEMBERSHIP_REQUIRED", 403)
			}
		}
		var row ModuleMembership
		err := lock(tx).First(&row, "employee_id = ? AND brand_id = ? AND module_id = ?", eid, bid, module).Error
		if errors.Is(err, gorm.ErrRecordNotFound) {
			if b.Expected != 0 {
				return nil, fail("REVISION_CONFLICT", 409)
			}
			row = ModuleMembership{EmployeeID: eid, BrandID: bid, ModuleID: module, Epoch: brand.Epoch, Active: *b.Active, Confirmed: *b.Active, Revision: 1}
			err = tx.Create(&row).Error
		} else if err == nil {
			if e := revision(row.Revision, b.Expected); e != nil {
				return nil, e
			}
			row.Active, row.Epoch, row.Revision, row.Confirmed = *b.Active, brand.Epoch, row.Revision+1, *b.Active
			err = saveRevision(tx, &row)
		}
		if err != nil {
			return nil, err
		}
		if e := audit(tx, p, "membership.update", bid, "", "success", map[string]any{"employee_id": eid, "module_id": module, "reason": b.Reason}); e != nil {
			return nil, e
		}
		return row, nil
	})
}
func (a *App) mgGrant(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	var b mgGrant
	if e := decode(r, &b); e != nil {
		return nil, e
	}
	eid := r.PathValue("employee_id")
	if !validID(b.Brand) || !validID(b.Application) || !checkModule(b.Module) || b.Expected < 1 || !mgReason(b.Reason) || (b.Role == nil) == (len(b.Actions) == 0) || (len(b.Actions) > 0 && !mgActions(b.Actions)) || (b.Role != nil && !validID(*b.Role)) || (b.Expires != nil && !b.Expires.After(now())) {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	if e := mgManage(tx, p, b.Brand, b.Module, b.Application, "employee.grant.manage"); e != nil {
		return nil, e
	}
	var brand Brand
	var emp Employee
	var app Application
	if e := mgFind(tx, &brand, "id = ?", b.Brand); e != nil {
		return nil, e
	}
	if e := mgFind(tx, &emp, "id = ?", eid); e != nil {
		return nil, e
	}
	if e := mgFind(tx, &app, "id = ?", b.Application); e != nil {
		return nil, e
	}
	if brand.Status != "ACTIVE" || emp.Status != "ACTIVE" {
		return nil, fail("PERMISSION_DENIED", 403)
	}
	var member BrandMembership
	var module ModuleMembership
	if err := authorizationLookup(tx.First(&member, "employee_id = ? AND brand_id = ?", eid, brand.ID).Error, "PARENT_MEMBERSHIP_REQUIRED", 403); err != nil {
		return nil, err
	}
	if !member.Active || !member.Confirmed || member.Epoch != brand.Epoch {
		return nil, fail("PARENT_MEMBERSHIP_REQUIRED", 403)
	}
	if err := authorizationLookup(tx.First(&module, "employee_id = ? AND brand_id = ? AND module_id = ?", eid, brand.ID, b.Module).Error, "PARENT_MEMBERSHIP_REQUIRED", 403); err != nil {
		return nil, err
	}
	if !module.Active || !module.Confirmed || module.Epoch != brand.Epoch {
		return nil, fail("PARENT_MEMBERSHIP_REQUIRED", 403)
	}
	if retiredReportApplication(app.ID) || app.ModuleID != b.Module || !app.Active {
		return nil, fail("BRAND_NOT_ENABLED", 403)
	}
	var opening BrandApplication
	if err := authorizationLookup(tx.First(&opening, "brand_id = ? AND application_id = ?", brand.ID, app.ID).Error, "BRAND_NOT_ENABLED", 403); err != nil {
		return nil, err
	}
	if !opening.Active {
		return nil, fail("BRAND_NOT_ENABLED", 403)
	}
	actions := b.Actions
	if b.Role != nil {
		var role Role
		if e := mgFind(tx, &role, "id = ?", *b.Role); e != nil {
			return nil, e
		}
		actions = []string{}
		for _, perm := range role.Permissions {
			if perm.ModuleID == b.Module && perm.ApplicationID == b.Application {
				actions = append(actions, perm.Action)
			}
		}
		if len(actions) == 0 {
			return nil, fail("VALIDATION_ERROR", 422)
		}
	}
	for _, action := range actions {
		if !contains(app.Actions, action) {
			return nil, fail("VALIDATION_ERROR", 422)
		}
		if err := requireAdmin(tx, p); err != nil {
			var denied *APIError
			if !errors.As(err, &denied) || denied.Code != "PERMISSION_DENIED" || denied.Status != 403 {
				return nil, err
			}
			if e := authorize(tx, p, b.Brand, b.Module, b.Application, action); e != nil {
				return nil, e
			}
		}
	}
	out, e := idem(tx, p, r.Header.Get("Idempotency-Key"), "grants:"+eid+":"+strconv.FormatInt(brand.Epoch, 10), b, func() (any, error) {
		if b.Starts == nil || b.Starts.IsZero() || (b.Expires != nil && !b.Expires.After(*b.Starts)) {
			return nil, fail("VALIDATION_ERROR", 422)
		}
		if e := revision(emp.Revision, b.Expected); e != nil {
			return nil, e
		}
		row := Grant{ID: newID(), EmployeeID: eid, BrandID: brand.ID, Epoch: brand.Epoch, ModuleID: b.Module, ApplicationID: app.ID, RoleID: b.Role, Actions: b.Actions, StartsAt: b.Starts, ExpiresAt: b.Expires, Status: "ACTIVE", Reason: b.Reason, GrantedBy: p.EmployeeID, Revision: 1}
		if e := tx.Create(&row).Error; e != nil {
			return nil, e
		}
		emp.Revision++
		if e := saveRevision(tx, &emp); e != nil {
			return nil, e
		}
		if e := audit(tx, p, "grant.create", brand.ID, app.ID, "success", map[string]any{"employee_id": eid, "grant_id": row.ID, "reason": b.Reason}); e != nil {
			return nil, e
		}
		return row, nil
	})
	return Result{Status: 201, Body: out}, e
}
func (a *App) mgRevoke(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	var b mgRevoke
	if e := decode(r, &b); e != nil {
		return nil, e
	}
	eid, gid := r.PathValue("employee_id"), r.PathValue("grant_id")
	if !validID(b.Brand) || b.Expected < 1 || !mgReason(b.Reason) {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	var row Grant
	if e := mgFind(tx, &row, "id = ?", gid); e != nil {
		return nil, e
	}
	if row.EmployeeID != eid || row.BrandID != b.Brand {
		return nil, fail("RESOURCE_NOT_FOUND", 404)
	}
	if e := mgManage(tx, p, row.BrandID, row.ModuleID, row.ApplicationID, "employee.grant.manage"); e != nil {
		return nil, e
	}
	return idem(tx, p, r.Header.Get("Idempotency-Key"), "grant:revoke:"+gid, b, func() (any, error) {
		if e := revision(row.Revision, b.Expected); e != nil {
			return nil, e
		}
		if row.Status != "ACTIVE" {
			return nil, fail("REVISION_CONFLICT", 409)
		}
		row.Status = "REVOKED"
		row.Revision++
		if e := saveRevision(tx, &row); e != nil {
			return nil, e
		}
		var emp Employee
		if e := mgFind(tx, &emp, "id = ?", eid); e != nil {
			return nil, e
		}
		emp.Revision++
		if e := saveRevision(tx, &emp); e != nil {
			return nil, e
		}
		if e := audit(tx, p, "grant.revoke", row.BrandID, row.ApplicationID, "success", map[string]any{"employee_id": eid, "grant_id": gid, "reason": b.Reason}); e != nil {
			return nil, e
		}
		return row, nil
	})
}
func (a *App) mgPermissions(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	bid, module, aid := r.URL.Query().Get("brand_id"), r.URL.Query().Get("module_id"), r.URL.Query().Get("application_id")
	if !validID(bid) || (module != "" && !checkModule(module)) || (aid != "" && (!validID(aid) || module == "")) {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	brand, e := mgBrandAccess(tx, p, bid)
	if e != nil {
		return nil, e
	}
	apps := []Application{}
	query := tx.Order("id")
	if aid != "" {
		query = query.Where("id = ?", aid)
	}
	if e := query.Find(&apps).Error; e != nil {
		return nil, e
	}
	if aid != "" && (len(apps) != 1 || apps[0].ModuleID != module) {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	perms := []Permission{}
	for _, app := range apps {
		if module != "" && app.ModuleID != module {
			continue
		}
		for _, action := range app.Actions {
			err := authorize(tx, p, bid, app.ModuleID, app.ID, action)
			if err == nil {
				perms = append(perms, Permission{ModuleID: app.ModuleID, ApplicationID: app.ID, Action: action})
			} else {
				var api *APIError
				if !errors.As(err, &api) {
					return nil, err
				}
				if aid != "" && api.Code == "BRAND_NOT_ENABLED" {
					return nil, err
				}
				if api.Status != 403 && api.Status != 404 {
					return nil, err
				}
			}
		}
	}
	var emp Employee
	if e := tx.First(&emp, "id = ?", p.EmployeeID).Error; e != nil {
		return nil, e
	}
	return map[string]any{"employee_id": p.EmployeeID, "brand_id": bid, "permissions": perms, "authorization_revision": emp.Revision + brand.Revision}, nil
}
