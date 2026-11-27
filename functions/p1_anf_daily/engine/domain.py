from datetime import timedelta, timezone

STORE_NAME = "ANF微信小程序旗舰店"
BRAND_STORES = {"ANF": STORE_NAME, "HCO": "HCO微信小程序旗舰店"}
SHANGHAI = timezone(timedelta(hours=8), "Asia/Shanghai")


class ReviewError(ValueError):
    """Invalid workbook or business input; never a successful empty result."""


def store_for_brand(brand: str) -> str:
    if brand not in BRAND_STORES:
        raise ReviewError("品牌必须为 ANF 或 HCO")
    return BRAND_STORES[brand]


def normalize_product_code(value: object) -> str:
    if not isinstance(value, str) or not value.strip() or value.startswith("#"):
        raise ReviewError("商品编号必须是非空文本，不能使用数值、空值或公式错误")
    return value.strip()
