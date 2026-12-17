package core

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"time"

	"gorm.io/gorm"
)

// A service executes an already owned task. It neither enrolls a resource nor
// acquires browser authority; algorithms and archive writes remain in Functions.
type workspaceExecutionCreate struct {
	ExpectedRevision int64      `json:"expected_revision"`
	DueAt            *time.Time `json:"due_at,omitempty"`
}
type workspaceExecutionReport struct {
	ExecutionID      string `json:"execution_id"`
	ExpectedRevision int64  `json:"expected_revision"`
	LeaseID          string `json:"lease_id"`
	Fence            int64  `json:"fencing_token"`
	Status           string `json:"status"`
	ResultRef        string `json:"result_ref,omitempty"`
	ErrorCode        string `json:"error_code,omitempty"`
}

func (a *App) registerWorkspaceExecutions() {
	a.Mux.HandleFunc("POST /api/core/v1/service-task-workspaces/{module_id}/{application_id}/{brand_id}/tasks/{task_id}/execution", a.createWorkspaceExecution)
	a.Mux.HandleFunc("GET /api/core/v1/service-task-workspaces/{module_id}/{application_id}/{brand_id}/tasks/{task_id}/execution", a.readWorkspaceExecution)
	a.Mux.HandleFunc("POST /api/core/v1/service-task-workspaces/{module_id}/{application_id}/{brand_id}/execution-claims", a.claimWorkspaceExecution)
	a.Mux.HandleFunc("POST /api/core/v1/service-task-workspaces/{module_id}/{application_id}/{brand_id}/tasks/{task_id}/execution/reports", a.reportWorkspaceExecution)
}

func (a *App) workspaceExecutionCall(w http.ResponseWriter, r *http.Request, op func(*gorm.DB, workspaceScope) (any, error)) {
	s, ok := a.authorizedWorkspace(w, r)
	if !ok {
		return
	}
	if s.module != "P4" || s.app != columbiaSITApplication || !a.registeredPilotScope(s.brand, s.app) || !a.ReviewSchedulesAvailable() {
		a.error(w, fail("BUSINESS_FUNCTION_NOT_RELEASED", 503))
		return
	}
	if r.URL.RawQuery != "" {
		a.error(w, fail("VALIDATION_ERROR", 422))
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 4096)
	ctx, cancel := context.WithTimeout(r.Context(), uploadDBTimeout)
	defer cancel()
	var out any
	err := coreTransaction(a.DB.WithContext(ctx), func(tx *gorm.DB) error { var err error; out, err = op(tx, s); return err })
	if err != nil {
		a.error(w, err)
		return
	}
	a.respond(w, out)
}

func (a *App) serviceExecutionWorkspace(db *gorm.DB, s workspaceScope, task string) (serviceTaskWorkspace, serviceTaskBinding, error) {
	var binding serviceTaskBinding
	if !validID(task) {
		return serviceTaskWorkspace{}, binding, fail("VALIDATION_ERROR", 422)
	}
	row, err := findWorkspace(lock(db), s, task)
	if err != nil {
		return row, binding, err
	}
	if !a.registeredPilotScope(s.brand, s.app) || row.TaskID != task || row.EmployeeScope != s.key("employee", row.EmployeeID) || row.OwnerKey != s.key("request", row.EmployeeID, row.IdempotencyKey) || !registeredPilotMatches(row.Summary, row.Payload, s, task, row.EmployeeID) || !registeredPilotOriginal(db, s, row) {
		return row, binding, fail("PERMISSION_DENIED", 403)
	}
	var facts reviewCollectionPublic
	if err := json.Unmarshal([]byte(row.Summary), &facts); err != nil || !contains([]string{"fixed-price", "legacy", "fixed-price-custom", "membership", "direct"}, facts.Identity.Operation) {
		return row, binding, fail("PERMISSION_DENIED", 403)
	}
	for _, action := range []string{"execute", "file.upload"} {
		if err := s.authorize(db, row.EmployeeID, action); err != nil {
			return row, binding, err
		}
	}
	binding, err = readActiveReviewBinding(db, s.service, SharedTaskScope{ModuleID: s.module, BrandID: s.brand, ApplicationID: s.app, TaskID: task})
	if err != nil {
		return row, binding, err
	}
	if binding.EmployeeID != row.EmployeeID || binding.Report != "" {
		return row, binding, fail("PERMISSION_DENIED", 403)
	}
	return row, binding, nil
}

