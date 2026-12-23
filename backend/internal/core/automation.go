package core

import (
	"bytes"
	_ "embed"
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/santhosh-tekuri/jsonschema/v6"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

//go:embed envelope.schema.json
var envelopeBytes []byte
var executionSchema = func() *jsonschema.Schema {
	var doc any
	if json.Unmarshal(envelopeBytes, &doc) != nil {
		panic("INVALID_ENVELOPE_SCHEMA")
	}
	c := jsonschema.NewCompiler()
	// The frozen schema's terminal negative lookahead means absolute end of input.
	// RE2 spells the same assertion as \z. Preserve the archived schema bytes.
	c.UseRegexpEngine(func(pattern string) (jsonschema.Regexp, error) {
		return regexp.Compile(strings.ReplaceAll(pattern, `(?![\s\S])`, `\z`))
	})
	c.AssertFormat()
	if e := c.AddResource("https://ops.invalid/envelope.json", doc); e != nil {
		panic("INVALID_ENVELOPE_SCHEMA")
	}
	s, e := c.Compile("https://ops.invalid/envelope.json")
	if e != nil {
		panic("INVALID_ENVELOPE_SCHEMA")
	}
	return s
}()

type Enrollment struct {
	Subject, EmployeeID, Kind, Version string
	Capabilities                       []string
}
type SyntheticRuntimePolicy struct{ Enrollments map[string]Enrollment }

func (s *SyntheticRuntimePolicy) Synthetic() bool { return true }
func (s *SyntheticRuntimePolicy) Enroll(p Principal, ref, kind string, caps []string, version string) bool {
	e, ok := s.Enrollments[ref]
	return ok && e.Subject == p.Subject && e.EmployeeID == p.EmployeeID && e.Kind == kind && e.Version == version && digest(e.Capabilities) == digest(caps)
}
func armTerminal(s string) bool {
	return contains([]string{"EXECUTION_COMPLETED", "FAILED", "CANCELLED", "EXPIRED"}, s)
}
func armReceipt(e Execution) map[string]any {
	return map[string]any{"execution_id": e.ID, "task_id": e.Envelope["task_id"], "source_application": e.SourceApplication, "dispatch_state": e.State, "revision": e.Revision}
}
func mapString(m map[string]any, k string) string { s, _ := m[k].(string); return s }
func mapInt(m map[string]any, k string) int64 {
	switch v := m[k].(type) {
	case float64:
		return int64(v)
	case int64:
		return v
	case json.Number:
		n, _ := v.Int64()
		return n
	}
	return 0
}
func nullable(s string) any {
	if s == "" {
		return nil
	}
	return s
}
func copyMap(m map[string]any) map[string]any {
	out := map[string]any{}
	for k, v := range m {
		out[k] = v
	}
	return out
}
func parseEnvelope(m map[string]any, stage string) (time.Time, error) {
	if mapString(m, "message_type") != stage || executionSchema.Validate(m) != nil {
		return time.Time{}, fail("SCHEMA_UNSUPPORTED", 422)
	}
	issued, e := time.Parse(time.RFC3339Nano, mapString(m, "issued_at"))
	if e != nil {
		return time.Time{}, fail("VALIDATION_ERROR", 422)
	}
	expires, e := time.Parse(time.RFC3339Nano, mapString(m, "expires_at"))
	if e != nil || !expires.After(issued) {
		return time.Time{}, fail("VALIDATION_ERROR", 422)
	}
	return expires, nil
}
func armReauthorize(tx *gorm.DB, e Execution) error {
	var app Application
	if err := authorizationLookup(tx.First(&app, "id = ?", mapString(e.Envelope, "application_id")).Error, "RESOURCE_NOT_FOUND", 404); err != nil {
		return err
	}
	if serviceModules[e.SourceApplication] != app.ModuleID {
		return fail("PERMISSION_DENIED", 403)
	}
	return authorize(tx, Principal{Subject: e.EmployeeID, Kind: "employee", EmployeeID: e.EmployeeID}, e.BrandID, app.ModuleID, app.ID, "execute")
}
func armResource(tx *gorm.DB, p Principal, id string, closing bool) (Resource, error) {
	var r Resource
	if err := authorizationLookup(lock(tx).First(&r, "id = ?", id).Error, "RESOURCE_NOT_FOUND", 404); err != nil {
		return r, err
	}
	if p.Kind != "resource" || p.ResourceID != id || p.ResourceGeneration != r.Generation {
		return r, fail("RESOURCE_NOT_FOUND", 404)
	}
	if !closing && (r.State == "REVOKED" || r.State == "QUARANTINED") {
		return r, fail("PERMISSION_DENIED", 403)
	}
	if r.Kind == "EMPLOYEE_AGENT" {
		var e Employee
		if r.EmployeeID == "" {
			return r, fail("PERMISSION_DENIED", 403)
		}
		if err := authorizationLookup(tx.First(&e, "id = ?", r.EmployeeID).Error, "PERMISSION_DENIED", 403); err != nil {
			return r, err
		}
		if e.Status != "ACTIVE" || (p.EmployeeID != "" && p.EmployeeID != r.EmployeeID) {
			return r, fail("PERMISSION_DENIED", 403)
		}
	}
	return r, nil
}
func armOwner(tx *gorm.DB, p Principal, e Execution, bid string) error {
	if e.ID == "" || e.BrandID != bid {
		return fail("RESOURCE_NOT_FOUND", 404)
	}
	if p.Kind == "service" {
		if er := requireService(p, "automation.execute"); er != nil {
			return er
		}
		if e.SourceApplication != p.SourceApplication || e.EmployeeID != p.EmployeeID {
			return fail("RESOURCE_NOT_FOUND", 404)
		}
	} else if er := requireAdmin(tx, p); er != nil {
		return er
	}
	return armReauthorize(tx, e)
}

// Management metadata remains available to trusted recovery actors after a
// brand is disabled; it grants no access to payloads or business data.
func armRecoveryOwner(tx *gorm.DB, p Principal, ex Execution, bid string) error {
	if ex.ID == "" || ex.BrandID != bid {
		return fail("RESOURCE_NOT_FOUND", 404)
	}
	if p.Kind == "employee" {
		return requireAdmin(tx, p)
	}
	if err := requireService(p, "automation.reconcile"); err != nil {
		return err
	}
	if p.SourceApplication != ex.SourceApplication || p.EmployeeID != ex.EmployeeID {
		return fail("RESOURCE_NOT_FOUND", 404)
	}
	return nil
}
func armUnknown(tx *gorm.DB, p Principal, e *Execution, r *Resource, requestID string) (any, error) {
	if !armTerminal(e.State) {
		e.State = "OUTCOME_UNKNOWN"
		e.ErrorCode = "LEASE_EXPIRED"
		e.Revision++
		if err := saveRevision(tx, e); err != nil {
			return nil, err
		}
	}
	if r.State != "REVOKED" {
		r.State = "QUARANTINED"
		r.Revision++
		if err := saveRevision(tx, r); err != nil {
			return nil, err
		}
	}
	if er := audit(tx, p, "automation.expiry", e.BrandID, "", "partial", map[string]any{"execution_id": e.ID, "request_id": requestID}); er != nil {
		return nil, er
	}
	return Result{Status: 503, Body: map[string]any{"error": map[string]any{"code": "OUTCOME_UNKNOWN", "message": "OUTCOME_UNKNOWN", "outcome": "UNKNOWN", "retryable": false, "request_id": requestID}}}, nil
}

type armRegister struct {
	Approval     string   `json:"enrollment_approval_ref"`
	Kind         string   `json:"resource_kind"`
	Version      string   `json:"runtime_version"`
	Capabilities []string `json:"capabilities"`
	Key          string   `json:"idempotency_key"`
}
type armHeartbeat struct {
	Generation int64  `json:"resource_generation"`
	Revision   int64  `json:"expected_revision"`
	EventID    string `json:"event_id"`
	Version    string `json:"runtime_version"`
	Observed   string `json:"observed_at"`
}
type armClaim struct {
	Generation int64  `json:"resource_generation"`
	Revision   int64  `json:"expected_revision"`
	Key        string `json:"idempotency_key"`
}
type armLease struct {
	ResourceID   string `json:"resource_id"`
	Generation   int64  `json:"resource_generation"`
	LeaseID      string `json:"lease_id"`
	Fence        int64  `json:"fencing_token"`
	Revision     int64  `json:"expected_revision"`
	Key          string `json:"idempotency_key"`
	StopRef      string `json:"stop_evidence_ref,omitempty"`
	CleanupRef   string `json:"cleanup_evidence_ref,omitempty"`
	CleanupState string `json:"cleanup_state,omitempty"`
}

func stableVersion(s string) bool {
	parts := strings.Split(s, ".")
	if len(parts) != 3 {
		return false
	}
	for _, part := range parts {
		if part == "" {
			return false
		}
		for _, r := range part {
			if r < '0' || r > '9' {
				return false
			}
		}
		if _, e := strconv.ParseInt(part, 10, 32); e != nil {
			return false
		}
	}
	return true
}
func versionAtLeast(actual, minimum string) bool {
	if !stableVersion(actual) || !stableVersion(minimum) {
		return false
	}
	a, b := strings.Split(actual, "."), strings.Split(minimum, ".")
	for i := range a {
		av, _ := strconv.Atoi(a[i])
		bv, _ := strconv.Atoi(b[i])
		if av != bv {
			return av > bv
		}
	}
	return true
}

func (a *App) registerAutomation() {
	a.Auth("POST /api/core/v1/automation/resources", func(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
		if e := requireService(p, "automation.enroll"); e != nil {
			return nil, e
		}
		var b armRegister
		if e := decode(r, &b); e != nil {
			return nil, e
		}
		if !validID(b.Approval) || !stableVersion(b.Version) || len(b.Capabilities) < 1 || len(b.Capabilities) > 32 {
			return nil, fail("VALIDATION_ERROR", 422)
		}
		seen := map[string]bool{}
		for _, cap := range b.Capabilities {
			if !validID(cap) || seen[cap] {
				return nil, fail("VALIDATION_ERROR", 422)
			}
			seen[cap] = true
		}
		if b.Kind == "SERVER_EPHEMERAL_BROWSER" {
			return nil, fail("B2_SECURITY_APPROVAL_REQUIRED", 403)
		}
		if b.Kind != "EMPLOYEE_AGENT" && b.Kind != "SERVER_WORKER" {
			return nil, fail("VALIDATION_ERROR", 422)
		}
		if a.RuntimePolicy == nil || (a.Config.Mode == "production" && a.RuntimePolicy.Synthetic()) {
			return nil, fail("RUNTIME_TRUST_UNAVAILABLE", 503)
		}
		if !a.RuntimePolicy.Enroll(p, b.Approval, b.Kind, b.Capabilities, b.Version) {
			return nil, fail("PERMISSION_DENIED", 403)
		}
		employee := ""
		if b.Kind == "EMPLOYEE_AGENT" {
			if p.EmployeeID == "" {
				return nil, fail("EMPLOYEE_BINDING_REQUIRED", 403)
			}
			var bound Employee
			if err := authorizationLookup(tx.First(&bound, "id = ?", p.EmployeeID).Error, "EMPLOYEE_BINDING_REQUIRED", 403); err != nil {
				return nil, err
			}
			if bound.Status != "ACTIVE" {
				return nil, fail("EMPLOYEE_BINDING_REQUIRED", 403)
			}
			employee = bound.ID
		}
		out, err := idem(tx, p, b.Key, "automation.register", b, func() (any, error) {
			res := Resource{ID: newID(), OwnerSubject: p.Subject, EmployeeID: employee, Kind: b.Kind, Generation: 1, RuntimeVersion: b.Version, Capabilities: b.Capabilities, State: "REGISTERED", Revision: 1}
			if e := tx.Create(&res).Error; e != nil {
				return nil, e
			}
			if e := audit(tx, p, "automation.resource.register", "", "", "success", nil); e != nil {
				return nil, e
			}
			return res, nil
		})
		return Result{Status: 201, Body: out}, err
	})
	a.Auth("GET /api/core/v1/automation/resources/{resource_id}", func(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
		var row Resource
		var e error
		if p.Kind == "resource" {
			row, e = armResource(tx, p, r.PathValue("resource_id"), true)
		} else {
			e = requireAdmin(tx, p)
			if e == nil {
				e = authorizationLookup(tx.First(&row, "id = ?", r.PathValue("resource_id")).Error, "RESOURCE_NOT_FOUND", 404)
			}
		}
		if e != nil {
			return nil, e
		}
		return row, nil
	})
	a.Auth("POST /api/core/v1/automation/resources/{resource_id}/heartbeats", func(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
		var b armHeartbeat
		if e := decode(r, &b); e != nil {
			return nil, e
		}
		row, e := armResource(tx, p, r.PathValue("resource_id"), false)
		if e != nil {
			return nil, e
		}
		if b.Generation != row.Generation || b.Version != row.RuntimeVersion {
			return nil, fail("CAPABILITY_MISMATCH", 422)
		}
		if _, e = time.Parse(time.RFC3339Nano, b.Observed); e != nil {
			return nil, fail("VALIDATION_ERROR", 422)
		}
		return idem(tx, p, b.EventID, "heartbeat:"+row.ID, b, func() (any, error) {
			if e := revision(row.Revision, b.Revision); e != nil {
				return nil, e
			}
			t := now()
			row.LastHeartbeat = &t
			if row.State == "REGISTERED" || (row.State == "OFFLINE" && (p.Scopes["device.heartbeat"] || p.ReviewExecutionID != "" && p.Scopes["review.resume"])) {
				row.State = "READY"
			}
			row.Revision++
			if e := saveRevision(tx, &row); e != nil {
				return nil, e
			}
			return map[string]any{"resource_id": row.ID, "resource_generation": row.Generation, "revision": row.Revision, "state": row.State, "received_at": row.LastHeartbeat}, nil
		})
	})
	a.Auth("POST /api/core/v1/automation/executions", func(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
		if err := requireService(p, "automation.execute"); err != nil {
			return nil, err
		}
		return a.submitExecution(tx, r, p, false)
	})
	a.Auth("POST /api/core/v1/automation/resources/{resource_id}/claims", a.armClaim)
	a.Auth("POST /api/core/v1/automation/executions/{execution_id}/lease-renewals", a.armRenew)
	a.Auth("POST /api/core/v1/automation/executions/{execution_id}/events", a.armReport)
	a.Auth("POST /api/core/v1/automation/executions/{execution_id}/closure-evidence", a.armClose)
	a.Auth("POST /api/core/v1/automation/executions/{execution_id}/reconciliations", a.armRecover)
	a.Auth("GET /api/core/v1/automation/executions/{execution_id}/coordination-evidence", func(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
		var ex Execution
		if err := authorizationLookup(tx.First(&ex, "id = ?", r.PathValue("execution_id")).Error, "RESOURCE_NOT_FOUND", 404); err != nil {
			return nil, err
		}
		if err := armRecoveryOwner(tx, p, ex, r.URL.Query().Get("brand_id")); err != nil {
			return nil, err
		}
		// Envelope/task payload and physical resource paths are deliberately absent.
		var events []ResourceEvent
		if err := tx.Where("execution_id = ?", ex.ID).Order("id").Limit(100).Find(&events).Error; err != nil {
			return nil, err
		}
		reports := make([]map[string]any, 0, len(events))
		for _, event := range events {
			reports = append(reports, map[string]any{"event_id": event.EventID, "receipt": event.Receipt,
				"reported_status": event.Report["status"], "result_ref": event.Report["result_ref"],
				"error_code": event.Report["error_code"]})
		}
		return map[string]any{"execution": armReceipt(ex), "recovery_ref": nullable(ex.RecoveryRef),
			"closure_state": nullable(ex.ClosureState), "reports": reports}, nil
	})
	a.Auth("GET /api/core/v1/automation/executions/{execution_id}", func(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
		var ex Execution
		if err := authorizationLookup(tx.First(&ex, "id = ?", r.PathValue("execution_id")).Error, "RESOURCE_NOT_FOUND", 404); err != nil {
			return nil, err
		}
		if e := armOwner(tx, p, ex, r.URL.Query().Get("brand_id")); e != nil {
			return nil, e
		}
		return map[string]any{"execution": armReceipt(ex), "result_ref": nullable(ex.ResultRef), "error_code": nullable(ex.ErrorCode), "lease_id": nullable(ex.LeaseID), "lease_expires_at": ex.LeaseExpiresAt, "closure_state": nullable(ex.ClosureState)}, nil
	})
	a.Auth("POST /api/core/v1/automation/executions/{execution_id}/cancellations", func(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
		var b struct {
			BrandID  string `json:"brand_id"`
			Revision int64  `json:"expected_revision"`
			Reason   string `json:"reason_code"`
			Key      string `json:"idempotency_key"`
		}
		if e := decode(r, &b); e != nil {
			return nil, e
		}
		var ex Execution
		if err := authorizationLookup(lock(tx).First(&ex, "id = ?", r.PathValue("execution_id")).Error, "RESOURCE_NOT_FOUND", 404); err != nil {
			return nil, err
		}
		if e := armOwner(tx, p, ex, b.BrandID); e != nil {
			return nil, e
		}
		if ex.State == "SCHEDULED" {
			return nil, fail("USE_REVIEW_SCHEDULE_CANCELLATION", 409)
		}
		return idem(tx, p, b.Key, "cancel:"+ex.ID, b, func() (any, error) {
			if e := revision(ex.Revision, b.Revision); e != nil {
				return nil, e
			}
			if !armTerminal(ex.State) && !contains([]string{"CANCEL_REQUESTED", "CLEANUP_PENDING", "OUTCOME_UNKNOWN"}, ex.State) {
				if ex.State == "QUEUED" {
					ex.State = "CANCELLED"
				} else {
					ex.State = "CANCEL_REQUESTED"
				}
				ex.Revision++
				if e := saveRevision(tx, &ex); e != nil {
					return nil, e
				}
			}
			if e := audit(tx, p, "automation.execution.cancel", ex.BrandID, "", "success", map[string]any{"execution_id": ex.ID}); e != nil {
				return nil, e
			}
			return armReceipt(ex), nil
		})
	})
	a.Auth("POST /api/core/v1/automation/resources/{resource_id}/revocations", func(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
		if e := requireAdmin(tx, p); e != nil {
			return nil, e
		}
		var b struct {
			Revision int64  `json:"expected_revision"`
			Reason   string `json:"reason_code"`
			Key      string `json:"idempotency_key"`
		}
		if e := decode(r, &b); e != nil {
			return nil, e
		}
		var res Resource
		if err := authorizationLookup(lock(tx).First(&res, "id = ?", r.PathValue("resource_id")).Error, "RESOURCE_NOT_FOUND", 404); err != nil {
			return nil, err
		}
		return idem(tx, p, b.Key, "revoke:"+res.ID, b, func() (any, error) {
			if e := revision(res.Revision, b.Revision); e != nil {
				return nil, e
			}
			res.State = "REVOKED"
			res.Revision++
			if e := saveRevision(tx, &res); e != nil {
				return nil, e
			}
			var executions []Execution
			if e := lock(tx).Where("resource_id = ? AND closure_state <> ?", res.ID, "RECEIVED").Order("id").Find(&executions).Error; e != nil {
				return nil, e
			}
			for _, ex := range executions {
				if !armTerminal(ex.State) && ex.State != "OUTCOME_UNKNOWN" {
					ex.State = "OUTCOME_UNKNOWN"
					ex.ErrorCode = "RESOURCE_REVOKED"
					ex.Revision++
					if e := saveRevision(tx, &ex); e != nil {
						return nil, e
					}
				}
			}
			if e := audit(tx, p, "automation.resource.revoke", "", "", "success", map[string]any{"resource_id": res.ID}); e != nil {
				return nil, e
			}
			return res, nil
		})
	})
	a.Auth("POST /api/core/v1/automation/reconciliations", func(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
		if e := requireAdmin(tx, p); e != nil {
			return nil, e
		}
		var b struct {
			Limit int `json:"limit"`
		}
		if e := decode(r, &b); e != nil {
			return nil, e
		}
		if b.Limit < 1 || b.Limit > 1000 {
			return nil, fail("VALIDATION_ERROR", 422)
		}
		ids, e := a.reconcileAutomation(tx, b.Limit)
		if e != nil {
			return nil, e
		}
		if e = audit(tx, p, "automation.reconcile", "", "", "success", map[string]any{"execution_ids": ids}); e != nil {
			return nil, e
		}
		return map[string]any{"changed_execution_ids": ids}, nil
	})
}

func (a *App) armClaim(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	if basePlatformDelivery {
		var ex Execution
		if p.Kind != "resource" || p.ReviewExecutionID == "" ||
			tx.Take(&ex, "id = ?", p.ReviewExecutionID).Error != nil || !a.admittedReviewExecution(tx, ex) {
			return nil, fail("PERMISSION_DENIED", 403)
		}
	}
	return a.armClaimScoped(tx, r, p, nil)
}

// No route accepts a scope from a request. Internal module callers must supply
// their fixed configuration and a matching, already enrolled resource principal.
func (a *App) armClaimScoped(tx *gorm.DB, r *http.Request, p Principal, scope *isolatedExecutionScope) (any, error) {
	if scope != nil && (!scope.valid() || p.Kind != "resource" || p.ResourceID != scope.ResourceID || r.PathValue("resource_id") != scope.ResourceID) {
		return nil, fail("PERMISSION_DENIED", 403)
	}
	clearance := scope != nil && scope.ApplicationID == clearanceWorkspaceApplication
	if clearance && (!a.clearanceSessionEnabled() || !validID(scope.ClearanceExecutionID) || scope.TaskID == "") {
		return nil, fail("PERMISSION_DENIED", 403)
	}
	var b armClaim
	if e := decode(r, &b); e != nil {
		return nil, e
	}
	res, e := armResource(tx, p, r.PathValue("resource_id"), false)
	if e != nil {
		return nil, e
	}
	if scope != nil && (res.ID != scope.ResourceID || res.EmployeeID != scope.EmployeeID) {
		return nil, fail("PERMISSION_DENIED", 403)
	}
	if b.Generation != res.Generation {
		return nil, fail("STALE_RESOURCE", 409)
	}
	if res.LastHeartbeat == nil || now().Sub(*res.LastHeartbeat) > time.Duration(a.Config.HeartbeatSeconds)*time.Second || !contains([]string{"READY", "BUSY"}, res.State) {
		return nil, fail("RESOURCE_NOT_READY", 409)
	}
	var active Execution
	activeQuery := lock(tx).Where("resource_id = ? AND closure_state = ?", res.ID, "")
	if scope != nil {
		activeQuery = scope.executions(activeQuery)
	}
	err := activeQuery.First(&active).Error
	if err == nil {
		if clearance && active.ID != scope.ClearanceExecutionID {
			return nil, fail("PERMISSION_DENIED", 403)
		}
		if res.Kind == "EMPLOYEE_AGENT" && res.EmployeeID != active.EmployeeID {
			return nil, fail("PERMISSION_DENIED", 403)
		}
		if armTerminal(active.State) {
			return nil, fail("LEASE_CONFLICT", 409)
		}
		if e = a.reviewExecutionAuthorized(tx, active); e != nil {
			return nil, e
		}
		if e = armReauthorize(tx, active); e != nil {
			return nil, e
		}
		if active.LeaseExpiresAt == nil || !active.LeaseExpiresAt.After(now()) {
			return armUnknown(tx, p, &active, &res, serverRequestID(r))
		}
	} else if !errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, err
	}
	out, err := idem(tx, p, b.Key, "claim:"+res.ID, b, func() (any, error) {
		if e := revision(res.Revision, b.Revision); e != nil {
			return nil, e
		}
		if res.State != "READY" {
			return nil, fail("LEASE_CONFLICT", 409)
		}
		var candidates []Execution
		q := tx.Model(&Execution{}).Where("state = ? AND kind = ? AND expires_at > ?", "QUEUED", res.Kind, now())
		if scope != nil {
			q = scope.executions(q)
		}
		if clearance {
			q = q.Where("id = ?", scope.ClearanceExecutionID)
		}
		if p.ReviewExecutionID != "" {
			q = q.Where("id = ?", p.ReviewExecutionID)
		}
		if res.Kind == "EMPLOYEE_AGENT" {
			q = q.Where("employee_id = ?", res.EmployeeID)
		}
		if a.Config.SharedWorkload != nil && a.Config.SharedWorkload.VerifierRef != "" && dedicatedReviewResource(res) {
			bound := tx.Model(&serviceTaskBinding{}).Select("execution_id").Where("service_id = ? AND employee_id = ? AND module_id = ? AND revoked = ? AND expires_at > ?", a.Config.SharedWorkload.ServiceID, res.EmployeeID, "P4", false, now())
			q = q.Where("source_application = ? AND id IN (?)", "ops-p4-review", bound)
		}
		// Filter before locking and limiting, so old clearance tasks cannot
		// starve other work or cause an unbounded number of row locks.
		if !clearance && tx.Dialector.Name() == "postgres" && scope == nil {
			var err error
			candidates, err = postgresSharedQueueCandidates(q)
			if err != nil {
				return nil, err
			}
		} else {
			// A scoped query already matches its exact application in
			// scope.executions; only the unscoped queue needs exclusion.
			if scope == nil {
				switch tx.Dialector.Name() {
				case "sqlite":
					q = q.Where("CASE WHEN json_valid(envelope) THEN COALESCE(json_extract(envelope, '$.application_id'), '') <> ? ELSE 0 END", clearanceWorkspaceApplication)
				case "mysql":
					q = q.Where("CASE WHEN JSON_VALID(envelope) THEN COALESCE(JSON_UNQUOTE(JSON_EXTRACT(envelope, '$.application_id')), '') <> ? ELSE 0 END", clearanceWorkspaceApplication)
				case "postgres":
					q = q.Where("COALESCE(CAST(envelope AS jsonb)->>'application_id', '') <> ?", clearanceWorkspaceApplication)
				default:
					return nil, fail("DEPENDENCY_UNAVAILABLE", 503)
				}
			}
			if e := lock(q).Clauses(clause.Locking{Strength: "UPDATE", Options: "SKIP LOCKED"}).Order("created_at, id").Limit(100).Find(&candidates).Error; e != nil {
				return nil, e
			}
		}
		var eligible []Execution
		accounts := map[string]AccountLock{}
		for _, ex := range candidates {
			if scope != nil && !scope.matches(ex) {
				return nil, fail("PERMISSION_DENIED", 403)
			}
			minimum := mapString(ex.Envelope, "required_worker_version")
			if res.Kind == "EMPLOYEE_AGENT" {
				minimum = mapString(ex.Envelope, "required_agent_version")
			}
			if !versionAtLeast(res.RuntimeVersion, minimum) {
				continue
			}
			caps, _ := ex.Envelope["required_runtime_capabilities"].([]any)
			matching := true
			for _, c := range caps {
				if !contains(res.Capabilities, c.(string)) {
					matching = false
				}
			}
			app := mapString(ex.Envelope, "application_id")
			// Legacy queued clearance envelopes predate the binding checks.
			// Keep them readable but never hand them to a resource.
			if app == clearanceWorkspaceApplication && !clearance {
				continue
			}
			if ex.SourceApplication == "ops-p4-review" && a.portableReviewScope(ex.BrandID, app) && p.ReviewExecutionID == "" {
				continue
			}
			if a.Config.SharedWorkload != nil && a.Config.SharedWorkload.VerifierRef != "" && ex.SourceApplication == "ops-p4-review" &&
				(app == "p4-biore-review" || additionalReviewApplication(app)) && !reviewResourceEligible(res, ex.BrandID, app) {
				continue
			}
			if !matching {
				continue
			}
			if err := a.reviewExecutionAuthorized(tx, ex); err != nil {
				if isAuthorizationDenial(err) {
					continue
				}
				return nil, err
			}
			if err := armReauthorize(tx, ex); err != nil {
				if isAuthorizationDenial(err) {
					continue
				}
				return nil, err
			}
			eligible = append(eligible, ex)
			accounts[ex.AccountRef] = AccountLock{}
		}
		// Claims can select different executions for the same accounts.
		// Lock unique account keys in the same order, then pick by queue order.
		for _, ref := range armSortedIDs(accounts) {
			if err := tx.Clauses(clause.OnConflict{DoNothing: true}).Create(&AccountLock{AccountRef: ref}).Error; err != nil {
				return nil, err
			}
			var account AccountLock
			if err := lock(tx).First(&account, "account_ref = ?", ref).Error; err != nil {
				return nil, err
			}
			accounts[ref] = account
		}
		for _, ex := range eligible {
			account := accounts[ex.AccountRef]
			if account.ExecutionID != "" {
				continue
			}
			if account.Fence >= 9007199254740991 {
				return nil, fail("FENCE_EXHAUSTED", 409)
			}
			account.ExecutionID = ex.ID
			account.Fence++
			if e := tx.Save(&account).Error; e != nil {
				return nil, e
			}
			ex.ResourceID = res.ID
			ex.LeaseID = newID()
			ex.Fence = account.Fence
			t := now().Add(time.Duration(a.Config.LeaseSeconds) * time.Second)
			if ex.ExpiresAt.Before(t) {
				t = ex.ExpiresAt
			}
			ex.LeaseExpiresAt = &t
			ex.State = "CLAIMED"
			ex.Revision++
			res.State = "BUSY"
			res.Revision++
			if e := saveRevision(tx, &ex); e != nil {
				return nil, e
			}
			if e := saveRevision(tx, &res); e != nil {
				return nil, e
			}
			assignment := copyMap(ex.Envelope)
			assignment["message_type"] = "EXECUTION_ASSIGNMENT"
			assignment["execution_id"] = ex.ID
			assignment["lease_id"] = ex.LeaseID
			assignment["fencing_token"] = ex.Fence
			return map[string]any{"assignment": assignment, "resource_revision": res.Revision, "execution_revision": ex.Revision, "lease_expires_at": ex.LeaseExpiresAt}, nil
		}
		return map[string]any{"assignment": nil, "resource_revision": res.Revision, "execution_revision": nil, "lease_expires_at": nil}, nil
	})
	if err != nil {
		return nil, err
	}
	// Cached assignments are not durable authorization. Revalidate their exact
	// current lease even when this idempotency key succeeded before cleanup.
	var response struct {
		Assignment map[string]any `json:"assignment"`
	}
	decoder := json.NewDecoder(bytes.NewReader(mustJSON(out)))
	decoder.UseNumber()
	if err := decoder.Decode(&response); err != nil {
		return nil, fail("DEPENDENCY_UNAVAILABLE", 503)
	}
	if response.Assignment == nil {
		return out, nil
	}
	assignment := response.Assignment
	var current Execution
	if err := authorizationLookup(lock(tx).First(&current, "id = ?", mapString(assignment, "execution_id")).Error, "LEASE_CONFLICT", 409); err != nil {
		return nil, err
	}
	if scope != nil && !scope.matches(current) {
		return nil, fail("PERMISSION_DENIED", 403)
	}
	if clearance && current.ID != scope.ClearanceExecutionID {
		return nil, fail("PERMISSION_DENIED", 403)
	}
	if res.State != "BUSY" || current.ResourceID != res.ID || current.ClosureState != "" ||
		armTerminal(current.State) || contains([]string{"OUTCOME_UNKNOWN", "CLEANUP_PENDING", "CANCEL_REQUESTED"}, current.State) ||
		current.LeaseID != mapString(assignment, "lease_id") || current.Fence != mapInt(assignment, "fencing_token") {
		return nil, fail("LEASE_CONFLICT", 409)
	}
	if current.LeaseExpiresAt == nil || !current.LeaseExpiresAt.After(now()) {
		return armUnknown(tx, p, &current, &res, serverRequestID(r))
	}
	if err := a.reviewExecutionAuthorized(tx, current); err != nil {
		return nil, err
	}
	if err := armReauthorize(tx, current); err != nil {
		return nil, err
	}
	var account AccountLock
	if err := authorizationLookup(lock(tx).First(&account, "account_ref = ?", current.AccountRef).Error, "LEASE_CONFLICT", 409); err != nil {
		return nil, err
	}
	if account.ExecutionID != current.ID || account.Fence != current.Fence {
		return nil, fail("LEASE_CONFLICT", 409)
	}
	return out, nil
}

