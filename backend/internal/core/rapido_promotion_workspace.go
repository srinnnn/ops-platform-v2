package core

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

const (
	rapidoPromotionApp  = "p3-rapido-promotion"
	rapidoPromotionShop = "sit-rapido-review"
	rapidoPromotionPath = "/api/core/v1/rapido/promotions"
)

var rapidoActivityID = regexp.MustCompile("^[a-f0-9]{32}$")

func (a *App) registerRapidoPromotionWorkspace() {
	if a.registeredPilotScope(rapidoSITBrand, rapidoSITApplication) {
		a.Mux.HandleFunc("POST /api/core/v1/service-task-workspaces/{module_id}/{application_id}/{brand_id}/rapido-promotions/{operation}", a.rapidoPlatform)
	}
	// The original synthetic employee adapter remains test-only.
	if a.Config.Mode != "test" || !a.Identity.Synthetic() {
		return
	}
	const item = rapidoPromotionPath + "/{activity}/{version}"
	a.Auth("GET "+rapidoPromotionPath, a.rapidoPromotionWorkspace)
	a.Auth("GET "+item, a.rapidoPromotionWorkspace)
	a.Auth("PUT "+item, a.rapidoPromotionWorkspace)
}

type rapidoPromotionVersion struct {
	ActivityID  string          `json:"activity_id"`
	Version     int64           `json:"version"`
	Standard    json.RawMessage `json:"standard,omitempty"`
	SHA256      string          `json:"standard_sha256"`
	ConfirmedAt time.Time       `json:"confirmed_at"`
	ConfirmedBy string          `json:"confirmed_by"`
	Name        string          `json:"name,omitempty"`
}

// P3 owns business validation. Check only the snapshot envelope and shape
// before hashing it with the same sorted, compact UTF-8 representation as P3.
func readRapidoPromotion(r *http.Request) (string, string, error) {
	invalid := fail("INVALID_RAPIDO_PROMOTION", 422)
	raw, err := io.ReadAll(io.LimitReader(r.Body, workspacePayloadLimit+1))
	if err != nil {
		return "", "", invalid
	}
	if len(raw) > workspacePayloadLimit {
		return "", "", fail("REQUEST_TOO_LARGE", 413)
	}
	var body map[string]any
	if !strictReceiptJSON(raw) || json.Unmarshal(raw, &body) != nil || len(body) != 2 {
		return "", "", invalid
	}
	s, _ := body["standard"].(map[string]any)
	hash, _ := body["standard_sha256"].(string)
	if !validSHA256(hash) || s["schema"] != "rapido-promotion-v1" || s["state"] != "DRAFT" ||
		s["brand_id"] != rapidoSITBrand || s["shop_id"] != rapidoPromotionShop {
		return "", "", invalid
	}
	text := func(v any) bool {
		value, ok := v.(string)
		return ok && value != "" && !strings.ContainsAny(value, "\u2028\u2029")
	}
	stringsRequired := []string{"name", "starts_at", "ends_at", "kind", "scope", "members", "period"}
	flags := []string{"enabled", "time_limit", "allow_coupon", "allow_points", "allow_cash_coupon", "restore_market_price", "allow_red_packet", "allow_balance"}
	// Four scope/schema fields above and two arrays below.
	if len(s) != 4+len(stringsRequired)+len(flags)+2 {
		return "", "", invalid
	}
	for _, key := range stringsRequired {
		if !text(s[key]) {
			return "", "", invalid
		}
	}
	for _, key := range flags {
		if _, ok := s[key].(bool); !ok {
			return "", "", invalid
		}
	}
	tiers, _ := s["tiers"].([]any)
	codes, ok := s["codes"].([]any)
	if !ok || len(tiers) == 0 || utf8.RuneCountInString(s["name"].(string)) > 160 {
		return "", "", invalid
	}
	for _, tier := range tiers {
		pair, _ := tier.(map[string]any)
		if len(pair) != 2 || !text(pair["threshold"]) || !text(pair["value"]) {
			return "", "", invalid
		}
	}
	for _, code := range codes {
		if !text(code) {
			return "", "", invalid
		}
	}
	var canonical bytes.Buffer
	encoder := json.NewEncoder(&canonical)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(s); err != nil {
		return "", "", invalid
	}
	payload := strings.TrimSuffix(canonical.String(), "\n")
	if textHash(payload) != hash {
		return "", "", fail("STANDARD_DIGEST_MISMATCH", 422)
	}
	return payload, s["name"].(string), nil
}

