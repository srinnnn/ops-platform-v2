package core

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"gorm.io/gorm"
)

const rapidoPlatformPath = "/api/core/v1/service-task-workspaces/{module_id}/{application_id}/{brand_id}/rapido-promotions/{operation}"

var rapidoRule = regexp.MustCompile("^[1-9][0-9]{0,31}$")

// Functions validates the business payload. Core owns the employee boundary,
// immutable confirmations, task leases, comparison version fence and audit.
type promotionRequest struct {
	Employee string          `json:"employee_id"`
	Module   string          `json:"module"`
	Rule     string          `json:"rule_id"`
	Task     string          `json:"task_id"`
	Claim    string          `json:"claim_id"`
	Reason   string          `json:"reason"`
	Ticket   string          `json:"ticket"`
	Version  int64           `json:"version"`
	Hash     string          `json:"standard_sha256"`
	Payload  json.RawMessage `json:"payload"`
}

type promotionStore struct {
	db      *gorm.DB
	service workspaceScope
	user    Principal
}

func (a *App) rapidoPlatform(w http.ResponseWriter, r *http.Request) {
	s, ok := a.authorizedWorkspace(w, r)
	if !ok {
		return
	}
	if s.module != "P4" || s.app != rapidoSITApplication || s.brand != rapidoSITBrand || !a.registeredPilotScope(s.brand, s.app) {
		a.error(w, fail("PERMISSION_DENIED", 403))
		return
	}
	var in promotionRequest
	if err := decodeWorkspace(w, r, &in); err != nil {
		a.error(w, err)
		return
	}
	if !validID(in.Employee) || r.URL.RawQuery != "" || in.Version < 0 || in.Rule != "" && !rapidoRule.MatchString(in.Rule) {
		a.error(w, fail("VALIDATION_ERROR", 422))
		return
	}
	if len(in.Payload) > 0 {
		if err := validateWorkspaceJSON(in.Payload, json.RawMessage("{}")); err != nil {
			a.error(w, err)
			return
		}
		if !strictReceiptJSON(in.Payload) {
			a.error(w, fail("VALIDATION_ERROR", 422))
			return
		}
	}
	op := r.PathValue("operation")
	ctx, cancel := context.WithTimeout(r.Context(), uploadDBTimeout)
	defer cancel()
	var body any
	err := coreTransaction(a.DB.WithContext(ctx), func(tx *gorm.DB) error {
		// Serialize this employee's mutations, including first confirmation
		// when no version exists to lock. No merchant I/O runs in the transaction.
		switch op {
		case "current", "template", "history", "reports", "task", "stored":
		default:
			var employee Employee
			if err := lock(tx).Select("id").Take(&employee, "id = ?", in.Employee).Error; err != nil {
				return authorizationLookup(err, "PERMISSION_DENIED", 403)
			}
		}
		store := promotionStore{tx, s, Principal{Kind: "employee", EmployeeID: in.Employee}}
		var err error
		body, err = store.run(op, in)
		return err
	})
	if err != nil {
		a.error(w, err)
		return
	}
	a.respond(w, Result{Status: 200, Body: body})
}

func (s promotionStore) run(op string, in promotionRequest) (any, error) {
	switch op {
	case "task", "claim", "complete", "fail":
		return s.reader(op, in)
	case "catalog":
		if in.Module == "P3" || in.Module == "P4" {
			return s.start(in.Module, "")
		}
	case "stored":
		if err := s.allow(in.Module, false); err != nil {
			return nil, err
		}
		return s.stored(in.Module)
	case "capture":
		if in.Rule != "" {
			return s.start("P4", in.Rule)
		}
	case "reports":
		if in.Rule != "" {
			if err := s.allow("P4", false); err != nil {
				return nil, err
			}
			return s.reports(in.Rule)
		}
	case "current", "template", "history", "open", "preview", "confirm":
		if in.Rule != "" {
			if err := s.allow("P3", op == "open" || op == "preview" || op == "confirm"); err != nil {
				return nil, err
			}
			return s.standard(op, in)
		}
	}
	return nil, fail("VALIDATION_ERROR", 422)
}

func promotionApp(module string) string {
	if module == "P3" {
		return rapidoPromotionApp
	}
	return rapidoSITApplication
}

