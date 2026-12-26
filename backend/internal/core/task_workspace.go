package core

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
	"gorm.io/gorm/schema"
)

const (
	workspacePayloadLimit = 12 << 20
	workspaceSummaryLimit = 128 << 10
	workspacePageSize     = 50
)

func validWorkspaceIdempotencyKey(key string) bool {
	return strings.TrimSpace(key) != "" && utf8.RuneCountInString(key) <= 160 && strings.IndexFunc(key, unicode.IsControl) == -1
}

// The JSON belongs to the business application. Core stores bytes and an
// independent revision, and never interprets an application status or result.
type workspaceJSON string

func (workspaceJSON) GormDataType() string { return "text" }
func (workspaceJSON) GormDBDataType(db *gorm.DB, _ *schema.Field) string {
	if db.Dialector.Name() == "mysql" {
		return "longtext"
	}
	return "text"
}

type serviceTaskWorkspace struct {
	SequenceID     int64         `gorm:"primaryKey;autoIncrement;index:ix_task_workspace_list,priority:2"`
	TaskKey        string        `gorm:"size:64;not null;uniqueIndex:ux_task_workspace_task"`
	OwnerKey       string        `gorm:"size:64;not null;uniqueIndex:ux_task_workspace_owner"`
	EmployeeScope  string        `gorm:"size:64;not null;index:ix_task_workspace_list,priority:1"`
	CreationNonce  string        `gorm:"size:32;not null"`
	TaskID         string        `gorm:"size:128;not null"`
	EmployeeID     string        `gorm:"size:128;not null"`
	IdempotencyKey string        `gorm:"size:160;not null"`
	RequestSHA256  string        `gorm:"size:64;not null"`
	Revision       int64         `gorm:"not null"`
	Payload        workspaceJSON `gorm:"not null"`
	Summary        workspaceJSON `gorm:"not null"`
}

type workspaceEnvelope struct {
	RetentionState string          `json:"retention_state,omitempty"`
	DetailPrunedAt *time.Time      `json:"detail_pruned_at,omitempty"`
	TaskID         string          `json:"task_id"`
	EmployeeID     string          `json:"employee_id"`
	IdempotencyKey string          `json:"idempotency_key"`
	RequestSHA256  string          `json:"request_sha256"`
	Revision       int64           `json:"revision"`
	Payload        json.RawMessage `json:"payload,omitempty"`
	Summary        json.RawMessage `json:"summary"`
}

type createWorkspaceRequest struct {
	TaskID         string          `json:"task_id"`
	EmployeeID     string          `json:"employee_id"`
	IdempotencyKey string          `json:"idempotency_key"`
	RequestSHA256  string          `json:"request_sha256"`
	Payload        json.RawMessage `json:"payload"`
	Summary        json.RawMessage `json:"summary"`
}

type replaceWorkspaceRequest struct {
	ExpectedRevision int64           `json:"expected_revision"`
	Payload          json.RawMessage `json:"payload"`
	Summary          json.RawMessage `json:"summary"`
}

func (row serviceTaskWorkspace) envelope(full bool) workspaceEnvelope {
	out := workspaceEnvelope{
		TaskID: row.TaskID, EmployeeID: row.EmployeeID, IdempotencyKey: row.IdempotencyKey,
		RequestSHA256: row.RequestSHA256, Revision: row.Revision, Summary: json.RawMessage(row.Summary),
	}
	if full {
		out.Payload = json.RawMessage(row.Payload)
	}
	return out
}

func workspaceRetention(tx *gorm.DB, rows []serviceTaskWorkspace) (map[string]WorkspaceRetentionRecord, error) {
	installed, err := retentionInstalled(tx)
	if err != nil || !installed || len(rows) == 0 {
		return nil, err
	}
	keys := make([]string, 0, len(rows))
	for _, row := range rows {
		keys = append(keys, row.TaskKey)
	}
	var records []WorkspaceRetentionRecord
	if err := tx.Where("task_key IN ? AND retention_state = ?", keys, WorkspaceRetentionDetailPruned).Find(&records).Error; err != nil {
		return nil, err
	}
	out := make(map[string]WorkspaceRetentionRecord, len(records))
	for _, rec := range records {
		out[rec.TaskKey] = rec
	}
	return out, nil
}