func workspaceExecutionPrincipal(s workspaceScope) Principal {
	return Principal{Kind: "service", Subject: s.service, SourceApplication: "ops-p4-review"}
}

func workspaceExecutionView(ex Execution, row serviceTaskWorkspace) map[string]any {
	out := armReceipt(ex)
	out["workspace_revision"] = row.Revision
	out["lease_id"], out["fencing_token"], out["lease_expires_at"] = nullable(ex.LeaseID), ex.Fence, ex.LeaseExpiresAt
	out["result_ref"], out["error_code"] = nullable(ex.ResultRef), nullable(ex.ErrorCode)
	return out
}

func workspaceServerExecution(ex Execution) bool {
	_, tool := registeredPilotShop(ex.BrandID, mapString(ex.Envelope, "application_id"))
	return tool == "columbia" && ex.SourceApplication == "ops-p4-review" && ex.Kind == "SERVER_WORKER" && ex.ResourceID == "" && ex.ClosureState == ""
}

func readWorkspaceServerExecution(db *gorm.DB, binding serviceTaskBinding) (Execution, error) {
	var ex Execution
	if err := authorizationLookup(db.Take(&ex, "id = ?", binding.ExecutionID).Error, "RESOURCE_NOT_FOUND", 404); err != nil {
		return ex, err
	}
	if !workspaceServerExecution(ex) || !binding.matchesExecution(ex) {
		return ex, fail("PERMISSION_DENIED", 403)
	}
	return ex, nil
}

func verifyWorkspaceServiceResult(db *gorm.DB, s workspaceScope, row serviceTaskWorkspace, binding serviceTaskBinding, resultRef string) error {
	item := projectReviewCollection(row, s, &binding)
	if err := verifyReviewArchive(db, s, &item); err != nil {
		return err
	}
	invalid := fail("SERVICE_RESULT_NOT_VERIFIED", 409)
	if item.ReviewResult == nil || item.FileArchive == nil || item.FileArchive.State != "VERIFIED" || len(item.FileArchive.Output.Files) != 1 || item.FileArchive.Output.Files[0].FileID != resultRef {
		return invalid
	}
	var doc struct {
		Archive struct {
			Output struct {
				State string
				Files []struct {
					FileID      string `json:"file_id"`
					OperationID string `json:"operation_id"`
					SHA256      string `json:"sha256"`
					Name        string `json:"name"`
					Size        int64  `json:"size"`
				}
			}
		} `json:"archive"`
	}
	if json.Unmarshal([]byte(row.Payload), &doc) != nil || doc.Archive.Output.State != "VERIFIED" || len(doc.Archive.Output.Files) != 1 {
		return invalid
	}
	f := doc.Archive.Output.Files[0]
	if f.FileID != resultRef || !validID(f.OperationID) || f.Size <= 0 || f.SHA256 != item.FileArchive.Output.Files[0].SHA256 {
		return invalid
	}
	access := serviceArchiveAccess{scope: binding.SharedTaskScope, principal: Principal{Kind: "service", Subject: s.service, EmployeeID: row.EmployeeID}, receiptScope: serviceArchiveScope}
	receipt, err := lookupServiceArchive(db, access, f.OperationID)
	if err != nil {
		return err
	}
	if receipt == nil || receipt.Scope != binding.SharedTaskScope || receipt.Role != "result" || receipt.FileID != f.FileID || receipt.Filename != f.Name || receipt.Size != f.Size || receipt.SHA256 != f.SHA256 {
		return invalid
	}
	var file FileRecord
	if err := db.Take(&file, "id = ?", resultRef).Error; err != nil {
		return err
	}
	if file.Size != f.Size {
		return invalid
	}
	return nil
}