func (s promotionStore) allow(module string, write bool) error {
	if module != "P3" && module != "P4" {
		return fail("PERMISSION_DENIED", 403)
	}
	if err := authorizeAccess(s.db, s.user, s.service.brand, module, promotionApp(module), "view", false); err != nil {
		return err
	}
	if write {
		return authorizeAccess(s.db, s.user, s.service.brand, module, promotionApp(module), "execute", false)
	}
	return nil
}

func (s promotionStore) log(module, op, status string, details map[string]any) error {
	details["shop_id"] = rapidoPromotionShop
	return audit(s.db, s.user, strings.ToLower(module)+".rapido.promotion."+op, s.service.brand, promotionApp(module), status, details)
}

func (s promotionStore) key(kind string, parts ...string) string {
	return s.service.key("rapido-platform-v1:"+kind, append([]string{rapidoPromotionShop, rapidoPromotionApp, s.user.EmployeeID}, parts...)...)
}

func (s promotionStore) rows(scope string) *gorm.DB {
	return s.db.Where("employee_id = ? AND employee_scope = ?", s.user.EmployeeID, scope)
}

func (s promotionStore) save(row serviceTaskWorkspace, summary any, payload json.RawMessage) error {
	raw, err := json.Marshal(summary)
	if err != nil {
		return err
	}
	if err := validateWorkspaceJSON(payload, raw); err != nil {
		return err
	}
	row.Summary, row.Payload = workspaceJSON(raw), workspaceJSON(payload)
	row.RequestSHA256 = textHash(row.TaskKey + "\n" + string(raw) + "\n" + string(payload))
	if row.SequenceID == 0 {
		row.EmployeeID, row.OwnerKey, row.CreationNonce = s.user.EmployeeID, row.TaskKey, newID()
		if row.Revision == 0 {
			row.Revision = 1
		}
		return s.db.Create(&row).Error
	}
	r := s.db.Model(&serviceTaskWorkspace{}).Where("employee_id = ?", s.user.EmployeeID).
		Where("task_key = ? AND revision = ?", row.TaskKey, row.Revision).
		Updates(map[string]any{"summary": row.Summary, "payload": row.Payload, "request_sha256": row.RequestSHA256, "revision": row.Revision + 1, "employee_scope": row.EmployeeScope})
	if r.Error != nil {
		return r.Error
	}
	if r.RowsAffected != 1 {
		return fail("REVISION_CONFLICT", 409)
	}
	return nil
}

func readPromotionRow(row serviceTaskWorkspace, dst any) error {
	if textHash(row.TaskKey+"\n"+string(row.Summary)+"\n"+string(row.Payload)) != row.RequestSHA256 ||
		json.Unmarshal([]byte(row.Summary), dst) != nil {
		return fail("PROMOTION_INTEGRITY_FAILED", 503)
	}
	return nil
}

type promotionSnapshot struct {
	Version     int64           `json:"version"`
	Hash        string          `json:"standard_sha256"`
	Ticket      string          `json:"ticket,omitempty"`
	Catalog     string          `json:"catalog,omitempty"`
	Deadline    *time.Time      `json:"deadline,omitempty"`
	ConfirmedAt *time.Time      `json:"confirmed_at,omitempty"`
	ConfirmedBy string          `json:"confirmed_by,omitempty"`
	Record      json.RawMessage `json:"record,omitempty"`
	Payload     json.RawMessage `json:"payload,omitempty"`
}

// Snapshot payload is kept out of the indexed summary and not returned in history.
func (s promotionStore) snapshot(rule string, version int64) (*promotionSnapshot, error) {
	q := s.rows(s.key("standards", rule)).Where("task_id = ?", rule)
	if version != 0 {
		q = q.Where("revision = ?", version)
	}
	var row serviceTaskWorkspace
	err := q.Order("revision DESC").Take(&row).Error
	if errors.Is(err, gorm.ErrRecordNotFound) && version == 0 {
		return nil, nil
	}
	if err != nil {
		return nil, authorizationLookup(err, "RESOURCE_NOT_FOUND", 404)
	}
	var item promotionSnapshot
	if err := readPromotionRow(row, &item); err != nil {
		return nil, err
	}
	if item.Version != row.Revision || item.ConfirmedAt == nil || item.ConfirmedBy != s.user.EmployeeID ||
		row.TaskKey != s.key("standard", rule, strconv.FormatInt(item.Version, 10)) {
		return nil, fail("PROMOTION_INTEGRITY_FAILED", 503)
	}
	item.Payload = json.RawMessage(row.Payload)
	return &item, nil
}

