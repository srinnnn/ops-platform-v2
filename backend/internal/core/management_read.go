package core

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strconv"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

// CursorConsumption is operational replay protection, never a business mutation.
// A signed cursor is issued without writing; its nonce is committed exactly once
// through a shared database unique constraint before the data query starts.
type CursorConsumption struct {
	Nonce     string    `gorm:"primaryKey;size:32"`
	Owner     string    `gorm:"size:32"`
	ExpiresAt time.Time `gorm:"index"`
}
type managementReadPages struct{ app *App }
type managementReadCursor struct {
	Version int
	Context string
	After   string
	Nonce   string
	Expires time.Time
}
type managementReadQuery struct {
	Limit                       int
	Module, Application, Cursor string
}

func managementQuery(r *http.Request, allowed ...string) (managementReadQuery, error) {
	q := managementReadQuery{Limit: 20}
	// ParseQuery reports malformed encoding rather than silently dropping fields.
	values, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil {
		return q, fail("VALIDATION_ERROR", 422)
	}
	for key, v := range values {
		if !contains(allowed, key) || len(v) != 1 || v[0] == "" {
			return q, fail("VALIDATION_ERROR", 422)
		}
	}
	if s := values.Get("limit"); s != "" {
		q.Limit, err = strconv.Atoi(s)
		if err != nil || q.Limit < 1 || q.Limit > 100 {
			return q, fail("VALIDATION_ERROR", 422)
		}
	}
	q.Module, q.Application, q.Cursor = values.Get("module_id"), values.Get("application_id"), values.Get("cursor")
	if (q.Module != "" && !checkModule(q.Module)) || (q.Application != "" && !validID(q.Application)) {
		return q, fail("VALIDATION_ERROR", 422)
	}
	return q, nil
}

func (pages *managementReadPages) after(ctx context.Context, token, context string) (string, error) {
	if token == "" {
		return "", nil
	}
	if len(token) > 4096 {
		return "", fail("CURSOR_INVALID", 422)
	}
	b, err := base64.RawURLEncoding.DecodeString(token)
	if err != nil || len(b) < 32 {
		return "", fail("CURSOR_INVALID", 422)
	}
	data, sig := b[:len(b)-32], b[len(b)-32:]
	mac := hmac.New(sha256.New, pages.app.cursorKey)
	mac.Write(data)
	var c managementReadCursor
	// V1.1 validation order: authenticated management scope (caller), signature,
	// TTL, then context binding. None of these failures can write the ledger.
	if !hmac.Equal(sig, mac.Sum(nil)) || json.Unmarshal(data, &c) != nil || c.Version != 2 {
		return "", fail("CURSOR_INVALID", 422)
	}
	if !c.Expires.After(now()) {
		return "", fail("CURSOR_INVALID", 422)
	}
	if c.Context != context || len(c.Nonce) != 32 || !validID(c.Nonce) || !validID(c.After) {
		return "", fail("CURSOR_INVALID", 422)
	}
	// This transaction must not share a surrounding read transaction: rollback of
	// a later SELECT must never resurrect an already submitted continuation.
	err = coreTransaction(pages.app.DB.WithContext(ctx), func(tx *gorm.DB) error {
		owner := newID()
		result := tx.Clauses(clause.OnConflict{DoNothing: true}).Create(&CursorConsumption{Nonce: c.Nonce, Owner: owner, ExpiresAt: c.Expires})
		if result.Error != nil {
			return result.Error
		}
		if result.RowsAffected != 1 {
			return fail("CURSOR_CONFLICT", 409)
		}
		// MySQL clientFoundRows may report one affected row for a duplicate no-op.
		// Read back the winner of the atomic insert; never infer ownership from the
		// driver row count alone. This is insert-then-read, never check-then-insert.
		var stored CursorConsumption
		if err := lock(tx).First(&stored, "nonce = ?", c.Nonce).Error; err != nil {
			return err
		}
		if stored.Owner != owner {
			return fail("CURSOR_CONFLICT", 409)
		}
		return nil
	})
	if err != nil {
		return "", err
	}
	return c.After, nil
}
func (pages *managementReadPages) next(context, after string) (string, error) {
	c := managementReadCursor{Version: 2, Context: context, After: after, Nonce: newID(), Expires: now().Add(5 * time.Minute)}
	data, err := json.Marshal(c)
	if err != nil {
		return "", err
	}
	mac := hmac.New(sha256.New, pages.app.cursorKey)
	mac.Write(data)
	return base64.RawURLEncoding.EncodeToString(append(data, mac.Sum(nil)...)), nil
}