func (a *App) createWorkspaceExecution(w http.ResponseWriter, r *http.Request) {
	a.workspaceExecutionCall(w, r, func(tx *gorm.DB, s workspaceScope) (any, error) {
		var b workspaceExecutionCreate
		if err := decode(r, &b); err != nil {
			return nil, err
		}
		if b.ExpectedRevision < 1 {
			return nil, fail("VALIDATION_ERROR", 422)
		}
		row, binding, err := a.serviceExecutionWorkspace(tx, s, r.PathValue("task_id"))
		if err != nil {
			return nil, err
		}
		p := workspaceExecutionPrincipal(s)
		p.EmployeeID = row.EmployeeID
		out, err := idem(tx, p, r.Header.Get("Idempotency-Key"), s.key("service-execution.create", row.TaskID), b, func() (any, error) {
			if binding.ExecutionID != "" {
				return nil, fail("TASK_BINDING_CONFLICT", 409)
			}
			var facts reviewCollectionPublic
			if json.Unmarshal([]byte(row.Summary), &facts) != nil || facts.ReviewResult == nil || facts.ReviewResult.Complete {
				return nil, fail("TASK_ALREADY_COMPUTED", 409)
			}
			due := now()
			state := "QUEUED"
			if b.DueAt != nil {
				due = b.DueAt.UTC()
				if !due.After(now()) || !binding.ExpiresAt.After(due) {
					return nil, fail("REVIEW_SCHEDULE_OUTSIDE_BINDING", 422)
				}
				state = "SCHEDULED"
			}
			reservedDue, err := releasedScheduleDue([]byte(row.Summary))
			if err != nil {
				return nil, err
			}
			if reservedDue != nil && (b.DueAt == nil || !reservedDue.Equal(*b.DueAt)) {
				return nil, fail("TASK_ALREADY_SCHEDULED", 409)
			}
			expires := earliestReviewSessionTime(due.Add(reviewSessionExecutionTTL), *binding.ExpiresAt)
			envelope := map[string]any{"protocol_version": "1.1-draft.1", "message_type": "EXECUTION_REQUEST", "source_application": "ops-p4-review", "task_id": row.TaskID, "task_type": "review", "brand_id": s.brand, "application_id": s.app, "target_account_ref": digest([]string{s.brand, facts.Identity.ShopID}), "execution_target": "SERVER_WORKER", "payload_schema_version": "1.0.0", "payload_ref": row.TaskID, "issued_at": now().UTC().Format(time.RFC3339Nano), "expires_at": expires.UTC().Format(time.RFC3339Nano), "idempotency_key": r.Header.Get("Idempotency-Key"), "required_runtime_capabilities": []any{"review"}, "required_worker_version": "1.0.0"}
			if _, err := parseEnvelope(envelope, "EXECUTION_REQUEST"); err != nil {
				return nil, err
			}
			reserved := tx.Model(&serviceTaskWorkspace{}).Where("sequence_id = ? AND revision = ?", row.SequenceID, b.ExpectedRevision).Update("revision", gorm.Expr("revision + 1"))
			if reserved.Error != nil {
				return nil, reserved.Error
			}
			if reserved.RowsAffected != 1 {
				return nil, fail("TASK_WORKSPACE_REVISION_CONFLICT", 409)
			}
			row.Revision = b.ExpectedRevision + 1
			ex := Execution{ID: newID(), SourceApplication: "ops-p4-review", EmployeeID: row.EmployeeID, BrandID: s.brand, AccountRef: mapString(envelope, "target_account_ref"), Kind: "SERVER_WORKER", Envelope: envelope, State: state, Revision: 1, ExpiresAt: expires, CreatedAt: now()}
			if err := a.linkReviewExecution(tx, ex); err != nil {
				return nil, err
			}
			if err := tx.Create(&ex).Error; err != nil {
				return nil, err
			}
			out := workspaceExecutionView(ex, row)
			var details map[string]any
			if b.DueAt != nil {
				plan := reviewSchedule{ID: newID(), EmployeeID: row.EmployeeID, TaskID: row.TaskID, BrandID: s.brand, ApplicationID: s.app, BindingRevision: binding.Revision, DueAt: due, Status: "SCHEDULED", ExecutionID: ex.ID, RequestHash: digest(b)}
				if err := tx.Create(&plan).Error; err != nil {
					return nil, err
				}
				if err := a.queueReviewAdvance(tx, plan); err != nil {
					return nil, err
				}
				out["schedule_id"] = plan.ID
				details = scheduleAuditFields(plan)
			}
			if err := auditExecution(tx, p, "automation.execution.submit", ex, "success", details); err != nil {
				return nil, err
			}
			return out, nil
		})
		return Result{Status: 202, Headers: map[string]string{"Cache-Control": "no-store"}, Body: out}, err
	})
}

