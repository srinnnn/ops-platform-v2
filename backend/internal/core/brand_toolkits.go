package core

import (
	"net/http"

	"gorm.io/gorm"
)

// Existing review grants, tasks and recovery records use these identities.
const (
	bioreToolkitBrand = "f394db42f21dc0b14546113c6bad3224"
	bioreToolkitApp   = "p4-biore-review"
	bapeToolkitBrand  = "b3fcfcc319ba669fae2a92780cc62601"
	bapeToolkitApp    = "p4-bape-price-verification"
	anfHcoToolkitApp  = "p4-anf-hco-review"
	anfToolkitBrand   = "e4df136a99874a164cf5910e8f8921c9"
	hcoToolkitBrand   = "ac21743329a6a4f80f7be4438c19c5ef"
)

// Retired catalogue and download URLs retain the original employee and scope
// checks. No request can select an installer or open a storage directory.
func (a *App) denyRetiredToolkit(tx *gorm.DB, r *http.Request, p Principal) (any, error) {
	brand, application := r.PathValue("brand_id"), r.PathValue("application_id")
	denied := fail("PERMISSION_DENIED", http.StatusForbidden)
	if p.Kind != "employee" {
		return nil, denied
	}
	module := "P4"
	switch {
	case application == "" && brand == bioreToolkitBrand:
		application = bioreToolkitApp
	case application == bapePriceApp && brand == bapeToolkitBrand && a.shanghaiSIT(),
		application == sortCollectApp && brand == anfToolkitBrand && a.shanghaiSIT():
		module = "P3"
	case application == bapeToolkitApp && brand == bapeToolkitBrand,
		application == anfHcoToolkitApp && (brand == anfToolkitBrand || brand == hcoToolkitBrand):
	default:
		return nil, denied
	}
	if err := authorize(tx, p, brand, module, application, "view"); err != nil {
		return nil, err
	}
	return nil, denied
}