func (a *App) prunedShopMatches(s workspaceScope, row serviceTaskWorkspace, owner string, rec WorkspaceRetentionRecord) bool {
	if rec.RetentionState != WorkspaceRetentionDetailPruned || rec.EmployeeID != owner || row.EmployeeID != owner ||
		rec.BrandID != s.brand || rec.ApplicationID != s.app || rec.ModuleID != s.module || rec.TaskID != row.TaskID ||
		row.TaskKey != s.key("task", row.TaskID) || row.EmployeeScope != s.key("employee", owner) ||
		row.OwnerKey != s.key("request", owner, row.IdempotencyKey) || !exactPilotKeys([]byte(row.Summary), "identity") {
		return false
	}
	var view struct {
		registeredPilotTask
		Identity reviewCollectionIdentity `json:"identity"`
	}
	if json.Unmarshal([]byte(row.Summary), &view) != nil {
		return false
	}
	return view.TaskID == row.TaskID && view.EmployeeID == owner && view.BrandID == s.brand && view.ApplicationID == s.app &&
		view.Identity == (reviewCollectionIdentity{row.TaskID, owner, s.brand, s.app, view.ShopID, view.Tool, view.Operation}) &&
		a.registeredPilot(s.brand, s.app).matches(view.ShopID, view.Tool, view.Operation)
}

type workspaceScope struct {
	service string
	module  string
	app     string
	brand   string
	report  string
	generic bool
}

func (s workspaceScope) key(kind string, parts ...string) string {
	return digest(append([]string{s.service, s.module, s.app, s.brand, kind}, parts...))
}

func (s workspaceScope) authorize(db *gorm.DB, employee, action string) error {
	return authorize(db, Principal{Kind: "employee", EmployeeID: employee}, s.brand, s.module, s.app, action)
}

func (s workspaceScope) checkBinding(db *gorm.DB, row serviceTaskWorkspace, write bool) error {
	query := db
	if write {
		query = lock(db)
	}
	var binding serviceTaskBinding
	err := query.Take(&binding, "id = ?", bindingID(s.service, row.TaskID)).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil // A draft can precede Core's intent and employee binding.
	}
	if err != nil {
		return err
	}
	if binding.ServiceID != s.service || binding.ModuleID != s.module || binding.ApplicationID != s.app ||
		binding.BrandID != s.brand || binding.TaskID != row.TaskID || binding.Report != s.report ||
		binding.EmployeeID != row.EmployeeID || (write && binding.Revoked) {
		return fail("PERMISSION_DENIED", 403)
	}
	if write {
		return checkReviewWrite(db, binding)
	}
	return nil
}

func (a *App) authorizedWorkspace(w http.ResponseWriter, r *http.Request) (workspaceScope, bool) {
	var scope workspaceScope
	if len(a.taskWorkspaceGrants) == 0 {
		a.error(w, fail("TASK_WORKSPACE_UNAVAILABLE", 503))
		return scope, false
	}
	service, _, err := a.sharedTrust()
	if err != nil {
		a.error(w, err)
		return scope, false
	}
	bearer, err := sharedBearer(r, 8192)
	if err != nil {
		a.error(w, fail("UNAUTHENTICATED", 401))
		return scope, false
	}
	requested := taskWorkspaceScopeKey{r.PathValue("module_id"), r.PathValue("application_id"), r.PathValue("brand_id")}
	authenticated, authorized := false, false
	for key, grant := range a.taskWorkspaceGrants {
		if matchesWorkloadBearer(bearer, grant.verifier) {
			authenticated = true
			authorized = authorized || key == requested
		}
	}
	if !authenticated {
		a.error(w, fail("UNAUTHENTICATED", 401))
		return scope, false
	}
	if !authorized || retiredReportApplication(requested.application) {
		a.error(w, fail("PERMISSION_DENIED", 403))
		return scope, false
	}
	grant := a.taskWorkspaceGrants[requested]
	scope = workspaceScope{
		service: service.ServiceID, module: requested.module, app: requested.application, brand: requested.brand,
		report: grant.report, generic: grant.generic,
	}
	return scope, true
}