func (a *App) readWorkspaceExecution(w http.ResponseWriter, r *http.Request) {
	a.workspaceExecutionCall(w, r, func(tx *gorm.DB, s workspaceScope) (any, error) {
		row, binding, err := a.serviceExecutionWorkspace(tx, s, r.PathValue("task_id"))
		if err != nil {
			return nil, err
		}
		ex, err := readWorkspaceServerExecution(tx, binding)
		if err != nil {
			return nil, err
		}
		out := workspaceExecutionView(ex, row)
		var plan reviewSchedule
		if err := tx.Take(&plan, "execution_id = ? AND task_id = ?", ex.ID, row.TaskID).Error; err == nil {
			out["schedule_id"] = plan.ID
		} else if !errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, err
		}
		return Result{Headers: map[string]string{"Cache-Control": "no-store"}, Body: out}, nil
	})
}

func (a *App) claimWorkspaceExecution(w http.ResponseWriter, r *http.Request) {
	a.workspaceExecutionCall(w, r, func(tx *gorm.DB, s workspaceScope) (any, error) {
		var empty struct{}
		if err := decode(r, &empty); err != nil {
			return nil, err
		}
		key := r.Header.Get("Idempotency-Key")
		if !validID(key) {
			return nil, fail("IDEMPOTENCY_KEY_REQUIRED", 422)
		}
		p := workspaceExecutionPrincipal(s)
		scope := s.key("service-execution.claim")
		var record IdempotencyRecord
		err := tx.Take(&record, "key_hash = ?", digest([]any{p.Kind, p.Subject, scope, key})).Error
		var candidate Execution
		if errors.Is(err, gorm.ErrRecordNotFound) {
			var candidates []Execution
			err = tx.Model(&Execution{}).Select("executions.*").Joins("JOIN service_task_bindings b ON b.execution_id = executions.id").Where("b.service_id = ? AND b.module_id = ? AND b.application_id = ? AND b.brand_id = ? AND executions.state = ? AND executions.kind = ? AND executions.source_application = ? AND executions.resource_id = ? AND executions.expires_at > ?", s.service, s.module, s.app, s.brand, "QUEUED", "SERVER_WORKER", "ops-p4-review", "", now()).Order("executions.created_at,executions.id").Limit(100).Find(&candidates).Error
			if err != nil {
				return nil, err
			}
			for _, ex := range candidates {
				_, binding, e := a.serviceExecutionWorkspace(tx, s, mapString(ex.Envelope, "task_id"))
				if e != nil {
					var api *APIError
					if errors.As(e, &api) && (api.Status == 403 || api.Status == 404) {
						continue
					}
					return nil, e
				}
				if binding.ExecutionID == ex.ID && binding.matchesExecution(ex) && workspaceServerExecution(ex) {
					candidate = ex
					break
				}
			}
			if candidate.ID == "" {
				return map[string]any{"execution": nil}, nil
			} // Empty polls create no permanent idempotency row.
		} else if err != nil {
			return nil, err
		}
		out, err := idem(tx, p, key, scope, empty, func() (any, error) {
			var ex Execution
			if err := lock(tx).Take(&ex, "id = ?", candidate.ID).Error; err != nil {
				return nil, err
			}
			row, binding, err := a.serviceExecutionWorkspace(tx, s, mapString(ex.Envelope, "task_id"))
			if err != nil {
				return nil, err
			}
			if ex.State != "QUEUED" || !ex.ExpiresAt.After(now()) || binding.ExecutionID != ex.ID || !binding.matchesExecution(ex) || !workspaceServerExecution(ex) {
				return nil, fail("EXECUTION_CLAIM_CONFLICT", 409)
			}
			until := earliestReviewSessionTime(now().Add(time.Duration(a.Config.LeaseSeconds)*time.Second), ex.ExpiresAt)
			ex.LeaseID = newID()
			ex.Fence++
			ex.LeaseExpiresAt = &until
			ex.State = "RUNNING"
			ex.Revision++
			updated := tx.Model(&Execution{}).Where("id = ? AND revision = ? AND state = ?", ex.ID, ex.Revision-1, "QUEUED").Updates(map[string]any{"lease_id": ex.LeaseID, "fence": ex.Fence, "lease_expires_at": until, "state": ex.State, "revision": ex.Revision})
			if updated.Error != nil {
				return nil, updated.Error
			}
			if updated.RowsAffected != 1 {
				return nil, fail("EXECUTION_CLAIM_CONFLICT", 409)
			}
			p.EmployeeID = row.EmployeeID
			if err := auditExecution(tx, p, "automation.execution.claim", ex, "success", nil); err != nil {
				return nil, err
			}
			return map[string]any{"execution": workspaceExecutionView(ex, row)}, nil
		})
		if err != nil {
			return nil, err
		}
		// Replays must still satisfy current task ownership and employee grants.
		item, _ := out.(map[string]any)["execution"].(map[string]any)
		if item != nil {
			_, binding, err := a.serviceExecutionWorkspace(tx, s, mapString(item, "task_id"))
			if err != nil {
				return nil, err
			}
			if binding.ExecutionID != mapString(item, "execution_id") {
				return nil, fail("PERMISSION_DENIED", 403)
			}
		}
		return Result{Headers: map[string]string{"Cache-Control": "no-store"}, Body: out}, nil
	})
}

