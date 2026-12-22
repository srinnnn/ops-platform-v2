package core

import (
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"strings"

	"gorm.io/gorm"
)

const (
	tbChannelWeeklyApp   = "p1-tb-channel-weekly"
	channelWeeklyCatalog = "2026-12-11-evidence-v3"
	channelRulePrefix    = "tb-rules-"
)

func isChannelWeeklyBrand(b Brand, id string) bool {
	name := brandKey(b.Name)
	return b.ID == id && b.VerificationStatus == "VERIFIED" && (name == "toryburch" || name == "tory burch")
}

func (s workspaceScope) channelRule(task string) bool {
	return s.module == "P1" && s.app == tbChannelWeeklyApp && strings.HasPrefix(task, channelRulePrefix)
}

// Rule snapshots are shared within one app, not employee task results. Only
// this reserved ID and exact, non-business envelope can use the shared read.
func channelRuleVersion(row serviceTaskWorkspace) (int, bool) {
	var fields map[string]json.RawMessage
	var version int
	var kind string
	raw := []byte(row.Summary)
	if row.Revision != 1 || !strictReceiptJSON(raw) || json.Unmarshal(raw, &fields) != nil || len(fields) != 2 ||
		json.Unmarshal(fields["kind"], &kind) != nil || kind != "channel_rules" ||
		json.Unmarshal(fields["version"], &version) != nil || version < 2 ||
		row.TaskID != channelRulePrefix+strconv.Itoa(version) {
		return 0, false
	}
	return version, true
}

// Task creation may return a different ID on retry. A rule version,
// however, is bound to its deterministic task ID, including on replay.
func (s workspaceScope) sameWorkspaceRequest(stored serviceTaskWorkspace, in createWorkspaceRequest) bool {
	if stored.RequestSHA256 != in.RequestSHA256 {
		return false
	}
	if s.channelRule(stored.TaskID) || s.channelRule(in.TaskID) {
		return stored.TaskID == in.TaskID
	}
	return true
}

func (s workspaceScope) checkChannelRuleCreate(tx *gorm.DB, row serviceTaskWorkspace) error {
	if !s.channelRule(row.TaskID) {
		return nil
	}
	if err := authorizeAccess(tx, Principal{Kind: "employee", EmployeeID: row.EmployeeID}, s.brand, s.module, s.app, "edit", false); err != nil {
		return err
	}
	version, ok := channelRuleVersion(row)
	if !ok {
		return fail("VALIDATION_ERROR", 422)
	}
	// Version one is bundled with P1. Later publications must follow a
	// committed predecessor. The unique task key elects one publisher.
	if version > 2 {
		prior, err := findWorkspace(tx, s, channelRulePrefix+strconv.Itoa(version-1))
		var api *APIError
		if errors.As(err, &api) && api.Code == "TASK_WORKSPACE_NOT_FOUND" {
			return fail("TASK_WORKSPACE_REVISION_CONFLICT", 409)
		}
		if err != nil {
			return err
		}
		if _, valid := channelRuleVersion(prior); !valid {
			return fail("DEPENDENCY_UNAVAILABLE", 503)
		}
	}
	return nil
}

// A publisher leaving the company does not revoke an already published
// brand rule. Only the exact service scope may load it for an authorized
// employee. The P1 boundary checks the caller, not the former publisher.
func (s workspaceScope) checkChannelRuleRead(tx *gorm.DB) error {
	var b Brand
	if err := authorizationLookup(tx.First(&b, "id = ?", s.brand).Error, "PERMISSION_DENIED", 403); err != nil {
		return err
	}
	if !isChannelWeeklyBrand(b, s.brand) || b.Status != "ACTIVE" {
		return fail("PERMISSION_DENIED", 403)
	}
	var app Application
	if err := authorizationLookup(tx.First(&app, "id = ? AND module_id = ? AND active = ?", s.app, s.module, true).Error, "PERMISSION_DENIED", 403); err != nil {
		return err
	}
	if !contains(app.Actions, "view") || !contains(app.Actions, "dictionary.read") {
		return fail("PERMISSION_DENIED", 403)
	}
	return authorizationLookup(tx.First(&BrandApplication{}, "brand_id = ? AND application_id = ? AND active = ?", s.brand, s.app, true).Error, "PERMISSION_DENIED", 403)
}