func (s promotionStore) history(rule string) (any, error) {
	var rows []serviceTaskWorkspace
	if err := s.rows(s.key("standards", rule)).Select("summary", "revision").Order("revision DESC").Find(&rows).Error; err != nil {
		return nil, err
	}
	result := make([]promotionSnapshot, 0, len(rows))
	for _, row := range rows {
		var item promotionSnapshot
		if json.Unmarshal([]byte(row.Summary), &item) != nil || item.Version != row.Revision || item.ConfirmedBy != s.user.EmployeeID ||
			item.ConfirmedAt == nil || len(item.Payload) > 0 {
			return nil, fail("PROMOTION_INTEGRITY_FAILED", 503)
		}
		result = append(result, item)
	}
	return map[string]any{"items": result}, nil
}

func (s promotionStore) standard(op string, in promotionRequest) (any, error) {
	if op == "history" {
		return s.history(in.Rule)
	}
	version := int64(0)
	if op == "current" {
		version = in.Version
	}
	current, err := s.snapshot(in.Rule, version)
	if err != nil {
		return nil, err
	}
	result := map[string]any{"current": current}
	if op == "current" {
		return result, nil
	}
	if op == "confirm" && current != nil && in.Version == current.Version && in.Hash == current.Hash {
		return result, nil // lost HTTP response, never create another version
	}
	catalog, scope, err := s.activity("P3", in.Rule)
	if err != nil {
		return nil, err
	}
	result["scope"] = scope
	if op == "template" {
		return result, nil
	}
	key := s.key("draft", in.Rule)
	var row serviceTaskWorkspace
	err = s.rows(s.key("drafts")).Take(&row, "task_key = ?", key).Error
	var draft promotionSnapshot
	if errors.Is(err, gorm.ErrRecordNotFound) {
		row = serviceTaskWorkspace{TaskKey: key, TaskID: in.Rule, EmployeeScope: s.key("drafts"), IdempotencyKey: in.Rule}
	} else if err != nil {
		return nil, err
	} else if err = readPromotionRow(row, &draft); err != nil {
		return nil, err
	}
	next := int64(1)
	if current != nil {
		next = current.Version + 1
	}
	stamp := now()
	if op == "open" {
		// Supersede the previous preview before parsing the next workbook.
		deadline := stamp.Add(30 * time.Minute)
		draft = promotionSnapshot{Version: next, Ticket: newID(), Catalog: catalog, Deadline: &deadline}
		result["ticket"] = draft.Ticket
		return result, s.save(row, draft, json.RawMessage("{}"))
	}
	if draft.Deadline == nil || !stamp.Before(*draft.Deadline) || draft.Catalog != catalog || draft.Version != next {
		return nil, fail("REVISION_CONFLICT", 409)
	}
	if op == "preview" {
		if draft.Ticket != in.Ticket || draft.Hash != "" || !validSHA256(in.Hash) || len(in.Payload) == 0 {
			return nil, fail("REVISION_CONFLICT", 409)
		}
		var envelope struct {
			Record json.RawMessage `json:"record"`
		}
		if json.Unmarshal(in.Payload, &envelope) != nil || len(envelope.Record) == 0 {
			return nil, fail("VALIDATION_ERROR", 422)
		}
		draft.Hash, draft.Record = in.Hash, envelope.Record
		if current != nil && current.Hash == in.Hash {
			draft.Version = current.Version
		}
		result["version"] = draft.Version
		return result, s.save(row, draft, in.Payload)
	}
	if draft.Hash == "" || draft.Hash != in.Hash || draft.Version != in.Version {
		return nil, fail("REVISION_CONFLICT", 409)
	}
	confirmed := promotionSnapshot{Version: next, Hash: in.Hash, ConfirmedAt: &stamp, ConfirmedBy: in.Employee, Record: draft.Record}
	id := strconv.FormatInt(next, 10)
	insert := serviceTaskWorkspace{TaskKey: s.key("standard", in.Rule, id), TaskID: in.Rule, EmployeeScope: s.key("standards", in.Rule), IdempotencyKey: id, Revision: next}
	if err := s.save(insert, confirmed, json.RawMessage(row.Payload)); err != nil {
		return nil, err
	}
	if err := s.log("P3", "confirm", "success", map[string]any{"rule_id": in.Rule, "version": next, "standard_sha256": in.Hash}); err != nil {
		return nil, err
	}
	confirmed.Payload = json.RawMessage(row.Payload)
	return map[string]any{"current": confirmed}, nil
}