func (a *App) armRecover(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	var b struct {
		BrandID    string `json:"brand_id"`
		Revision   int64  `json:"expected_revision"`
		OutcomeRef string `json:"verified_outcome_ref"`
		Key        string `json:"idempotency_key"`
	}
	if err := decode(r, &b); err != nil {
		return nil, err
	}
	if !validID(b.BrandID) || !validID(b.OutcomeRef) || b.Revision < 1 {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	id := r.PathValue("execution_id")
	var snapshot, ex Execution
	if err := authorizationLookup(tx.First(&snapshot, "id = ?", id).Error, "RESOURCE_NOT_FOUND", 404); err != nil {
		return nil, err
	}
	if err := armRecoveryOwner(tx, p, snapshot, b.BrandID); err != nil {
		return nil, err
	}
	if a.RecoveryVerifier == nil || (a.Config.Mode == "production" && a.RecoveryVerifier.Synthetic()) {
		return nil, fail("RECOVERY_VERIFIER_REQUIRED", 503)
	}
	var resource Resource
	if snapshot.ResourceID != "" {
		if err := authorizationLookup(lock(tx).First(&resource, "id = ?", snapshot.ResourceID).Error, "RESOURCE_NOT_FOUND", 404); err != nil {
			return nil, err
		}
	}
	if err := authorizationLookup(lock(tx).First(&ex, "id = ?", id).Error, "RESOURCE_NOT_FOUND", 404); err != nil {
		return nil, err
	}
	if err := armRecoveryOwner(tx, p, ex, b.BrandID); err != nil {
		return nil, err
	}
	if ex.ResourceID != snapshot.ResourceID {
		return nil, fail("RECOVERY_STATE_CONFLICT", 409)
	}
	return idem(tx, p, b.Key, "execution.reconcile:"+ex.ID, b, func() (any, error) {
		if err := revision(ex.Revision, b.Revision); err != nil {
			return nil, err
		}
		if ex.State != "OUTCOME_UNKNOWN" {
			return nil, fail("RECOVERY_STATE_CONFLICT", 409)
		}
		state, err := a.RecoveryVerifier.Reconcile(&ex, p, b.OutcomeRef)
		if err != nil {
			return nil, err
		}
		if !contains([]string{"EXECUTION_COMPLETED", "FAILED", "CANCELLED"}, state) {
			return nil, fail("VERIFIED_OUTCOME_INVALID", 422)
		}
		ex.State, ex.RecoveryRef, ex.ErrorCode = state, b.OutcomeRef, ""
		ex.Revision++
		if err := saveRevision(tx, &ex); err != nil {
			return nil, err
		}
		// Outcome evidence alone must never release account locks or resource slots.
		if resource.ID != "" && resource.State != "REVOKED" {
			resource.State = "QUARANTINED"
			resource.Revision++
			if err := saveRevision(tx, &resource); err != nil {
				return nil, err
			}
		}
		if err := audit(tx, p, "automation.execution.reconciled", ex.BrandID, "", "success", map[string]any{
			"execution_id": ex.ID, "verified_outcome_ref": b.OutcomeRef, "execution_state": state,
		}); err != nil {
			return nil, err
		}
		return armReceipt(ex), nil
	})
}

// armResourceExecution uses the first read only to locate the resource.
// Resource is locked first, then Execution and its assignment are rechecked.
func armResourceExecution(tx *gorm.DB, p Principal, id string, closing bool) (Execution, Resource, error) {
	var ex, snapshot Execution
	if err := authorizationLookup(tx.Select("id", "resource_id").First(&snapshot, "id = ?", id).Error, "RESOURCE_NOT_FOUND", 404); err != nil {
		return ex, Resource{}, err
	}
	if snapshot.ResourceID == "" || snapshot.ResourceID != p.ResourceID {
		return ex, Resource{}, fail("RESOURCE_NOT_FOUND", 404)
	}
	res, err := armResource(tx, p, snapshot.ResourceID, closing)
	if err != nil {
		return ex, res, err
	}
	if err := authorizationLookup(lock(tx).First(&ex, "id = ?", id).Error, "RESOURCE_NOT_FOUND", 404); err != nil {
		return ex, res, err
	}
	if ex.ResourceID != res.ID {
		return ex, res, fail("RESOURCE_NOT_FOUND", 404)
	}
	return ex, res, nil
}

func armLeased(tx *gorm.DB, p Principal, id string, b armLease, closing bool) (Execution, Resource, error) {
	ex, res, err := armResourceExecution(tx, p, id, closing)
	if err != nil {
		return ex, res, err
	}
	if b.ResourceID != res.ID || b.Generation != res.Generation || b.LeaseID != ex.LeaseID || b.Fence != ex.Fence {
		return ex, res, fail("STALE_FENCE", 409)
	}
	return ex, res, nil
}
func (a *App) armRenew(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	var b armLease
	if e := decode(r, &b); e != nil {
		return nil, e
	}
	ex, res, e := armLeased(tx, p, r.PathValue("execution_id"), b, false)
	if e != nil {
		return nil, e
	}
	if ex.ClosureState == "RECEIVED" {
		return nil, fail("LEASE_CONFLICT", 409)
	}
	if ex.LeaseExpiresAt == nil || !ex.LeaseExpiresAt.After(now()) {
		return armUnknown(tx, p, &ex, &res, serverRequestID(r))
	}
	if e = armReauthorize(tx, ex); e != nil {
		return nil, e
	}
	if armTerminal(ex.State) || contains([]string{"CANCEL_REQUESTED", "CLEANUP_PENDING", "OUTCOME_UNKNOWN"}, ex.State) {
		return nil, fail("LEASE_CONFLICT", 409)
	}
	if err := a.reviewExecutionAuthorized(tx, ex); err != nil {
		return nil, err
	}
	return idem(tx, p, b.Key, "renew:"+ex.ID, b, func() (any, error) {
		if e := revision(ex.Revision, b.Revision); e != nil {
			return nil, e
		}
		t := now().Add(time.Duration(a.Config.LeaseSeconds) * time.Second)
		if ex.ExpiresAt.Before(t) {
			t = ex.ExpiresAt
		}
		ex.LeaseExpiresAt = &t
		ex.Revision++
		if e := saveRevision(tx, &ex); e != nil {
			return nil, e
		}
		if e := audit(tx, p, "automation.lease.renew", ex.BrandID, "", "success", map[string]any{"execution_id": ex.ID}); e != nil {
			return nil, e
		}
		return map[string]any{"execution_id": ex.ID, "lease_id": ex.LeaseID, "fencing_token": ex.Fence, "revision": ex.Revision, "lease_expires_at": ex.LeaseExpiresAt}, nil
	})
}

var armTransitions = map[string][]string{"CLAIMED": {"RUNNING", "WAITING_FOR_USER", "AUTH_EXPIRED", "FAILED", "OUTCOME_UNKNOWN", "CANCELLED"}, "RUNNING": {"UPLOAD_PENDING", "WAITING_FOR_USER", "AUTH_EXPIRED", "FAILED", "OUTCOME_UNKNOWN"}, "UPLOAD_PENDING": {"VALIDATING", "FAILED", "OUTCOME_UNKNOWN"}, "VALIDATING": {"EXECUTION_COMPLETED", "FAILED", "OUTCOME_UNKNOWN"}, "WAITING_FOR_USER": {"RUNNING", "AUTH_EXPIRED", "CANCELLED", "FAILED", "OUTCOME_UNKNOWN"}, "AUTH_EXPIRED": {"WAITING_FOR_USER", "CANCELLED", "OUTCOME_UNKNOWN"}, "CANCEL_REQUESTED": {"CANCELLED", "OUTCOME_UNKNOWN", "CLEANUP_PENDING"}, "CLEANUP_PENDING": {"OUTCOME_UNKNOWN"}}

func (a *App) armReport(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	var b map[string]any
	if e := decode(r, &b); e != nil {
		return nil, e
	}
	if _, e := parseEnvelope(b, "EXECUTION_REPORT"); e != nil {
		return nil, e
	}
	id := r.PathValue("execution_id")
	if mapString(b, "execution_id") != id {
		return nil, fail("RESOURCE_NOT_FOUND", 404)
	}
	ex, res, e := armResourceExecution(tx, p, id, true)
	if e != nil {
		return nil, e
	}
	if mapString(b, "lease_id") != ex.LeaseID || mapInt(b, "fencing_token") != ex.Fence {
		return nil, fail("STALE_FENCE", 409)
	}
	for key, v := range ex.Envelope {
		if key != "message_type" && !bytes.Equal(mustJSON(v), mustJSON(b[key])) {
			return nil, fail("ENVELOPE_MISMATCH", 409)
		}
	}
	sender := digest([]any{p.Subject, p.ResourceGeneration})
	leaseCurrent := ex.LeaseExpiresAt != nil && ex.LeaseExpiresAt.After(now()) && res.State != "REVOKED" && res.State != "QUARANTINED"
	if p.ReviewExecutionID != "" && leaseCurrent {
		leaseCurrent = res.State == "BUSY" && ex.ClosureState == "" && ex.ExpiresAt.After(now())
		if leaseCurrent {
			var account AccountLock
			err := lock(tx).Take(&account, "account_ref = ?", ex.AccountRef).Error
			if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
				return nil, err
			}
			leaseCurrent = err == nil && account.ExecutionID == ex.ID && account.Fence == ex.Fence
		}
	}
	var old ResourceEvent
	if er := tx.Where("sender = ? AND event_id = ?", sender, mapString(b, "event_id")).First(&old).Error; er == nil {
		if old.ContentHash != digest(b) {
			return nil, fail("IDEMPOTENCY_CONFLICT", 409)
		}
		out := copyMap(old.Receipt)
		out["duplicate"] = true
		if p.ReviewExecutionID != "" {
			out["dispatch_state"], out["execution_revision"], out["lease_current"] = ex.State, ex.Revision, leaseCurrent
		}
		return out, nil
	} else if !errors.Is(er, gorm.ErrRecordNotFound) {
		return nil, er
	}
	// A retried known event can read its receipt above. A new event must not
	// change the event cursor or execution revision after a verified closure.
	if p.ReviewExecutionID != "" && ex.ClosureState == "RECEIVED" {
		return nil, fail("LEASE_CONFLICT", 409)
	}
	rev := mapInt(b, "event_revision")
	if rev <= ex.EventRevision {
		return nil, fail("REVISION_CONFLICT", 409)
	}
	expired := !leaseCurrent
	closureReceived := false
	if expired {
		if !armTerminal(ex.State) {
			ex.State = "OUTCOME_UNKNOWN"
			ex.ErrorCode = "LEASE_EXPIRED"
		}
	} else {
		if e := armReauthorize(tx, ex); e != nil {
			return nil, e
		}
		if !contains(armTransitions[ex.State], mapString(b, "status")) {
			return nil, fail("INVALID_STATE_TRANSITION", 409)
		}
		status := mapString(b, "status")
		noExport := status == "FAILED" && mapString(b, "error_code") == "BAPE_NO_EXPORT" && ex.State == "RUNNING" && b["result_ref"] == nil
		rejected := bapeScope(ex.BrandID, mapString(ex.Envelope, "application_id")) && mapString(b, "error_code") == bapeExportRejected
		if rejected && (!p.Scopes[chromeBapeScope] || p.ReviewExecutionID != ex.ID || ex.State != "RUNNING" || status != "FAILED" || b["result_ref"] != nil) {
			return nil, fail("REVIEW_CLOSURE_RESULT_MISMATCH", 409)
		}
		if p.ReviewExecutionID != "" && (status == "EXECUTION_COMPLETED" || noExport || rejected) {
			failure := ""
			if noExport || rejected {
				failure = mapString(b, "error_code")
			}
			closureReceived, e = a.releasePortableReview(tx, p, &ex, &res, mapString(b, "result_ref"), failure)
			if e != nil {
				return nil, e
			}
			if !closureReceived && (noExport || p.Scopes[chromeBapeScope] || p.Scopes[chromeCouponScope]) {
				return nil, fail("REVIEW_CLOSURE_PROOF_REQUIRED", 409)
			}
		}
		ex.State = mapString(b, "status")
		ex.ResultRef = mapString(b, "result_ref")
		ex.ErrorCode = mapString(b, "error_code")
	}
	ex.EventRevision = rev
	ex.Revision++
	if e := saveRevision(tx, &ex); e != nil {
		return nil, e
	}
	out := map[string]any{"receipt_id": newID(), "event_id": mapString(b, "event_id"), "duplicate": false, "execution_revision": ex.Revision, "business_validation_required": expired || (ex.State == "EXECUTION_COMPLETED" && !closureReceived)}
	if p.ReviewExecutionID != "" {
		out["dispatch_state"], out["lease_current"] = ex.State, leaseCurrent && !closureReceived
		if closureReceived {
			out["closure_state"] = ex.ClosureState
		}
	}
	if e := tx.Create(&ResourceEvent{ID: newID(), Sender: sender, EventID: mapString(b, "event_id"), ContentHash: digest(b), ExecutionID: ex.ID, Receipt: out, Report: copyMap(b)}).Error; e != nil {
		return nil, e
	}
	if e := audit(tx, p, "automation.execution.event", ex.BrandID, "", "success", map[string]any{"execution_id": ex.ID, "state": ex.State}); e != nil {
		return nil, e
	}
	return out, nil
}
func mustJSON(v any) []byte { b, _ := json.Marshal(v); return b }
func (a *App) armClose(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	return a.armCloseWithVerifier(tx, r, p, a.ClosureVerifier)
}