// Only the configured workspace identifies the brand. Its current verified
// master record must also match. A short alias alone is not an identity.
func (a *App) tbChannelWeeklyEnabled(brand string) bool {
	grant, ok := a.taskWorkspaceGrants[taskWorkspaceScopeKey{"P1", tbChannelWeeklyApp, brand}]
	return ok && grant.verifier != "" && grant.report == "" && a.Config.SharedWorkload != nil && a.SharedTaskTrust != nil
}

// The base build admits only these two writes. The workspace handler still
// checks the independent verifier, current employee grants and task binding.
func (a *App) admitChannelWeeklyWrite(r *http.Request) bool {
	rest, ok := strings.CutPrefix(r.URL.Path, "/api/core/v1/service-task-workspaces/P1/"+tbChannelWeeklyApp+"/")
	if !ok || r.URL.RawQuery != "" {
		return false
	}
	brand, op, ok := strings.Cut(rest, "/")
	if !ok || !a.tbChannelWeeklyEnabled(brand) {
		return false
	}
	task, item := strings.CutPrefix(op, "tasks/")
	return r.Method == http.MethodPost && op == "tasks" || r.Method == http.MethodPut && item && validID(task)
}

func (s workspaceScope) auditChannelWeeklyChange(tx *gorm.DB, row serviceTaskWorkspace) error {
	if s.app != tbChannelWeeklyApp {
		return nil
	}
	action := "workspace.update"
	if s.channelRule(row.TaskID) {
		action = "channel_weekly.rules.publish"
	} else if row.Revision == 1 {
		action = "workspace.create"
	}
	return audit(tx, Principal{Kind: "service", Subject: s.service, EmployeeID: row.EmployeeID}, action,
		s.brand, s.app, "success", map[string]any{"task_id": row.TaskID, "revision": row.Revision, "service_id": s.service})
}

// Project names only from the pinned platform catalog. UI occurrences,
// reference material and other reports never enter the employee response.
func channelWeeklyDictionary(c platformDictionaryResponse) (any, error) {
	invalid := fail("PLATFORM_DICTIONARY_UNAVAILABLE", 503)
	if c.PlatformID != "tencent-youshu" || c.CatalogVersion != channelWeeklyCatalog ||
		c.CatalogSHA256 != platformDictionaryDigests[channelWeeklyCatalog] {
		return nil, invalid
	}
	uv, paid := make([]string, 24), make([]string, 25)
	found := false
	for _, d := range c.Datasets {
		if d.Locator.ReportID == nil || *d.Locator.ReportID != "916" ||
			d.Locator.ApplicationID == nil || *d.Locator.ApplicationID != "9" {
			continue
		}
		if found {
			return nil, invalid
		}
		found = true
		for _, field := range d.ModelFields {
			var columns []string
			switch field.WidgetID {
			case 35605880:
				columns = uv
			case 35605737:
				columns = paid
			default:
				continue
			}
			pos := field.Position
			if pos < 0 || pos >= len(columns) || columns[pos] != "" || strings.TrimSpace(field.Name) == "" ||
				field.ModelFieldID == nil || field.WidgetFieldID == nil {
				return nil, invalid
			}
			columns[pos] = field.Name
		}
	}
	if !found || contains(uv, "") || contains(paid, "") {
		return nil, invalid
	}
	return map[string]any{"version": c.CatalogVersion, "sha256": c.CatalogSHA256,
		"fields": map[string][]string{"uv": uv, "paid": paid}}, nil
}

func (a *App) registerChannelWeeklyDictionary(c platformDictionaryResponse) {
	a.Auth("GET /api/core/v1/brands/{brand_id}/channel-weekly-dictionary", func(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
		if p.Kind != "employee" {
			return nil, fail("PERMISSION_DENIED", 403)
		}
		brand := r.PathValue("brand_id")
		if !validID(brand) || r.URL.RawQuery != "" {
			return nil, fail("VALIDATION_ERROR", 422)
		}
		if !a.tbChannelWeeklyEnabled(brand) {
			return nil, fail("RESOURCE_NOT_FOUND", 404)
		}
		for _, action := range []string{"view", "dictionary.read"} {
			if err := authorizeAccess(tx, p, brand, "P1", tbChannelWeeklyApp, action, false); err != nil {
				return nil, err
			}
		}
		return channelWeeklyDictionary(c)
	})
}
