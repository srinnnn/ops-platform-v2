"""Fixed scope and workbook roles for the Columbia review service."""

COLUMBIA_BRAND_ID = "44fb5b8cf9f4700a8ca57bd06605377e"
APPLICATION_ID = "p4-columbia-review"
SHOP_ID = "sit-columbia-review"
SCOPE = (COLUMBIA_BRAND_ID, APPLICATION_ID)
EXECUTION_CONTRACT = "columbia-review-v2"
STANDARD_LIMIT = 10 * 1024**2
COLLECTION = {"coupon", "web"}
ROLES = {
    "legacy": {"brand", "platform"},
    "direct": {"brand", "second", "platform", "master"},
    "membership": {"brand", "platform", "master"},
    "fixed-price": {"brand", "platform"},
    "fixed-price-custom": {"brand", "platform"},
    "coupon": {"brand"},
    "web": {"brand"},
}
