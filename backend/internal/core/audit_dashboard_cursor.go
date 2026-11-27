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
	"regexp"
	"strconv"
	"strings"
	"time"

	"gorm.io/gorm"
)

const auditCursorTTL = 10 * time.Minute

type AuditDashboardConfig struct {
	ActiveCursorKey        string            `json:"active_cursor_key"`
	CursorKeyRefs          map[string]string `json:"cursor_key_refs"`
	VerifiedBusinessActors bool              `json:"verified_business_actors"`
}

func configuredAuditCursorKeys(c Config, vault SecretStore, uacKeys map[string][]byte) (map[string][]byte, error) {
	if c.AuditDashboard == nil {
		return nil, nil
	}
	var reserved [][]byte
	if c.HA != nil {
		sign, enc, err := haKeys(c, vault)
		if err != nil {
			return nil, err
		}
		reserved = append(reserved, sign, enc)
	}
	for _, key := range uacKeys {
		reserved = append(reserved, key)
	}
	return loadAuditCursorKeys(c, vault, reserved...)
}

func loadAuditCursorKeys(c Config, vault SecretStore, reserved ...[]byte) (map[string][]byte, error) {
	cfg := c.AuditDashboard
	if cfg == nil {
		return nil, nil
	}
	if vault == nil || cfg.CursorKeyRefs[cfg.ActiveCursorKey] == "" || len(cfg.CursorKeyRefs) > 8 {
		return nil, errors.New("AUDIT_CURSOR_KEY_CONFIGURATION_INVALID")
	}
	keys := make(map[string][]byte, len(cfg.CursorKeyRefs))
	for version, ref := range cfg.CursorKeyRefs {
		if !validID(version) || len(version) > 32 || strings.Contains(version, ".") || !validID(ref) ||
			ref == c.DatabaseSecretRef || ref == c.ClientSecretRef ||
			strings.HasPrefix(ref, "oauth-") || strings.HasPrefix(ref, "session-") ||
			(c.HA != nil && (ref == c.HA.SigningSecretRef || ref == c.HA.EncryptionSecretRef)) {
			return nil, errors.New("AUDIT_CURSOR_KEY_CONFIGURATION_INVALID")
		}
		for _, uacRef := range c.UACDomainAccountKeyRefs {
			if ref == uacRef {
				return nil, errors.New("AUDIT_CURSOR_KEY_CONFIGURATION_INVALID")
			}
		}
		raw, err := vault.Get(ref)
		if err != nil {
			return nil, fail("SECRET_UNAVAILABLE", 503)
		}
		key, err := base64.StdEncoding.Strict().DecodeString(raw)
		if err != nil || len(key) != 32 {
			return nil, errors.New("AUDIT_CURSOR_KEY_INVALID")
		}
		for _, other := range reserved {
			if hmac.Equal(key, other) {
				return nil, errors.New("AUDIT_CURSOR_KEY_REUSED")
			}
		}
		for _, other := range keys {
			if hmac.Equal(key, other) {
				return nil, errors.New("AUDIT_CURSOR_KEY_REUSED")
			}
		}
		keys[version] = key
	}
	return keys, nil
}

func auditCursorFingerprint(keys map[string][]byte) map[string]string {
	out := make(map[string]string, len(keys))
	for version, key := range keys {
		out[version] = textHash(string(key))
	}
	return out
}

type auditChronologicalQuery struct {
	Filters auditEventFilters
	From    time.Time
	To      time.Time
	Status  string
	Limit   int
}

var auditTimeFormat = regexp.MustCompile(`^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,6})?(Z|[+-]([01][0-9]|2[0-3]):[0-5][0-9])$`)

func parseAuditChronologicalQuery(q url.Values, filters auditEventFilters) (auditChronologicalQuery, error) {
	invalid := fail("VALIDATION_ERROR", 422)
	if err := validateAuditDashboardQuery(q, "sort", "occurred_from", "occurred_to", "status", "brand_id", "actor_id", "application_id", "limit", "cursor"); err != nil {
		return auditChronologicalQuery{}, err
	}
	from, to := q.Get("occurred_from"), q.Get("occurred_to")
	if q.Get("sort") != "occurred_at_desc" || !auditTimeFormat.MatchString(from) || !auditTimeFormat.MatchString(to) {
		return auditChronologicalQuery{}, invalid
	}
	start, startErr := time.Parse(time.RFC3339Nano, from)
	end, endErr := time.Parse(time.RFC3339Nano, to)
	minDBTime := time.Date(1000, 1, 1, 0, 0, 0, 0, time.UTC)
	if startErr != nil || endErr != nil || start.Before(minDBTime) || end.UTC().Year() > 9999 || !end.After(start) || end.Sub(start) > 31*24*time.Hour {
		return auditChronologicalQuery{}, invalid
	}
	status := q.Get("status")
	if status != "" && !contains([]string{"success", "failed", "cancelled", "partial"}, status) {
		return auditChronologicalQuery{}, invalid
	}
	limit := 50
	if raw := q.Get("limit"); raw != "" {
		n, err := strconv.Atoi(raw)
		if err != nil || n < 1 || n > 100 {
			return auditChronologicalQuery{}, invalid
		}
		limit = n
	}
	return auditChronologicalQuery{Filters: filters, From: start.UTC(), To: end.UTC(), Status: status, Limit: limit}, nil
}