func (a *App) armCloseWithVerifier(tx *gorm.DB, r *http.Request, p Principal, verifier ClosureVerifier) (any, error) {
	var b armLease
	if e := decode(r, &b); e != nil {
		return nil, e
	}
	if !validID(b.StopRef) || !validID(b.CleanupRef) || !contains([]string{"VERIFIED", "PENDING"}, b.CleanupState) {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	ex, res, e := armLeased(tx, p, r.PathValue("execution_id"), b, true)
	if e != nil {
		return nil, e
	}
	return idem(tx, p, b.Key, "close:"+ex.ID, b, func() (any, error) {
		if e := revision(ex.Revision, b.Revision); e != nil {
			return nil, e
		}
		if ex.ClosureState == "RECEIVED" {
			return nil, fail("LEASE_CONFLICT", 409)
		}
		verified := p.ReviewExecutionID == "" && verifier != nil && b.CleanupState == "VERIFIED" && !(a.Config.Mode == "production" && verifier.Synthetic())
		if verified {
			verified = verifier.Verify(&ex, map[string]any{"stop_evidence_ref": b.StopRef, "cleanup_evidence_ref": b.CleanupRef})
		}
		// A cancellation awaiting cleanup can finish only for a still
		// current assignment. Lost assignments need outcome recovery.
		finishCancellation := ex.State == "CLEANUP_PENDING" && res.State != "REVOKED" &&
			ex.LeaseExpiresAt != nil && ex.LeaseExpiresAt.After(now())
		if verified && (armTerminal(ex.State) || finishCancellation) {
			var account AccountLock
			err := lock(tx).First(&account, "account_ref = ?", ex.AccountRef).Error
			if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
				return nil, err
			}
			if err != nil || account.ExecutionID != ex.ID || account.Fence != ex.Fence {
				verified = false
			} else {
				account.ExecutionID = ""
				if e := tx.Save(&account).Error; e != nil {
					return nil, e
				}
				if finishCancellation {
					ex.State = "CANCELLED"
					ex.ErrorCode = ""
				}
				ex.ClosureState = "RECEIVED"
				if res.State != "REVOKED" {
					res.State = "READY"
				}
			}
		}
		if !verified || !armTerminal(ex.State) {
			ex.ClosureState = "REVIEW_REQUIRED"
			if b.CleanupState == "PENDING" {
				ex.ClosureState = "CLEANUP_PENDING"
			}
			if res.State != "REVOKED" {
				res.State = "QUARANTINED"
			}
		}
		ex.Revision++
		res.Revision++
		if e := saveRevision(tx, &ex); e != nil {
			return nil, e
		}
		if e := saveRevision(tx, &res); e != nil {
			return nil, e
		}
		if e := audit(tx, p, "automation.execution.closure", ex.BrandID, "", "success", map[string]any{"execution_id": ex.ID, "closure_state": ex.ClosureState}); e != nil {
			return nil, e
		}
		return map[string]any{"execution_id": ex.ID, "closure_state": ex.ClosureState, "revision": ex.Revision}, nil
	})
}
func (a *App) reconcileAutomation(tx *gorm.DB, limit int) ([]string, error) {
	at := now()
	cutoff := at.Add(-time.Duration(a.Config.HeartbeatSeconds) * time.Second)
	var expirations []Execution
	if err := tx.Select("id", "resource_id").Where(
		"(state = ? AND expires_at <= ?) OR (resource_id <> ? AND lease_expires_at <= ? AND state NOT IN ?) OR (source_application = ? AND kind = ? AND resource_id = ? AND state = ? AND lease_expires_at <= ?)",
		"QUEUED", at, "", at, []string{"EXECUTION_COMPLETED", "FAILED", "CANCELLED", "EXPIRED", "OUTCOME_UNKNOWN"}, "ops-p4-review", "SERVER_WORKER", "", "RUNNING", at,
	).Order("created_at, id").Limit(limit).Find(&expirations).Error; err != nil {
		return nil, err
	}
	var staleResources []Resource
	if err := tx.Select("id").Where("state IN ? AND (last_heartbeat IS NULL OR last_heartbeat <= ?)",
		[]string{"READY", "BUSY"}, cutoff).Order("id").Limit(limit).Find(&staleResources).Error; err != nil {
		return nil, err
	}
	// Collect candidate IDs without locks. Every Resource lock precedes
	// every Execution lock, and each class is acquired in a stable order.
	resourceIDs := map[string]bool{}
	expiryIDs := map[string]bool{}
	candidates := map[string]string{}
	for _, ex := range expirations {
		expiryIDs[ex.ID] = true
		candidates[ex.ID] = ex.ResourceID
		if ex.ResourceID != "" {
			resourceIDs[ex.ResourceID] = true
		}
	}
	for _, res := range staleResources {
		resourceIDs[res.ID] = true
	}
	resources := map[string]Resource{}
	heartbeatIDs := map[string]bool{}
	for _, id := range armSortedIDs(resourceIDs) {
		var res Resource
		err := lock(tx).First(&res, "id = ?", id).Error
		if errors.Is(err, gorm.ErrRecordNotFound) {
			continue
		}
		if err != nil {
			return nil, err
		}
		resources[id] = res
		if !contains([]string{"READY", "BUSY"}, res.State) || (res.LastHeartbeat != nil && res.LastHeartbeat.After(cutoff)) {
			continue
		}
		heartbeatIDs[id] = true
		if res.State == "BUSY" {
			var active []Execution
			if err := tx.Select("id").Where("resource_id = ? AND closure_state <> ?", id, "RECEIVED").
				Order("id").Limit(limit).Find(&active).Error; err != nil {
				return nil, err
			}
			for _, ex := range active {
				candidates[ex.ID] = id
			}
		}
	}
	quarantine := map[string]bool{}
	ids := []string{}
	for _, id := range armSortedIDs(candidates) {
		var ex Execution
		err := lock(tx).First(&ex, "id = ?", id).Error
		if errors.Is(err, gorm.ErrRecordNotFound) {
			continue
		}
		if err != nil {
			return nil, err
		}
		// A claim may have assigned a queued candidate since discovery.
		// Defer it instead of acquiring its new resource out of order.
		if ex.ResourceID != candidates[id] || armTerminal(ex.State) || ex.State == "OUTCOME_UNKNOWN" {
			continue
		}
		switch {
		case expiryIDs[id] && ex.State == "QUEUED" && !ex.ExpiresAt.After(at):
			ex.State, ex.ErrorCode = "EXPIRED", "EXECUTION_EXPIRED"
		case expiryIDs[id] && workspaceServerExecution(ex) && ex.State == "RUNNING" && ex.LeaseExpiresAt != nil && !ex.LeaseExpiresAt.After(at):
			ex.State, ex.ErrorCode = "OUTCOME_UNKNOWN", "LEASE_EXPIRED"
		case expiryIDs[id] && ex.ResourceID != "" && ex.LeaseExpiresAt != nil && !ex.LeaseExpiresAt.After(at):
			ex.State, ex.ErrorCode = "OUTCOME_UNKNOWN", "LEASE_EXPIRED"
			quarantine[ex.ResourceID] = true
		case heartbeatIDs[ex.ResourceID] && ex.ClosureState != "RECEIVED":
			ex.State, ex.ErrorCode = "OUTCOME_UNKNOWN", "HEARTBEAT_EXPIRED"
		default:
			continue
		}
		ex.Revision++
		if err := saveRevision(tx, &ex); err != nil {
			return nil, err
		}
		ids = append(ids, ex.ID)
	}
	for _, id := range armSortedIDs(resources) {
		res := resources[id]
		switch {
		case res.State != "REVOKED" && (quarantine[id] || (heartbeatIDs[id] && res.State == "BUSY")):
			res.State = "QUARANTINED"
		case heartbeatIDs[id] && res.State == "READY":
			res.State = "OFFLINE"
		default:
			continue
		}
		res.Revision++
		if err := saveRevision(tx, &res); err != nil {
			return nil, err
		}
	}
	return ids, nil
}