func decodeWorkspace(w http.ResponseWriter, r *http.Request, dst any) error {
	control := http.NewResponseController(w)
	_ = control.SetReadDeadline(time.Now().Add(uploadBodyTimeout))
	defer control.SetReadDeadline(time.Time{})
	r.Body = http.MaxBytesReader(w, r.Body, workspacePayloadLimit+workspaceSummaryLimit+(4<<10))
	decoder := json.NewDecoder(r.Body)
	decoder.DisallowUnknownFields()
	err := decoder.Decode(dst)
	if err == nil {
		var extra json.RawMessage
		err = decoder.Decode(&extra)
		if errors.Is(err, io.EOF) {
			return nil
		}
	}
	var limit *http.MaxBytesError
	if errors.As(err, &limit) {
		return fail("PAYLOAD_TOO_LARGE", 413)
	}
	return fail("VALIDATION_ERROR", 422)
}

func validateWorkspaceJSON(payload, summary json.RawMessage) error {
	if len(payload) > workspacePayloadLimit || len(summary) > workspaceSummaryLimit {
		return fail("PAYLOAD_TOO_LARGE", 413)
	}
	if !utf8.Valid(payload) || !utf8.Valid(summary) || !bytes.HasPrefix(bytes.TrimSpace(payload), []byte("{")) || !bytes.HasPrefix(bytes.TrimSpace(summary), []byte("{")) {
		return fail("VALIDATION_ERROR", 422)
	}
	return nil
}

func (a *App) registerTaskWorkspaces() {
	a.Mux.HandleFunc("POST /api/core/v1/service-task-workspaces/{module_id}/{application_id}/{brand_id}/tasks", a.createTaskWorkspace)
	a.Mux.HandleFunc("GET /api/core/v1/service-task-workspaces/{module_id}/{application_id}/{brand_id}/tasks", a.listTaskWorkspaces)
	a.Mux.HandleFunc("GET /api/core/v1/service-task-workspaces/{module_id}/{application_id}/{brand_id}/tasks/{task_id}", a.readTaskWorkspace)
	a.Mux.HandleFunc("PUT /api/core/v1/service-task-workspaces/{module_id}/{application_id}/{brand_id}/tasks/{task_id}", a.replaceTaskWorkspace)
	a.registerWorkspaceFiles()
	a.registerWorkspaceExecutions()
	a.Mux.HandleFunc("GET /api/core/v1/service-task-workspaces/{module_id}/{application_id}/{brand_id}/tasks/{task_id}/report-rules", a.denyRetiredReportRules)
}

// A workspace key is stable across re-enrolment. The current scope cannot
// read a previous shop's drafts, including by replaying an owner key.
func (s workspaceScope) requiresShop() bool {
	return s.module == "P4" && registeredPilotPair(s.brand, s.app)
}

func (a *App) workspaceMatchesShop(s workspaceScope, row serviceTaskWorkspace, owner string) bool {
	return !s.requiresShop() || row.EmployeeID == owner &&
		row.TaskKey == s.key("task", row.TaskID) && row.EmployeeScope == s.key("employee", owner) &&
		row.OwnerKey == s.key("request", owner, row.IdempotencyKey) &&
		a.registeredPilotMatches(row.Summary, row.Payload, s, row.TaskID, owner)
}

