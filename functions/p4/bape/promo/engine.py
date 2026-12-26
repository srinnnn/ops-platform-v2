"""Pure, scoped workbook comparisons. A confirmation always re-parses the same bytes."""

from hashlib import sha256

from ...core_files import digest
from ..domain import BAPE_BRAND_ID, SHOP_ID
from .coupon_preview import coupon_preview
from .price_preview import price_preview
from .sale_preview import sale_preview
from .validation import PreviewError
from .workbook import read_workbook
from .xlsx import WorkbookError

APPLICATION_ID = "p3-bape-promo"
SCOPE = BAPE_BRAND_ID, APPLICATION_ID

MESSAGES = {
    "INVALID_PRICE": "金额必须大于零，最多保留两位小数。请核对售价或档位。",
    "INVALID_DISCOUNT": "折数必须大于 0 且小于 10。",
    "INVALID_WINDOW": "截止时间必须晚于开始时间，请核对领取和付款时段。",
    "INVALID_QUANTITY_OR_LIMIT": "发行量最多 1000 万张，每人限领不能超过发行量。",
    "THRESHOLDS_NOT_INCREASING": "请按门槛从低到高填写档位，不能重复。",
    "REDUCTION_EXCEEDS_THRESHOLD": "减免金额不能超过对应门槛金额。",
    "AMBIGUOUS_SALE_GROUP": "请核对分区小类，同一小类不能属于多个分区。",
    "SALE_GROUP_ROLE_CONFLICT": "分区、小类和通用标签不能混用，请核对标签。",
    "AMBIGUOUS_SALE_NAVIGATION": "导航重复，请核对分区和对应标签。",
    "INVALID_PRODUCT_CODE": "商品编码须为 13 位大写字母或数字，请保留前导零。",
    "INVALID_SKU_CODE": "SKU 编码须为 14 至 64 位大写字母或数字。",
    "SKU_PRODUCT_CONFLICT": "SKU 编码应以所属商品编码开头，请核对调价清单。",
    "INVALID_SNAPSHOT_IDENTITY": "请核对原价快照的商品编码、SKU 编码和编号。",
    "INVALID_LIST": "请核对清单是否为空或超过 10000 行。",
    "CLAIM_AFTER_EXPIRY": "领取截止晚于付款截止，请调整活动时间。",
    "PREVIOUS_PRODUCTS_UNKNOWN": "请补齐原活动的清单、版本和商品总数。",
    "BANNER_GROUP_CONFLICT": "存在其他分区的标签，请核实原标签和分区。",
    "BANNER_VALUE_MISSING": "找不到标签，请补全标签对照。",
    "BANNER_VALUE_ID_MISSING": "请填写正确的标签属性值编号。",
    "BANNER_ATTRIBUTE_ID_MISSING": "请核对标签属性编号。",
    "AMBIGUOUS_BANNER_VALUE": "标签或编号重复，请核对标签对照。",
    "NAVIGATION_LINK_MISMATCH": "原链接指向其他标签，请纠正后再预览。",
    "NAVIGATION_LINK_UNKNOWN": "原链接无法匹配标签，请核对链接及属性编号。",
    "NAVIGATION_GROUP_CONFLICT": "导航标签已被其他分区使用，请核对分区。",
    "NAVIGATION_MISSING": "请补齐分区和小类的新导航。",
    "UNRELATED_NAVIGATION": "导航与本次分区无关，请核对新导航。",
    "PRODUCT_STATUS_UNKNOWN": "请核对商品状态。",
    "PRODUCT_IN_WAREHOUSE": "商品在仓库中，请核对参活范围。",
    "ORIGINAL_BANNERS_UNKNOWN": "请补齐原标签，无标签时填写【已核实无标签】。",
    "SALE_GROUP_MISSING": "请核对折扣分层、性别和分类对应的小类。",
    "INVALID_CURRENT_PRICE": "原售价无效，请填写正金额，最多两位小数。",
    "INVALID_TARGET_PRICE": "目标售价无效，请填写正金额，最多两位小数。",
    "TARGET_SKU_DUPLICATE": "调价编码重复，请只保留一行。",
    "NOT_FOUND": "未匹配到商品，请核对原价快照。",
    "BACKEND_IDENTITY_CONFLICT": "商品与 SKU 编号不一致或重复，请核对原价快照。",
    "SKU_STATUS_OR_PRICE_TYPE_UNSUPPORTED": "请核对 SKU，仅支持启用中的标准价格。",
    "BACKEND_PRICE_INVALID": "请核对原售价和吊牌价，须为正金额且最多两位小数。",
}


def preview(raw: bytes, kind: str, employee: str) -> dict:
    try:
        name, observed, settings, snapshot = read_workbook(raw, kind)
        if kind == "PRICE":
            result = price_preview(settings, BAPE_BRAND_ID)
        elif kind == "SALE":
            result = sale_preview(settings, snapshot)
        else:
            result = coupon_preview(settings, snapshot, ordinary=kind == "COUPON")
    except PreviewError as exc:
        raise WorkbookError(MESSAGES.get(exc.code, "请核对原表的必填项、编码和金额格式。")) from exc
    for issue in result["issues"]:
        issue["message"] = MESSAGES.get(issue["reason"], "请核对商品和标签后重新预览。")
    summary = result.setdefault("summary", {"input_rows": len(result["rows"]), "issues": len(result["issues"])})
    if kind == "SALE":
        summary["changed_products"] = sum(row["state"] == "CHANGED" for row in result["rows"])
    elif result.get("delta"):
        summary.update({key: len(items) for key, items in result["delta"].items()})
    result.update(brand_id=BAPE_BRAND_ID, application_id=APPLICATION_ID, shop_id=SHOP_ID,
                  name=name, kind=kind, observed_at=observed, read_only=True,
                  file_sha256=sha256(raw).hexdigest(), status="NEEDS_INPUT" if result["issues"] else "PREVIEW_READY")
    result["preview_sha256"] = digest([employee, result])
    return result