func (a *App) reportWorkspaceExecution(w http.ResponseWriter, r *http.Request) {
	a.workspaceExecutionCall(w, r, func(tx *gorm.DB, s workspaceScope) (any, error) {
		var b workspaceExecutionReport
		if err := decode(r, &b); err != nil {
			return nil, err
		}
		if !validID(b.ExecutionID) || b.ExpectedRevision < 1 || !validID(b.LeaseID) || b.Fence < 1 || !contains([]string{"EXECUTION_COMPLETED", "FAILED"}, b.Status) || b.Status == "EXECUTION_COMPLETED" && (!validID(b.ResultRef) || b.ErrorCode != "") || b.Status == "FAILED" && (!validID(b.ErrorCode) || b.ResultRef != "") {
			return nil, fail("VALIDATION_ERROR", 422)
		}
		row, binding, err := a.serviceExecutionWorkspace(tx, s, r.PathValue("task_id"))
		if err != nil {
			return nil, err
		}
		ex, err := readWorkspaceServerExecution(tx, binding)
		if err != nil {
			return nil, err
		}
		if b.ExecutionID != ex.ID {
			return nil, fail("RESOURCE_NOT_FOUND", 404)
		}
		p := workspaceExecutionPrincipal(s)
		p.EmployeeID = row.EmployeeID
		return idem(tx, p, r.Header.Get("Idempotency-Key"), s.key("service-execution.report", row.TaskID), b, func() (any, error) {
			if ex.State != "RUNNING" || ex.Revision != b.ExpectedRevision || ex.LeaseID != b.LeaseID || ex.Fence != b.Fence || ex.LeaseExpiresAt == nil || !ex.LeaseExpiresAt.After(now()) || !ex.ExpiresAt.After(now()) {
				return nil, fail("LEASE_EXPIRED_OR_CONFLICT", 409)
			}
			if b.Status == "EXECUTION_COMPLETED" {
				if err := verifyWorkspaceServiceResult(tx, s, row, binding, b.ResultRef); err != nil {
					return nil, err
				}
			}
			updated := tx.Model(&Execution{}).Where("id = ? AND revision = ? AND state = ? AND lease_id = ? AND fence = ?", ex.ID, b.ExpectedRevision, "RUNNING", b.LeaseID, b.Fence).Updates(map[string]any{"state": b.Status, "revision": gorm.Expr("revision + 1"), "result_ref": b.ResultRef, "error_code": b.ErrorCode})
			if updated.Error != nil {
				return nil, updated.Error
			}
			if updated.RowsAffected != 1 {
				return nil, fail("LEASE_EXPIRED_OR_CONFLICT", 409)
			}
			ex.State = b.Status
			ex.Revision++
			ex.ResultRef = b.ResultRef
			ex.ErrorCode = b.ErrorCode
			if err := auditExecution(tx, p, "automation.execution.event", ex, "success", map[string]any{"state": ex.State}); err != nil {
				return nil, err
			}
			return workspaceExecutionView(ex, row), nil
		})
	})
}