func (a *App) createTaskWorkspace(w http.ResponseWriter, r *http.Request) {
	scope, ok := a.authorizedWorkspace(w, r)
	if !ok {
		return
	}
	var in createWorkspaceRequest
	if err := decodeWorkspace(w, r, &in); err != nil {
		a.error(w, err)
		return
	}
	if !validID(in.TaskID) || !validID(in.EmployeeID) || !validWorkspaceIdempotencyKey(in.IdempotencyKey) || !validSHA256(in.RequestSHA256) {
		a.error(w, fail("VALIDATION_ERROR", 422))
		return
	}
	if err := validateWorkspaceJSON(in.Payload, in.Summary); err != nil {
		a.error(w, err)
		return
	}
	row := serviceTaskWorkspace{
		TaskKey: scope.key("task", in.TaskID), OwnerKey: scope.key("request", in.EmployeeID, in.IdempotencyKey),
		EmployeeScope: scope.key("employee", in.EmployeeID), CreationNonce: newID(), TaskID: in.TaskID,
		EmployeeID: in.EmployeeID, IdempotencyKey: in.IdempotencyKey, RequestSHA256: in.RequestSHA256,
		Revision: 1, Payload: workspaceJSON(in.Payload), Summary: workspaceJSON(in.Summary),
	}
	var stored serviceTaskWorkspace
	ctx, cancel := context.WithTimeout(r.Context(), uploadDBTimeout)
	defer cancel()
	err := coreTransaction(a.DB.WithContext(ctx), func(tx *gorm.DB) error {
		if err := scope.authorize(tx, in.EmployeeID, "execute"); err != nil {
			return err
		}
		if err := a.checkReleasedWorkspaceCreate(tx, scope, in); err != nil {
			return err
		}
		if scope.requiresShop() && a.registeredPilot(scope.brand, scope.app) == nil {
			return fail("BUSINESS_FUNCTION_NOT_RELEASED", 503)
		}
		// Keep the binding/workspace lock order consistent with replacement. A
		// concurrent owner-key winner is rechecked without mutating its record.
		err := tx.Take(&stored, "owner_key = ?", row.OwnerKey).Error
		if err == nil {
			if !a.workspaceMatchesShop(scope, stored, in.EmployeeID) {
				return fail("PERMISSION_DENIED", 403)
			}
			if stored.RequestSHA256 != in.RequestSHA256 {
				return fail("TASK_WORKSPACE_IDEMPOTENCY_CONFLICT", 409)
			}
			return scope.checkBinding(tx, stored, true)
		}
		if !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}
		if err := scope.checkBinding(tx, row, true); err != nil {
			return err
		}
		if err := tx.Clauses(clause.OnConflict{DoNothing: true}).Create(&row).Error; err != nil {
			return err
		}
		err = tx.Take(&stored, "owner_key = ?", row.OwnerKey).Error
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return fail("TASK_WORKSPACE_ID_CONFLICT", 409)
		}
		if err != nil {
			return err
		}
		if !a.workspaceMatchesShop(scope, stored, in.EmployeeID) {
			return fail("PERMISSION_DENIED", 403)
		}
		if stored.RequestSHA256 != in.RequestSHA256 {
			return fail("TASK_WORKSPACE_IDEMPOTENCY_CONFLICT", 409)
		}
		if err := scope.checkBinding(tx, stored, false); err != nil {
			return err
		}
		if row.CreationNonce == stored.CreationNonce {
			return trackWorkspace(tx, a.Config, scope, stored, true)
		}
		return nil
	})
	if err != nil {
		a.error(w, err)
		return
	}
	status := http.StatusOK
	if stored.CreationNonce == row.CreationNonce {
		status = http.StatusCreated
	}
	a.respond(w, Result{Status: status, Body: stored.envelope(true)})
}

func workspaceListQuery(raw string) (employee, idem string, cursor int64, err error) {
	q, parseErr := url.ParseQuery(raw)
	if parseErr != nil {
		return "", "", 0, fail("VALIDATION_ERROR", 422)
	}
	for key, values := range q {
		if (key != "employee_id" && key != "idempotency_key" && key != "cursor") || len(values) != 1 || values[0] == "" {
			return "", "", 0, fail("VALIDATION_ERROR", 422)
		}
	}
	employee, idem = q.Get("employee_id"), q.Get("idempotency_key")
	if !validID(employee) || (idem != "" && !validWorkspaceIdempotencyKey(idem)) {
		return "", "", 0, fail("VALIDATION_ERROR", 422)
	}
	if value := q.Get("cursor"); value != "" {
		cursor, err = strconv.ParseInt(value, 10, 64)
		if err != nil || cursor < 0 || strconv.FormatInt(cursor, 10) != value {
			return "", "", 0, fail("VALIDATION_ERROR", 422)
		}
	}
	return employee, idem, cursor, nil
}

