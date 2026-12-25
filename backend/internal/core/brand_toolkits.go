package core

import (
	"encoding/json"
	"net/http"
	"os"
	"regexp"
	"strings"

	"gorm.io/gorm"
)

// Scope identities are supplied by the platform deployment, never by a caller,
// a storefront payload, or the list of grants being checked. Reading this
// registry does not itself issue a grant, enroll a device or select a secret.
type reviewProfile struct {
	Role, BrandID, ApplicationID, ShopID, Label, VerifierRef, Environment, Code string
}

func (p reviewProfile) workspace() TaskWorkspaceScope {
	return TaskWorkspaceScope{ModuleID: "P4", BrandID: p.BrandID, ApplicationID: p.ApplicationID, VerifierRef: p.VerifierRef}
}

var reviewProfiles = readReviewProfiles(os.Getenv("OPS_CORE_REVIEW_PROFILES"))
var profileCode = regexp.MustCompile("^[A-Z][A-Z0-9]{0,31}$")

func readReviewProfiles(raw string) map[string]reviewProfile {
	var profiles []reviewProfile
	d := json.NewDecoder(strings.NewReader(raw))
	d.DisallowUnknownFields()
	if len(raw) > 32768 || !uniquePresetJSON([]byte(raw)) || d.Decode(&profiles) != nil {
		return nil
	}
	out := map[string]reviewProfile{}
	seen := map[string]bool{}
	for _, item := range profiles {
		switch item.Role {
		case "primary", "partner", "export", "coupon", "workbook", "document", "legacy":
		default:
			return nil
		}
		if _, ok := out[item.Role]; ok || !validUploadKey(item.BrandID) || !validID(item.ApplicationID) ||
			!validID(item.ShopID) || !brandText(item.Label) || !beeSecretReference.MatchString(item.VerifierRef) ||
			!beeScopedWorkspaceName.MatchString(item.Environment) || !profileCode.MatchString(item.Code) {
			return nil
		}
		for _, key := range []string{"id:" + item.BrandID, "shop:" + item.ShopID, "ref:" + item.VerifierRef, "env:" + item.Environment, "code:" + item.Code} {
			if seen[key] {
				return nil
			}
			seen[key] = true
		}
		if seen["app:"+item.ApplicationID] && item.Role != "partner" && item.Role != "primary" {
			return nil
		}
		seen["app:"+item.ApplicationID] = true
		out[item.Role] = item
	}
	first, second := out["primary"], out["partner"]
	if first.ApplicationID != second.ApplicationID {
		return nil
	}
	for role, p := range out {
		if role != "primary" && role != "partner" && p.ApplicationID == first.ApplicationID {
			return nil
		}
	}
	return out
}

// Retired catalogue and download URLs retain the original employee and scope
// checks. No request can select an installer or open a storage directory.
func (a *App) denyRetiredToolkit(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	brand, application := r.PathValue("brand_id"), r.PathValue("application_id")
	denied := fail("PERMISSION_DENIED", http.StatusForbidden)
	if p.Kind != "employee" {
		return nil, denied
	}
	switch {
	case application == "" && brand == reviewProfiles["legacy"].BrandID:
		application = reviewProfiles["legacy"].ApplicationID
	case application == reviewProfiles["export"].ApplicationID && brand == reviewProfiles["export"].BrandID,
		application == reviewProfiles["primary"].ApplicationID && (brand == reviewProfiles["primary"].BrandID || brand == reviewProfiles["partner"].BrandID):
	default:
		return nil, denied
	}
	if err := authorize(tx, p, brand, "P4", application, "view"); err != nil {
		return nil, err
	}
	return nil, denied
}
