"""Trusted deployment scope shared by the AAPE worker and Functions."""
import os
import re


APP = "p4-aape-price-verification"
OTHER_BRANDS = {
    "b3fcfcc319ba669fae2a92780cc62601", "f394db42f21dc0b14546113c6bad3224",
    "e4df136a99874a164cf5910e8f8921c9", "ac21743329a6a4f80f7be4438c19c5ef",
    "6fda585d42e1e842fcdc26a34888c3be", "842552234f8c9496f6c55ba2359ae221",
    "44fb5b8cf9f4700a8ca57bd06605377e",
}


def registration():
    brand = os.getenv("OPS_P4_AAPE_BRAND_ID", "")
    shop = os.getenv("OPS_P4_AAPE_SHOP_ID", "")
    if (not re.fullmatch("[a-f0-9]{32}", brand) or brand in OTHER_BRANDS
            or not re.fullmatch("[1-9][0-9]{0,29}", shop) or shop == "22"):
        raise ValueError("AAPE_REGISTRATION_REQUIRED")
    return brand, shop


def validate_scope(row):
    brand, shop = registration()
    expected = dict(tool="aape", brand="AAPE", application_id=APP, operation="price_review",
                    brand_id=brand, shop_id=shop, workspace_secret_env="OPS_P4_AAPE_WORKSPACE_SECRET")
    if (any(row.get(k) != v for k, v in expected.items())
            or set(row) - expected.keys() - {"label", "store_name", "contract_version"}
            or not all(isinstance(row.get(k), str) and row[k].strip() for k in ("store_name", "contract_version"))):
        raise ValueError("INVALID_AAPE_SCOPE")
