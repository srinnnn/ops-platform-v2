package core

import (
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"reflect"
	"sort"
	"strings"
	"unicode"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

// BrandSearchClaim is a unique normalized name reservation, not another brand.
// Shared historical combinations are reserved to their explicitly named pair.
type BrandSearchClaim struct {
	Key   string `gorm:"column:key_hash;primaryKey;size:64"`
	Owner string `gorm:"index;size:128"`
}

func brandKey(s string) string { return strings.ToLower(strings.Join(strings.Fields(s), " ")) }
func brandText(s string) bool {
	if !checkName(s) {
		return false
	}
	for _, r := range s {
		if unicode.IsControl(r) {
			return false
		}
	}
	return true
}

// The deployment supplies triples of alias and both display names. Neither the
// incoming brand nor existing search results can nominate a new member.
var sharedNames = readSharedNames(os.Getenv("OPS_CORE_SHARED_NAMES"))

func readSharedNames(raw string) map[string][]string {
	var rows [][]string
	if len(raw) > 32768 || json.Unmarshal([]byte(raw), &rows) != nil {
		return nil
	}
	result := map[string][]string{}
	for _, row := range rows {
		if len(row) != 3 || !brandText(row[0]) || !brandText(row[1]) || !brandText(row[2]) {
			return nil
		}
		key, first, second := brandKey(row[0]), brandKey(row[1]), brandKey(row[2])
		if first == second || key == first || key == second || result[key] != nil {
			return nil
		}
		result[key] = []string{first, second}
	}
	for _, members := range result {
		if result[members[0]] != nil || result[members[1]] != nil {
			return nil
		}
	}
	return result
}

func combinationMembers(key string) []string {
	if members := sharedNames[key]; members != nil {
		return members
	}
	// Unregistered compact joint names cannot be claimed as an ordinary alias.
	if left, right, ok := strings.Cut(key, "&"); ok && left != "" && right != "" &&
		left == strings.TrimSpace(left) && right == strings.TrimSpace(right) {
		return []string{}
	}
	return nil
}
func brandClaims(row Brand) (map[string]string, error) {
	claims := map[string]string{}
	add := func(s string, alias bool) error {
		k := brandKey(s)
		if !brandText(s) {
			return fail("VALIDATION_ERROR", 422)
		}
		owner := row.ID
		if members := combinationMembers(k); members != nil {
			if !alias || !contains(members, brandKey(row.Name)) {
				return fail("VALIDATION_ERROR", 422)
			}
			owner = "combination:" + digest(k)
		}
		claims[digest(k)] = owner
		return nil
	}
	if e := add(row.Name, false); e != nil {
		return nil, e
	}
	if row.OfficialName != nil {
		if e := add(*row.OfficialName, false); e != nil {
			return nil, e
		}
	}
	if len(row.Aliases) > 50 {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	seen := map[string]bool{}
	for _, s := range row.Aliases {
		k := brandKey(s)
		if seen[k] {
			return nil, fail("VALIDATION_ERROR", 422)
		}
		seen[k] = true
		if e := add(s, true); e != nil {
			return nil, e
		}
	}
	if row.VerificationStatus != "VERIFIED" && row.VerificationStatus != "PENDING" {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	return claims, nil
}
func reserveBrandClaims(tx *gorm.DB, row Brand) error {
	claims, e := brandClaims(row)
	if e != nil {
		return e
	}
	// Atomic unique insert followed by owner readback; never check-then-insert.
	keys := []string{}
	for key := range claims {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	for _, key := range keys {
		owner := claims[key]
		claim := BrandSearchClaim{Key: key, Owner: owner}
		if e = tx.Clauses(clause.OnConflict{DoNothing: true}).Create(&claim).Error; e != nil {
			return e
		}
		var actual BrandSearchClaim
		if e = tx.First(&actual, "key_hash = ?", key).Error; e != nil {
			return e
		}
		if actual.Owner != owner {
			return fail("BRAND_NAME_CONFLICT", 409)
		}
	}
	// Release obsolete names only in this write transaction. Shared reservations
	// stay reserved to the approved pair even when no brand currently uses them.
	return tx.Where("owner = ? AND key_hash NOT IN ?", row.ID, keys).Delete(&BrandSearchClaim{}).Error
}

func (b Brand) MarshalJSON() ([]byte, error) {
	type stored Brand
	status := "DISABLED"
	if b.Status == "ACTIVE" {
		status = "ENABLED"
	}
	verified := b.VerificationStatus
	if verified == "" {
		verified = "PENDING"
	}
	if b.Aliases == nil {
		b.Aliases = []string{}
	}
	return json.Marshal(struct {
		stored
		DisplayName  string `json:"display_name"`
		BrandStatus  string `json:"brand_status"`
		Verification string `json:"verification_status"`
	}{stored(b), b.Name, status, verified})
}

type brandCreateRequest struct {
	Name               *string         `json:"name"`
	DisplayName        *string         `json:"display_name"`
	OfficialName       *string         `json:"official_name"`
	Aliases            json.RawMessage `json:"aliases"`
	VerificationStatus string          `json:"verification_status"`
}
type brandPatchRequest struct {
	Name        *string `json:"name"`
	DisplayName *string `json:"display_name"`
	// RawMessage distinguishes omitted from explicit null (clear official name).
	OfficialName       json.RawMessage `json:"official_name"`
	Aliases            json.RawMessage `json:"aliases"`
	VerificationStatus *string         `json:"verification_status"`
	Status             *string         `json:"status"`
	BrandStatus        *string         `json:"brand_status"`
	Expected           int64           `json:"expected_revision"`
	Reason             string          `json:"reason"`
}

func brandDisplay(name, display *string) (string, error) {
	if name == nil && display == nil {
		return "", fail("VALIDATION_ERROR", 422)
	}
	if name != nil && display != nil && *name != *display {
		return "", fail("VALIDATION_ERROR", 422)
	}
	if display != nil {
		return *display, nil
	}
	return *name, nil
}
func brandInternalStatus(value string) (string, error) {
	switch value {
	case "ACTIVE", "ENABLED":
		return "ACTIVE", nil
	case "INACTIVE", "DISABLED":
		return "INACTIVE", nil
	}
	return "", fail("VALIDATION_ERROR", 422)
}
func brandAudit(tx *gorm.DB, r *http.Request, p Principal, action string, before *Brand, after Brand) error {
	rid := serverRequestID(r)
	if rid == "" {
		return fail("DEPENDENCY_UNAVAILABLE", 503)
	}
	return audit(tx, p, action, after.ID, "", "success", map[string]any{"before": before, "after": after, "revision": after.Revision, "request_id": rid})
}
func (a *App) createBrand(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	if e := requireAdmin(tx, p); e != nil {
		return nil, e
	}
	var b brandCreateRequest
	if e := decode(r, &b); e != nil {
		return nil, e
	}
	name, e := brandDisplay(b.Name, b.DisplayName)
	if e != nil {
		return nil, e
	}
	if b.VerificationStatus == "" {
		b.VerificationStatus = "PENDING"
	}
	aliases := []string{}
	if b.Aliases != nil {
		if e := json.Unmarshal(b.Aliases, &aliases); e != nil || aliases == nil {
			return nil, fail("VALIDATION_ERROR", 422)
		}
	}
	out, e := idem(tx, p, r.Header.Get("Idempotency-Key"), "brands:create", b, func() (any, error) {
		row := Brand{ID: newID(), Name: name, Status: "INACTIVE", Epoch: 1, Revision: 1, OfficialName: b.OfficialName, Aliases: aliases, VerificationStatus: b.VerificationStatus}
		if e := reserveBrandClaims(tx, row); e != nil {
			return nil, e
		}
		if e := tx.Create(&row).Error; e != nil {
			return nil, e
		}
		if e := brandAudit(tx, r, p, "BRAND_CREATED", nil, row); e != nil {
			return nil, e
		}
		if len(row.Aliases) > 0 {
			if e := brandAudit(tx, r, p, "BRAND_ALIAS_UPDATED", nil, row); e != nil {
				return nil, e
			}
		}
		return row, nil
	})
	return Result{Status: 201, Body: out}, e
}
func (a *App) patchBrand(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	if e := requireAdmin(tx, p); e != nil {
		return nil, e
	}
	var b brandPatchRequest
	if e := decode(r, &b); e != nil {
		return nil, e
	}
	if b.Expected < 1 || !mgReason(b.Reason) || (b.Name == nil && b.DisplayName == nil && b.Status == nil && b.BrandStatus == nil && b.OfficialName == nil && b.Aliases == nil && b.VerificationStatus == nil) {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	bid := r.PathValue("brand_id")
	return idem(tx, p, r.Header.Get("Idempotency-Key"), "brand:update:"+bid, b, func() (any, error) {
		var row Brand
		if e := mgFind(tx, &row, "id = ?", bid); e != nil {
			return nil, e
		}
		if e := revision(row.Revision, b.Expected); e != nil {
			return nil, e
		}
		before := row
		if b.Name != nil || b.DisplayName != nil {
			name, e := brandDisplay(b.Name, b.DisplayName)
			if e != nil {
				return nil, e
			}
			row.Name = name
		}
		if b.OfficialName != nil {
			var official *string
			if e := json.Unmarshal(b.OfficialName, &official); e != nil {
				return nil, fail("VALIDATION_ERROR", 422)
			}
			row.OfficialName = official
		}
		if b.Aliases != nil {
			var aliases []string
			if e := json.Unmarshal(b.Aliases, &aliases); e != nil || aliases == nil {
				return nil, fail("VALIDATION_ERROR", 422)
			}
			row.Aliases = aliases
		}
		if b.VerificationStatus != nil {
			row.VerificationStatus = *b.VerificationStatus
		}
		if row.VerificationStatus == "" {
			row.VerificationStatus = "PENDING"
		}
		if b.Status != nil || b.BrandStatus != nil {
			v := b.Status
			if v == nil {
				v = b.BrandStatus
			}
			status, e := brandInternalStatus(*v)
			if e != nil {
				return nil, e
			}
			if b.Status != nil && b.BrandStatus != nil {
				other, e := brandInternalStatus(*b.BrandStatus)
				if e != nil || other != status {
					return nil, fail("VALIDATION_ERROR", 422)
				}
			}
			if status == "INACTIVE" && row.Status != "INACTIVE" {
				row.Epoch++
			}
			row.Status = status
		}
		if e := reserveBrandClaims(tx, row); e != nil {
			return nil, e
		}
		row.Revision++
		if e := saveRevision(tx, &row); e != nil {
			return nil, e
		}
		action := "BRAND_UPDATED"
		if before.Status == "ACTIVE" && row.Status == "INACTIVE" {
			action = "BRAND_DISABLED"
		}
		if e := brandAudit(tx, r, p, action, &before, row); e != nil {
			return nil, e
		}
		if !reflect.DeepEqual(before.Aliases, row.Aliases) {
			if e := brandAudit(tx, r, p, "BRAND_ALIAS_UPDATED", &before, row); e != nil {
				return nil, e
			}
		}
		return row, nil
	})
}
func brandMatches(b Brand, query string) bool {
	q := brandKey(query)
	if q == "" {
		return true
	}
	// Historical combinations match exactly, never substring or inferred grouping.
	if members := combinationMembers(q); members != nil {
		if !contains(members, brandKey(b.Name)) {
			return false
		}
		for _, alias := range b.Aliases {
			if brandKey(alias) == q {
				return true
			}
		}
		return false
	}
	if strings.Contains(brandKey(b.Name), q) {
		return true
	}
	if b.OfficialName != nil && strings.Contains(brandKey(*b.OfficialName), q) {
		return true
	}
	for _, alias := range b.Aliases {
		if combinationMembers(brandKey(alias)) == nil && strings.Contains(brandKey(alias), q) {
			return true
		}
	}
	return false
}
func brandSearchQuery(r *http.Request) (string, error) {
	if _, e := managementQuery(r, "q", "limit", "cursor"); e != nil {
		return "", e
	}
	q := r.URL.Query().Get("q")
	if len([]rune(q)) > 200 {
		return "", fail("VALIDATION_ERROR", 422)
	}
	return q, nil
}
func filterBrandSearch(rows []Brand, q string) []Brand {
	out := []Brand{}
	for _, b := range rows {
		if brandMatches(b, q) {
			out = append(out, b)
		}
	}
	return out
}
func (a *App) brandDetail(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	if r.URL.RawQuery != "" {
		return nil, fail("VALIDATION_ERROR", 422)
	}
	if e := requireAdmin(tx, p); e == nil {
		var b Brand
		err := mgFind(tx, &b, "id = ?", r.PathValue("brand_id"))
		return b, err
	} else {
		var api *APIError
		if !errors.As(e, &api) || api.Code != "PERMISSION_DENIED" {
			return nil, e
		}
	}
	return mgBrandAccess(tx, p, r.PathValue("brand_id"))
}
