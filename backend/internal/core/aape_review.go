package core

import (
	"os"
	"regexp"
)

const aapeReviewApp = "p4-aape-price-verification"

var aapeShopNumber = regexp.MustCompile("^[1-9][0-9]{0,29}$")

// This identifies the configured merchant only. The workspace, employee grant,
// device scope and closure proof remain independently required.
func aapeRegisteredShop(brand string) (string, string) {
	if !ritualsTaskID.MatchString(brand) || brand != os.Getenv("OPS_P4_AAPE_BRAND_ID") {
		return "", ""
	}
	switch brand {
	case bapeToolkitBrand, bioreToolkitBrand, anfToolkitBrand, hcoToolkitBrand, ritualsPriceAuditBrand, columbiaSITBrand, rapidoSITBrand:
		return "", ""
	}
	shop := os.Getenv("OPS_P4_AAPE_SHOP_ID")
	if !aapeShopNumber.MatchString(shop) || shop == "22" {
		return "", ""
	}
	return shop, "aape"
}
