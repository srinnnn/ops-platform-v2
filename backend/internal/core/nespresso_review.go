package core

import (
	"os"
	"regexp"
)

const nespressoReviewApp = "p4-nespresso-price-review"

var nespressoShopNumber = regexp.MustCompile("^[1-9][0-9]{0,29}$")

// This identifies the configured merchant only. The workspace, employee grant,
// device scope and closure proof remain independently required.
func nespressoRegisteredShop(brand string) (string, string) {
	if !ritualsTaskID.MatchString(brand) || brand != os.Getenv("OPS_P4_NESPRESSO_BRAND_ID") ||
		brand == os.Getenv("OPS_P4_AAPE_BRAND_ID") {
		return "", ""
	}
	switch brand {
	case bapeToolkitBrand, bioreToolkitBrand, anfToolkitBrand, hcoToolkitBrand, ritualsPriceAuditBrand, columbiaSITBrand, rapidoSITBrand:
		return "", ""
	}
	shop := os.Getenv("OPS_P4_NESPRESSO_SHOP_ID")
	if !nespressoShopNumber.MatchString(shop) {
		return "", ""
	}
	return shop, "nespresso"
}