func armSortedIDs[V any](rows map[string]V) []string {
	ids := make([]string, 0, len(rows))
	for id := range rows {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	return ids
}

func (a *App) submitExecution(tx *gorm.DB, r *http.Request, p Principal, myReview bool) (any, error) {
	var body map[string]any
	if e := decode(r, &body); e != nil {
		return nil, e
	}
	return a.submitExecutionBody(tx, p, myReview, body, "QUEUED", "automation.submit")
}
func (a *App) submitExecutionBody(tx *gorm.DB, p Principal, myReview bool, request map[string]any, state, operation string) (any, error) {
	body := dispatchEnvelope(request)
	// Clearance requires the task-specific device and shop binding.
	if mapString(body, "application_id") == clearanceWorkspaceApplication {
		return nil, fail("CLEARANCE_DISPATCH_NOT_READY", 403)
	}
	raw, withSetup := request["browser_setup"]
	if withSetup && (!myReview || p.Kind != "employee" || mapString(body, "task_type") != browserReviewType ||
		!anfActivityScope(mapString(body, "brand_id"), mapString(body, "application_id"))) {
		return nil, fail("PERMISSION_DENIED", 403)
	}
	if basePlatformDelivery && myReview {
		if !a.admittedReviewRequest(tx, body, p.EmployeeID) {
			return nil, fail("PERMISSION_DENIED", 403)
		}
		if state == "QUEUED" && (a.releasedReviewScope(mapString(body, "brand_id"), mapString(body, "application_id")) || a.registeredPilotScope(mapString(body, "brand_id"), mapString(body, "application_id"))) {
			if err := a.lockReleasedImmediateSchedule(tx, body); err != nil {
				return nil, err
			}
			if mapString(body, "task_type") == browserReviewType {
				scope := workspaceScope{module: "P4", brand: mapString(body, "brand_id"), app: mapString(body, "application_id"), service: a.Config.SharedWorkload.ServiceID}
				row, err := findWorkspace(lock(tx).Select("payload"), scope, mapString(body, "task_id"))
				if err != nil {
					return nil, err
				}
				if err := checkBrowserSetupDigest(row.Payload, request); err != nil {
					return nil, err
				}
			}
		}
	}
	source := p.SourceApplication
	if myReview {
		source = "ops-p4-review"
		// A session can only dispatch its already confirmed review. Its principal
		// remains an employee for idempotency, authorization and audit.
		if !a.reviewScopeEnabled(mapString(body, "brand_id"), mapString(body, "application_id")) || !reviewDispatchEnvelope(body) {
			return nil, fail("PERMISSION_DENIED", 403)
		}
		scope := SharedTaskScope{ModuleID: "P4", BrandID: mapString(body, "brand_id"), ApplicationID: mapString(body, "application_id"), TaskID: mapString(body, "task_id")}
		row, err := a.activeReviewBinding(tx, scope)
		if err != nil {
			return nil, err
		}
		if row.EmployeeID != p.EmployeeID {
			return nil, fail("PERMISSION_DENIED", 403)
		}
	}
	expires, e := parseEnvelope(body, "EXECUTION_REQUEST")
	if e != nil {
		return nil, e
	}
	issued, _ := time.Parse(time.RFC3339Nano, mapString(body, "issued_at"))
	if !expires.After(now()) || issued.After(now()) {
		return nil, fail("EXECUTION_EXPIRED", 409)
	}
	appID := mapString(body, "application_id")
	if !validActivityEnvelope(body) || (additionalReviewApplication(appID) &&
		(source != "ops-p4-review" || !reviewDispatchEnvelope(body))) {
		return nil, fail("PERMISSION_DENIED", 403)
	}
	if p.EmployeeID == "" || mapString(body, "source_application") != source {
		return nil, fail("PERMISSION_DENIED", 403)
	}
	if mapString(body, "execution_target") == "SERVER_EPHEMERAL_BROWSER" {
		return nil, fail("B2_SECURITY_APPROVAL_REQUIRED", 403)
	}
	ex := Execution{ID: newID(), SourceApplication: source, EmployeeID: p.EmployeeID, BrandID: mapString(body, "brand_id"), AccountRef: mapString(body, "target_account_ref"), Kind: mapString(body, "execution_target"), Envelope: body, State: state, Revision: 1, ExpiresAt: expires, CreatedAt: now()}
	if mapString(body, "task_type") == browserReviewType {
		if !myReview || !a.releasedReviewScope(ex.BrandID, appID) {
			return nil, fail("PERMISSION_DENIED", 403)
		}
		// The browser uses the employee submission contract but cannot be leased
		// by an employee resource, even if that resource advertises review support.
		ex.Kind = browserReviewKind
	}
	if e := armReauthorize(tx, ex); e != nil {
		return nil, e
	}
	out, err := idem(tx, p, mapString(body, "idempotency_key"), operation, request, func() (any, error) {
		if e := a.linkReviewExecution(tx, ex); e != nil {
			return nil, e
		}
		if e := tx.Create(&ex).Error; e != nil {
			return nil, e
		}
		if withSetup && state == "QUEUED" {
			if err := a.saveBrowserSetup(tx, p, ex.ID, raw); err != nil {
				return nil, err
			}
		}
		if e := audit(tx, p, "automation.execution.submit", ex.BrandID, "", "success", map[string]any{"execution_id": ex.ID}); e != nil {
			return nil, e
		}
		return armReceipt(ex), nil
	})
	return Result{Status: 202, Body: out}, err
}