// managementReadAuth preserves trusted identity and current employee checks but
// does not hold a transaction/connection around read-only handlers. In particular
// SQLite test pools may have one connection; nested cursor-consumption transactions
// would deadlock. Each SELECT observes committed data, not a multi-query snapshot.
func (a *App) managementReadAuth(pattern string, h func(*gorm.DB, *http.Request, Principal) (any, error)) {
	a.Mux.HandleFunc(pattern, func(w http.ResponseWriter, r *http.Request) {
		p, err := a.Identity.Authenticate(a, r)
		if err == nil && p.EmployeeID != "" {
			var emp Employee
			err = a.DB.WithContext(r.Context()).First(&emp, "id = ?", p.EmployeeID).Error
			if errors.Is(err, gorm.ErrRecordNotFound) {
				err = fail("UNAUTHENTICATED", 401)
			}
			if err == nil && emp.Status != "ACTIVE" {
				err = fail("UNAUTHENTICATED", 401)
			}
		}
		if err == nil && p.Kind == "employee" && p.EmployeeID == "" {
			err = fail("UNAUTHENTICATED", 401)
		}
		if err != nil {
			a.error(w, err)
			return
		}
		out, err := h(a.DB.WithContext(r.Context()), r, p)
		if err != nil {
			a.error(w, err)
			return
		}
		a.respond(w, out)
	})
}

func managementReadBrand(tx *gorm.DB, p Principal, bid string) (Brand, error) {
	var b Brand
	// No existing permission expresses all applications (including unopened ones)
	// or management of arbitrary target employees. Do not infer it from a grant
	// to an individual application. Delegated ranges therefore fail closed.
	if err := requireAdmin(tx, p); err != nil {
		return b, err
	}
	if !validID(bid) {
		return b, fail("VALIDATION_ERROR", 422)
	}
	err := tx.First(&b, "id = ?", bid).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return b, fail("RESOURCE_NOT_FOUND", 404)
	}
	return b, err
}
func managementReadEmployee(tx *gorm.DB, eid string) (Employee, error) {
	var employee Employee
	if !validID(eid) {
		return employee, fail("VALIDATION_ERROR", 422)
	}
	err := tx.First(&employee, "id = ?", eid).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return employee, fail("RESOURCE_NOT_FOUND", 404)
	}
	return employee, err
}

type managementOpening struct {
	BrandID           string `json:"brand_id"`
	ApplicationID     string `json:"application_id"`
	ModuleID          string `json:"module_id"`
	ApplicationActive bool   `json:"application_active"`
	Configured        bool   `json:"configured"`
	Enabled           *bool  `json:"enabled"`
	Revision          *int64 `json:"revision"`
	BrandAccessEpoch  int64  `json:"brand_access_epoch"`
}
type managementMember struct {
	EmployeeID              string `json:"employee_id"`
	BrandID                 string `json:"brand_id"`
	ModuleID                string `json:"module_id,omitempty"`
	Configured              bool   `json:"configured"`
	Active                  *bool  `json:"active"`
	BrandEpoch              *int64 `json:"brand_epoch"`
	CurrentBrandAccessEpoch int64  `json:"current_brand_access_epoch"`
	Effective               bool   `json:"effective"`
	Revision                *int64 `json:"revision"`
}

func managementBrandMember(tx *gorm.DB, e Employee, b Brand) (managementMember, error) {
	out := managementMember{EmployeeID: e.ID, BrandID: b.ID, CurrentBrandAccessEpoch: b.Epoch}
	var row BrandMembership
	err := tx.First(&row, "employee_id = ? AND brand_id = ?", e.ID, b.ID).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return out, nil
	}
	if err != nil {
		return out, err
	}
	out.Configured = true
	out.Active = &row.Active
	out.BrandEpoch = &row.Epoch
	out.Revision = &row.Revision
	out.Effective = e.Status == "ACTIVE" && b.Status == "ACTIVE" && row.Active && row.Confirmed && row.Epoch == b.Epoch
	return out, nil
}

