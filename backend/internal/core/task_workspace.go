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

type workspaceScope struct {
	service string
	module  string
	app     string
	brand   string
	report  string
}

func (s workspaceScope) key(kind string, parts ...string) string {
	return digest(append([]string{s.service, s.module, s.app, s.brand, kind}, parts...))
}

func (s workspaceScope) authorize(db *gorm.DB, employee, action string) error {
	p := Principal{Kind: "employee", EmployeeID: employee}
	if s.app == tbChannelWeeklyApp && action != "view" {
		for _, required := range []string{"view", "dictionary.read"} {
			if err := authorizeAccess(db, p, s.brand, s.module, s.app, required, false); err != nil {
				return err
			}
		}
	}
	return authorize(db, p, s.brand, s.module, s.app, action)
}

func (s workspaceScope) checkBinding(db *gorm.DB, row serviceTaskWorkspace, write bool) error {
	if write {
		db = lock(db)
	}
	var binding serviceTaskBinding
	err := db.Take(&binding, "id = ?", bindingID(s.service, row.TaskID)).Error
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
	if !authorized {
		a.error(w, fail("PERMISSION_DENIED", 403))
		return scope, false
	}
	scope = workspaceScope{service.ServiceID, requested.module, requested.application, requested.brand, a.taskWorkspaceGrants[requested].report}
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
	a.Mux.HandleFunc("GET /api/core/v1/service-task-workspaces/{module_id}/{application_id}/{brand_id}/tasks/{task_id}/report-rules", a.readBioreReportRules)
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
		if err := scope.checkChannelRuleCreate(tx, row); err != nil {
			return err
		}
		if err := a.checkReleasedWorkspaceCreate(tx, scope, in); err != nil {
			return err
		}
		// Keep the binding/workspace lock order consistent with replacement. A
		// concurrent owner-key winner is rechecked without mutating its record.
		err := tx.Take(&stored, "owner_key = ?", row.OwnerKey).Error
		if err == nil {
			if !scope.sameWorkspaceRequest(stored, in) {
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
		if !scope.sameWorkspaceRequest(stored, in) {
			return fail("TASK_WORKSPACE_IDEMPOTENCY_CONFLICT", 409)
		}
		if err := scope.checkBinding(tx, stored, false); err != nil {
			return err
		}
		if scope.app == tbChannelWeeklyApp && stored.CreationNonce == row.CreationNonce {
			return scope.auditChannelWeeklyChange(tx, stored)
		}
		if scope.bioreDaily() && stored.CreationNonce == row.CreationNonce {
			_, err := pinBioreReportRules(tx, stored.TaskKey, false)
			return err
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
	ctx, cancel := context.WithTimeout(r.Context(), uploadDBTimeout)
	defer cancel()
	err = coreTransaction(a.DB.WithContext(ctx), func(tx *gorm.DB) error {
		if err := scope.authorize(tx, employee, "view"); err != nil {
			return err
		}
		query := tx.Select("sequence_id", "task_id", "employee_id", "idempotency_key", "request_sha256", "revision", "summary").
			Where("employee_scope = ?", scope.key("employee", employee))
		if idem != "" {
			query = query.Where("owner_key = ?", scope.key("request", employee, idem))
		}
		if cursor != 0 {
			query = query.Where("sequence_id < ?", cursor)
		}
		return query.Order("sequence_id DESC").Limit(workspacePageSize + 1).Find(&rows).Error
	})
	if err != nil {
		a.error(w, err)
		return
	}
	var next *string
	if len(rows) > workspacePageSize {
		rows = rows[:workspacePageSize]
		value := strconv.FormatInt(rows[len(rows)-1].SequenceID, 10)
		next = &value
	}
	items := make([]workspaceEnvelope, 0, len(rows))
	for _, row := range rows {
		items = append(items, row.envelope(false))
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
	scope := workspaceScope{binding.ServiceID, binding.ModuleID, binding.ApplicationID, binding.BrandID, grant.report}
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
	ctx, cancel := context.WithTimeout(r.Context(), uploadDBTimeout)
	defer cancel()
	err := coreTransaction(a.DB.WithContext(ctx), func(tx *gorm.DB) error {
		sharedRule := scope.channelRule(task)
		if sharedRule {
			if err := scope.checkChannelRuleRead(tx); err != nil {
				return err
			}
		}
		var err error
		row, err = findWorkspace(tx, scope, task)
		if err != nil {
			return err
		}
		if sharedRule {
			if _, valid := channelRuleVersion(row); !valid {
				return fail("DEPENDENCY_UNAVAILABLE", 503)
			}
		} else if err := scope.authorize(tx, row.EmployeeID, "view"); err != nil {
			return err
		}
		return scope.checkBinding(tx, row, false)
	})
	if err != nil {
		a.error(w, err)
		return
	}
	a.respond(w, row.envelope(true))
}

func (a *App) replaceTaskWorkspace(w http.ResponseWriter, r *http.Request) {
	scope, ok := a.authorizedWorkspace(w, r)
	if !ok {
		return
	}
	task := r.PathValue("task_id")
	if scope.channelRule(task) {
		a.error(w, fail("PERMISSION_DENIED", 403))
		return
	}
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
		if err = a.checkReleasedWorkspaceReplace(tx, scope, row, in); err != nil {
			return err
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
		return scope.auditChannelWeeklyChange(tx, row)
	})
	if err != nil {
		a.error(w, err)
		return
	}
	a.respond(w, row.envelope(true))
}