type auditCursorPosition struct {
	Context   string    `json:"q"`
	Occurred  time.Time `json:"t"`
	ID        string    `json:"id"`
	ExpiresAt int64     `json:"exp"`
}

func auditCursorContext(q auditChronologicalQuery, p Principal) string {
	return digest([]any{p.Kind, p.EmployeeID, p.Subject, q.Filters.brandID, q.Filters.actorID,
		q.Filters.applicationID, q.From, q.To, q.Status, q.Limit, "occurred_at_desc"})
}

func auditCursorSignature(key []byte, signed string) []byte {
	mac := hmac.New(sha256.New, key)
	mac.Write([]byte("ops-core:audit-chronological-cursor:v1:" + signed))
	return mac.Sum(nil)
}

func (a *App) encodeAuditCursor(pos auditCursorPosition) (string, error) {
	version := a.Config.AuditDashboard.ActiveCursorKey
	key := a.auditCursorKeys[version]
	if len(key) == 0 {
		return "", fail("DEPENDENCY_UNAVAILABLE", 503)
	}
	payload, err := json.Marshal(pos)
	if err != nil {
		return "", err
	}
	signed := "a1." + version + "." + base64.RawURLEncoding.EncodeToString(payload)
	return signed + "." + base64.RawURLEncoding.EncodeToString(auditCursorSignature(key, signed)), nil
}

func (a *App) decodeAuditCursor(token, context string, at time.Time) (auditCursorPosition, error) {
	invalid := fail("CURSOR_INVALID", 422)
	if len(token) > 2048 {
		return auditCursorPosition{}, invalid
	}
	parts := strings.Split(token, ".")
	if len(parts) != 4 || parts[0] != "a1" {
		return auditCursorPosition{}, invalid
	}
	key := a.auditCursorKeys[parts[1]]
	encoding := base64.RawURLEncoding.Strict()
	sig, err := encoding.DecodeString(parts[3])
	if len(key) == 0 || err != nil || !hmac.Equal(sig, auditCursorSignature(key, strings.Join(parts[:3], "."))) {
		return auditCursorPosition{}, invalid
	}
	raw, err := encoding.DecodeString(parts[2])
	var pos auditCursorPosition
	if err != nil || json.Unmarshal(raw, &pos) != nil || pos.Context != context || !validID(pos.ID) ||
		pos.Occurred.IsZero() || at.UnixMicro() >= pos.ExpiresAt {
		return auditCursorPosition{}, invalid
	}
	return pos, nil
}

func hasAuditChronologicalOptions(raw string) bool {
	for _, field := range strings.Split(raw, "&") {
		key, _, _ := strings.Cut(field, "=")
		decoded, err := url.QueryUnescape(key)
		if err == nil && contains([]string{"sort", "occurred_from", "occurred_to", "status"}, decoded) {
			return true
		}
	}
	return false
}

func auditQueryContext(r *http.Request) (context.Context, context.CancelFunc) {
	return context.WithTimeout(r.Context(), auditDashboardTimeout)
}

func (a *App) readChronologicalAuditEvents(db *gorm.DB, r *http.Request, p Principal, params url.Values, filters auditEventFilters) (any, error) {
	q, err := parseAuditChronologicalQuery(params, filters)
	if err != nil {
		return nil, err
	}
	if a.Config.AuditDashboard == nil || len(a.auditCursorKeys) == 0 {
		return nil, fail("DEPENDENCY_UNAVAILABLE", 503)
	}
	ctx, cancel := auditQueryContext(r)
	defer cancel()
	db = db.WithContext(ctx)
	cursorContext := auditCursorContext(q, p)
	at := now()
	id := auditByteOrder(db, "id")
	query := filters.apply(db.Model(&AuditEvent{})).Where("occurred_at >= ? AND occurred_at < ?", q.From, q.To)
	if q.Status != "" {
		query = query.Where("status = ?", q.Status)
	}
	if raw := params.Get("cursor"); raw != "" {
		after, err := a.decodeAuditCursor(raw, cursorContext, at)
		if err != nil {
			return nil, err
		}
		position := after.Occurred.UTC()
		// Give both planners an explicit seek bound before comparing tied IDs.
		query = query.Where("occurred_at <= ? AND (occurred_at < ? OR (occurred_at = ? AND "+id+" < ?))",
			position, position, position, after.ID)
	}
	rows := make([]AuditEvent, 0, q.Limit+1)
	if err := query.Order("occurred_at DESC, " + id + " DESC").Limit(q.Limit + 1).Find(&rows).Error; err != nil {
		return nil, err
	}
	var next *string
	if len(rows) > q.Limit {
		rows = rows[:q.Limit]
		last := rows[len(rows)-1]
		encoded, err := a.encodeAuditCursor(auditCursorPosition{Context: cursorContext, Occurred: last.OccurredAt.UTC(),
			ID: last.ID, ExpiresAt: at.Add(auditCursorTTL).UnixMicro()})
		if err != nil {
			return nil, err
		}
		next = &encoded
	}
	return map[string]any{"items": rows, "next_cursor": next}, nil
}