// Run in the existing schedule pass, not a new worker or queue. An interrupted
// real computation becomes UNKNOWN; it is never automatically run a second time.
func (a *App) expireWorkspaceExecutions(db *gorm.DB) error {
	var rows []Execution
	if err := db.Where("source_application = ? AND resource_id = ? AND ((kind = ? AND brand_id = ?) OR (kind = ? AND brand_id IN ?))", "ops-p4-review", "", "SERVER_WORKER", columbiaSITBrand, browserReviewKind, []string{anfToolkitBrand, hcoToolkitBrand}).Where("(state = ? AND lease_expires_at <= ?) OR (state = ? AND expires_at <= ?)", "RUNNING", now(), "QUEUED", now()).Order("id").Limit(100).Find(&rows).Error; err != nil {
		return err
	}
	for _, ex := range rows {
		if !workspaceServerExecution(ex) && ex.Kind != browserReviewKind {
			continue
		}
		state, code := "OUTCOME_UNKNOWN", "LEASE_EXPIRED"
		if ex.Kind == browserReviewKind {
			state = "FAILED"
		}
		if ex.State == "QUEUED" {
			state, code = "EXPIRED", "EXECUTION_EXPIRED"
		}
		if err := coreTransaction(db, func(tx *gorm.DB) error {
			updated := tx.Model(&Execution{}).Where("id = ? AND revision = ? AND state = ?", ex.ID, ex.Revision, ex.State).Updates(map[string]any{"state": state, "error_code": code, "revision": gorm.Expr("revision + 1")})
			if updated.Error != nil || updated.RowsAffected == 0 {
				return updated.Error
			}
			if ex.Kind == browserReviewKind && ex.State == "RUNNING" {
				if err := syncBrowserStore(tx, &ex, state); err != nil {
					return err
				}
			}
			ex.Revision++
			ex.State, ex.ErrorCode = state, code
			return auditExecution(tx, Principal{Kind: "system", Subject: "ops-core"}, "automation.expiry", ex, "partial", map[string]any{"state": state, "reason_code": code})
		}); err != nil {
			return err
		}
	}
	return nil
}