func (a *App) listTaskWorkspaces(w http.ResponseWriter, r *http.Request) {
	scope, ok := a.authorizedWorkspace(w, r)
	if !ok {
		return
	}
	employee, idem, cursor, err := workspaceListQuery(r.URL.RawQuery)
	if err != nil {
		a.error(w, err)
		return
	}
	var rows []serviceTaskWorkspace
	var records map[string]WorkspaceRetentionRecord
	var next *string
	ctx, cancel := context.WithTimeout(r.Context(), uploadDBTimeout)
	defer cancel()
	err = coreTransaction(a.DB.WithContext(ctx), func(tx *gorm.DB) error {
		if err := scope.authorize(tx, employee, "view"); err != nil {
			return err
		}
		columns := []string{"sequence_id", "task_key", "task_id", "employee_id", "idempotency_key", "request_sha256", "revision", "summary"}
		if scope.requiresShop() {
			if a.registeredPilot(scope.brand, scope.app) == nil {
				return fail("PERMISSION_DENIED", 403)
			}
			columns = append(columns, "employee_scope", "owner_key", "payload")
		}
		query := tx.Model(&serviceTaskWorkspace{}).Select(columns).
			Where("employee_scope = ?", scope.key("employee", employee))
		if idem != "" {
			query = query.Where("owner_key = ?", scope.key("request", employee, idem))
		}
		if cursor != 0 {
			query = query.Where("sequence_id < ?", cursor)
		}
		query = query.Order("sequence_id DESC").Limit(workspacePageSize + 1)
		if !scope.requiresShop() {
			if err := query.Find(&rows).Error; err != nil {
				return err
			}
			records, err = workspaceRetention(tx, rows)
			return err
		}
		// Check summary and payload together, retaining only summaries. Advance
		// the cursor across filtered rows as well so a sparse page cannot stall.
		stream, err := query.Rows()
		if err != nil {
			return err
		}
		defer stream.Close()
		visible := map[string]bool{}
		var last int64
		for i := 0; stream.Next(); i++ {
			if i == workspacePageSize {
				value := strconv.FormatInt(last, 10)
				next = &value
				break
			}
			var row serviceTaskWorkspace
			if err := tx.ScanRows(stream, &row); err != nil {
				return err
			}
			last = row.SequenceID
			visible[row.TaskKey] = a.workspaceMatchesShop(scope, row, employee)
			row.Payload = ""
			rows = append(rows, row)
		}
		if err := stream.Err(); err != nil {
			return err
		}
		if err := stream.Close(); err != nil {
			return err
		}
		records, err = workspaceRetention(tx, rows)
		if err != nil {
			return err
		}
		filtered := rows[:0]
		for _, row := range rows {
			if visible[row.TaskKey] || a.prunedShopMatches(scope, row, employee, records[row.TaskKey]) {
				filtered = append(filtered, row)
			}
		}
		rows = filtered
		return nil
	})
	if err != nil {
		a.error(w, err)
		return
	}
	if len(rows) > workspacePageSize {
		rows = rows[:workspacePageSize]
		value := strconv.FormatInt(rows[len(rows)-1].SequenceID, 10)
		next = &value
	}
	items := make([]workspaceEnvelope, 0, len(rows))
	for _, row := range rows {
		item := row.envelope(false)
		item.RetentionState, item.DetailPrunedAt = records[row.TaskKey].RetentionState, records[row.TaskKey].DetailPrunedAt
		items = append(items, item)
	}
	a.respond(w, map[string]any{"items": items, "next_cursor": next})
}

func findWorkspace(db *gorm.DB, s workspaceScope, task string) (serviceTaskWorkspace, error) {
	var row serviceTaskWorkspace
	err := db.Take(&row, "task_key = ?", s.key("task", task)).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return row, fail("TASK_WORKSPACE_NOT_FOUND", 404)
	}
	return row, err
}

func (a *App) checkWorkspaceOwnerForBinding(tx *gorm.DB, binding serviceTaskBinding) error {
	key := taskWorkspaceScopeKey{binding.ModuleID, binding.ApplicationID, binding.BrandID}
	grant, configured := a.taskWorkspaceGrants[key]
	if !configured {
		return nil
	}
	scope := workspaceScope{service: binding.ServiceID, module: binding.ModuleID, app: binding.ApplicationID, brand: binding.BrandID, report: grant.report, generic: grant.generic}
	if installed, err := retentionInstalled(tx); err != nil {
		return err
	} else if installed {
		var rec WorkspaceRetentionRecord
		if err := lock(tx).Where("task_key = ?", scope.key("task", binding.TaskID)).Find(&rec).Error; err != nil {
			return err
		}
		if rec.RetentionState != "" && rec.RetentionState != WorkspaceRetentionActive {
			return fail("TASK_BINDING_CONFLICT", 409)
		}
	}
	var owner serviceTaskWorkspace
	err := tx.Select("employee_id").Take(&owner, "task_key = ?", scope.key("task", binding.TaskID)).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil
	}
	if err != nil {
		return err
	}
	if owner.EmployeeID != binding.EmployeeID || binding.Report != grant.report {
		return fail("TASK_BINDING_CONFLICT", 409)
	}
	return nil
}