func (a *App) registerManagementReads() {
	a.managementPages = &managementReadPages{app: a}
	a.managementReadAuth("GET /api/core/v1/brands/{brand_id}/application-openings", a.managementOpenings)
	a.managementReadAuth("GET /api/core/v1/employees/{employee_id}/brand-memberships", func(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
		if _, err := managementQuery(r, "brand_id"); err != nil {
			return nil, err
		}
		b, err := managementReadBrand(tx, p, r.URL.Query().Get("brand_id"))
		if err != nil {
			return nil, err
		}
		e, err := managementReadEmployee(tx, r.PathValue("employee_id"))
		if err != nil {
			return nil, err
		}
		// The approved B1 example is a single projection, not a paged collection.
		return managementBrandMember(tx, e, b)
	})
	a.managementReadAuth("GET /api/core/v1/employees/{employee_id}/brands/{brand_id}/module-memberships", a.managementModules)
}
func (a *App) managementOpenings(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	q, err := managementQuery(r, "module_id", "application_id", "limit", "cursor")
	if err != nil {
		return nil, err
	}
	b, err := managementReadBrand(tx, p, r.PathValue("brand_id"))
	if err != nil {
		return nil, err
	}
	context := digest([]any{"application-openings", p.Subject, p.Kind, p.EmployeeID, b.ID, b.Epoch, b.Revision, q.Module, q.Application, q.Limit})
	after, err := a.managementPages.after(r.Context(), q.Cursor, context)
	if err != nil {
		return nil, err
	}
	var rows []struct {
		ApplicationID, ModuleID string
		ApplicationActive       bool
		ConfiguredBrandID       *string
		Enabled                 *bool
		Revision                *int64
	}
	query := tx.Table("applications AS ap").Select("ap.id AS application_id, ap.module_id, ap.active AS application_active, ba.brand_id AS configured_brand_id, ba.active AS enabled, ba.revision").Joins("LEFT JOIN brand_applications AS ba ON ba.application_id = ap.id AND ba.brand_id = ?", b.ID)
	query = identifierKeyset(query, after)
	if q.Module != "" {
		query = query.Where("ap.module_id = ?", q.Module)
	}
	if q.Application != "" {
		query = query.Where("ap.id = ?", q.Application)
	}
	if err = query.Limit(q.Limit + 1).Find(&rows).Error; err != nil {
		return nil, err
	}
	more := len(rows) > q.Limit
	if more {
		rows = rows[:q.Limit]
	}
	items := make([]managementOpening, 0, len(rows))
	for _, row := range rows {
		items = append(items, managementOpening{BrandID: b.ID, ApplicationID: row.ApplicationID, ModuleID: row.ModuleID, ApplicationActive: row.ApplicationActive, Configured: row.ConfiguredBrandID != nil, Enabled: row.Enabled, Revision: row.Revision, BrandAccessEpoch: b.Epoch})
	}
	var next any
	if more {
		next, err = a.managementPages.next(context, rows[len(rows)-1].ApplicationID)
		if err != nil {
			return nil, err
		}
	}
	return map[string]any{"items": items, "next_cursor": next}, nil
}
func (a *App) managementModules(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	q, err := managementQuery(r, "module_id", "limit", "cursor")
	if err != nil {
		return nil, err
	}
	b, err := managementReadBrand(tx, p, r.PathValue("brand_id"))
	if err != nil {
		return nil, err
	}
	e, err := managementReadEmployee(tx, r.PathValue("employee_id"))
	if err != nil {
		return nil, err
	}
	parent, err := managementBrandMember(tx, e, b)
	if err != nil {
		return nil, err
	}
	context := digest([]any{"module-memberships", p.Subject, p.Kind, p.EmployeeID, b.ID, b.Epoch, b.Revision, e.ID, e.Status, e.Revision, parent, q.Module, q.Limit})
	after, err := a.managementPages.after(r.Context(), q.Cursor, context)
	if err != nil {
		return nil, err
	}
	modules := []string{}
	for _, m := range []string{"P1", "P2", "P3", "P4"} {
		if m > after && (q.Module == "" || q.Module == m) {
			modules = append(modules, m)
		}
	}
	var rows []ModuleMembership
	if len(modules) > 0 {
		if err = tx.Where("employee_id = ? AND brand_id = ? AND module_id IN ?", e.ID, b.ID, modules).Limit(4).Find(&rows).Error; err != nil {
			return nil, err
		}
	}
	more := len(modules) > q.Limit
	if more {
		modules = modules[:q.Limit]
	}
	items := make([]managementMember, 0, len(modules))
	for _, m := range modules {
		out := managementMember{EmployeeID: e.ID, BrandID: b.ID, ModuleID: m, CurrentBrandAccessEpoch: b.Epoch}
		for _, row := range rows {
			if row.ModuleID == m {
				out.Configured = true
				active, epoch, rev := row.Active, row.Epoch, row.Revision
				out.Active = &active
				out.BrandEpoch = &epoch
				out.Revision = &rev
				out.Effective = parent.Effective && row.Active && row.Confirmed && row.Epoch == b.Epoch
				break
			}
		}
		items = append(items, out)
	}
	var next any
	if more {
		next, err = a.managementPages.next(context, modules[len(modules)-1])
		if err != nil {
			return nil, err
		}
	}
	return map[string]any{"items": items, "next_cursor": next}, nil
}
