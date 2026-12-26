from datetime import timedelta, timezone

from ..domain import ReviewError

APPLICATION_ID = "p1-af-hco-daily"
BRAND_STORES = {"ANF": "ANF微信小程序旗舰店", "HCO": "HCO微信小程序旗舰店"}
SHANGHAI = timezone(timedelta(hours=8), "Asia/Shanghai")


def store_for_brand(brand: str) -> str:
    if brand not in BRAND_STORES:
        raise ReviewError("请确认 AF 或 HCO 店铺")
    return BRAND_STORES[brand]