func (a *App) readTaskWorkspace(w http.ResponseWriter, r *http.Request) {
	scope, ok := a.authorizedWorkspace(w, r)
	if !ok {
		return
	}
	task := r.PathValue("task_id")
	if !validID(task) {
		a.error(w, fail("VALIDATION_ERROR", 422))
		return
	}
	var row serviceTaskWorkspace
	var rec WorkspaceRetentionRecord
	ctx, cancel := context.WithTimeout(r.Context(), uploadDBTimeout)
	defer cancel()
	err := coreTransaction(a.DB.WithContext(ctx), func(tx *gorm.DB) error {
		var err error
		row, err = findWorkspace(tx, scope, task)
		if err != nil {
			return err
		}
		if err := scope.authorize(tx, row.EmployeeID, "view"); err != nil {
			return err
		}
		records, err := workspaceRetention(tx, []serviceTaskWorkspace{row})
		if err != nil {
			return err
		}
		rec = records[row.TaskKey]
		if !a.workspaceMatchesShop(scope, row, row.EmployeeID) && !a.prunedShopMatches(scope, row, row.EmployeeID, rec) {
			return fail("PERMISSION_DENIED", 403)
		}
		return scope.checkBinding(tx, row, false)
	})
	if err != nil {
		a.error(w, err)
		return
	}
	item := row.envelope(true)
	item.RetentionState, item.DetailPrunedAt = rec.RetentionState, rec.DetailPrunedAt
	a.respond(w, item)
}

func (a *App) replaceTaskWorkspace(w http.ResponseWriter, r *http.Request) {
	scope, ok := a.authorizedWorkspace(w, r)
	if !ok {
		return
	}
	task := r.PathValue("task_id")
	var in replaceWorkspaceRequest
	if err := decodeWorkspace(w, r, &in); err != nil {
		a.error(w, err)
		return
	}
	if !validID(task) || in.ExpectedRevision < 1 {
		a.error(w, fail("VALIDATION_ERROR", 422))
		return
	}
	if err := validateWorkspaceJSON(in.Payload, in.Summary); err != nil {
		a.error(w, err)
		return
	}
	var row serviceTaskWorkspace
	ctx, cancel := context.WithTimeout(r.Context(), uploadDBTimeout)
	defer cancel()
	err := coreTransaction(a.DB.WithContext(ctx), func(tx *gorm.DB) error {
		var err error
		workspaceDB := tx
		if a.releasedReviewScope(scope.brand, scope.app) {
			workspaceDB = lock(tx)
		}
		row, err = findWorkspace(workspaceDB, scope, task)
		if err != nil {
			return err
		}
		if err = scope.authorize(tx, row.EmployeeID, "execute"); err != nil {
			return err
		}
		if err = scope.checkBinding(tx, row, true); err != nil {
			return err
		}
		records, err := workspaceRetention(tx, []serviceTaskWorkspace{row})
		if err != nil {
			return err
		}
		if rec, ok := records[row.TaskKey]; ok {
			if scope.requiresShop() && !a.prunedShopMatches(scope, row, row.EmployeeID, rec) {
				return fail("PERMISSION_DENIED", 403)
			}
			return fail("TASK_WORKSPACE_RETENTION_PRUNED", 409)
		}
		if err = a.checkReleasedWorkspaceReplace(tx, scope, row, in); err != nil {
			return err
		}
		if scope.requiresShop() && a.registeredPilot(scope.brand, scope.app) == nil {
			return fail("BUSINESS_FUNCTION_NOT_RELEASED", 503)
		}
		result := tx.Model(&serviceTaskWorkspace{}).Where("sequence_id = ? AND revision = ?", row.SequenceID, in.ExpectedRevision).
			Updates(map[string]any{"revision": gorm.Expr("revision + 1"), "payload": string(in.Payload), "summary": string(in.Summary)})
		if result.Error != nil {
			return result.Error
		}
		if result.RowsAffected != 1 {
			return fail("TASK_WORKSPACE_REVISION_CONFLICT", 409)
		}
		row.Revision, row.Payload, row.Summary = in.ExpectedRevision+1, workspaceJSON(in.Payload), workspaceJSON(in.Summary)
		return trackWorkspace(tx, a.Config, scope, row, false)
	})
	if err != nil {
		a.error(w, err)
		return
	}
	a.respond(w, row.envelope(true))
}