func (a *App) rapidoPromotionWorkspace(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	if a.Config.Mode != "test" || !a.Identity.Synthetic() || p.Kind != "employee" || !validID(p.EmployeeID) {
		return nil, fail("RESOURCE_NOT_FOUND", 404)
	}
	scope := workspaceScope{service: "employee-rapido-promotions-" + rapidoPromotionShop, module: "P3", app: rapidoPromotionApp, brand: rapidoSITBrand}
	if err := scope.authorize(tx, p.EmployeeID, "view"); err != nil {
		return nil, err
	}
	owner := scope.key("employee", p.EmployeeID)
	activity := r.PathValue("activity")
	if activity == "" {
		return listRapidoPromotions(tx, r, p.EmployeeID, owner)
	}
	v := r.PathValue("version")
	version, err := strconv.ParseInt(v, 10, 64)
	if err != nil || version < 1 || strconv.FormatInt(version, 10) != v || !rapidoActivityID.MatchString(activity) || r.URL.RawQuery != "" {
		return nil, fail("INVALID_PROMOTION_VERSION", 422)
	}
	key := scope.key("version", p.EmployeeID, activity, v)
	var requested string
	if r.Method == http.MethodPut {
		if err := scope.authorize(tx, p.EmployeeID, "execute"); err != nil {
			return nil, err
		}
		payload, name, err := readRapidoPromotion(r)
		if err != nil {
			return nil, err
		}
		if version > 1 {
			var prior serviceTaskWorkspace
			prev := scope.key("version", p.EmployeeID, activity, strconv.FormatInt(version-1, 10))
			err := tx.Select("sequence_id").Take(&prior, "task_key = ? AND employee_scope = ? AND employee_id = ?", prev, owner, p.EmployeeID).Error
			if err != nil {
				return nil, authorizationLookup(err, "PREVIOUS_VERSION_REQUIRED", 409)
			}
		}
		requested = textHash(payload)
		summary, err := json.Marshal(rapidoPromotionVersion{ActivityID: activity, Version: version, Name: name, SHA256: requested, ConfirmedBy: p.EmployeeID, ConfirmedAt: now()})
		if err != nil {
			return nil, err
		}
		row := serviceTaskWorkspace{TaskKey: key, OwnerKey: key, EmployeeScope: owner, CreationNonce: newID(), TaskID: activity,
			EmployeeID: p.EmployeeID, IdempotencyKey: v, RequestSHA256: requested, Revision: version, Payload: workspaceJSON(payload), Summary: workspaceJSON(summary)}
		if result := tx.Clauses(clause.OnConflict{DoNothing: true}).Create(&row); result.Error != nil {
			return nil, result.Error
		} else if result.RowsAffected == 1 {
			if err := audit(tx, p, "p3.rapido.promotion.confirm", scope.brand, scope.app, "success", map[string]any{
				"activity_id": activity, "version": version, "shop_id": rapidoPromotionShop, "standard_sha256": requested,
			}); err != nil {
				return nil, err
			}
		}
	}
	var row serviceTaskWorkspace
	if err := tx.Take(&row, "task_key = ? AND employee_scope = ? AND employee_id = ?", key, owner, p.EmployeeID).Error; err != nil {
		return nil, authorizationLookup(err, "RESOURCE_NOT_FOUND", 404)
	}
	result, err := rapidoPromotionSummary(row, p.EmployeeID)
	if err != nil || result.ActivityID != activity || result.Version != version || textHash(string(row.Payload)) != row.RequestSHA256 {
		return nil, fail("STANDARD_INTEGRITY_FAILED", 503)
	}
	if requested != "" && result.SHA256 != requested {
		return nil, fail("IDEMPOTENCY_CONFLICT", 409)
	}
	result.Standard, result.Name = json.RawMessage(row.Payload), ""
	return result, nil
}

func rapidoPromotionSummary(row serviceTaskWorkspace, employee string) (rapidoPromotionVersion, error) {
	var summary rapidoPromotionVersion
	if json.Unmarshal([]byte(row.Summary), &summary) != nil || summary.ActivityID != row.TaskID || summary.Version != row.Revision ||
		summary.ConfirmedBy != employee || summary.ConfirmedAt.IsZero() || summary.Name == "" || len(summary.Standard) != 0 ||
		!validSHA256(summary.SHA256) || summary.SHA256 != row.RequestSHA256 {
		return rapidoPromotionVersion{}, fail("STANDARD_INTEGRITY_FAILED", 503)
	}
	return summary, nil
}

func listRapidoPromotions(tx *gorm.DB, r *http.Request, employee, scope string) (any, error) {
	q := tx.Select("sequence_id", "summary", "task_id", "revision", "request_sha256").Where("employee_scope = ? AND employee_id = ?", scope, employee)
	if r.URL.RawQuery != "" {
		params, err := url.ParseQuery(r.URL.RawQuery)
		cursor, parseErr := strconv.ParseInt(params.Get("cursor"), 10, 64)
		if err != nil || len(params) != 1 || len(params["cursor"]) != 1 || parseErr != nil || cursor < 1 || strconv.FormatInt(cursor, 10) != params.Get("cursor") {
			return nil, fail("INVALID_CURSOR", 422)
		}
		q = q.Where("sequence_id < ?", cursor)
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
	items := make([]rapidoPromotionVersion, 0, len(rows))
	for _, row := range rows {
		summary, err := rapidoPromotionSummary(row, employee)
		if err != nil {
			return nil, err
		}
		items = append(items, summary)
	}
	return map[string]any{"items": items, "next_cursor": next}, nil
}
