"""Local P3 preview only. No HTTP registration, merchant client or durable state."""

from copy import deepcopy
from hashlib import sha256
import json

from .coupon_preview import coupon_preview
from .sale_preview import sale_preview
from .validation import PreviewError, fields, text, timestamp


def _fingerprint(value):
    raw = json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)
    return sha256(raw.encode("utf-8")).hexdigest()


def _check_scope(data, brand, shop, field):
    if data["brand"] != brand or data["shop"] != shop:
        raise PreviewError("PROMOTION_SCOPE_MISMATCH", field)


def _template_columns(template, sale):
    """Match actual field names; never reuse a column letter from an SOP screenshot."""
    headers = template["headers"]
    if not isinstance(headers, list) or not all(h is None or isinstance(h, str) for h in headers):
        raise PreviewError("INVALID_TEMPLATE_HEADERS", "template.headers")
    if sale:
        sheet = "SPU批量编辑"
        labels = {"plu": "*商品编码", "price": "销售价", "banner": "banner系列(多选)"}
    else:
        sheet = "商品SKU模板"
        labels = {"plu": "*商品编码\n（请使用文本格式）", "sku": "SKU编码"}
    if template["sheet"] != sheet or any(headers.count(label) != 1 for label in labels.values()):
        raise PreviewError("VERIFY_TEMPLATE", "template")
    return {key: headers.index(label) + 1 for key, label in labels.items()}


def _template_preview(template, sale, result):
    # Only propose cells. Omitted SPU fields are kept by the merchant template.
    columns = _template_columns(template, sale)
    batches = {"banner": [], "price": []} if sale else {"whole_plu": []}
    if not result["issues"]:
        for row in result["rows"]:
            item = {"source_row": row["source_row"], "plu": row["plu"]}
            if not sale:
                # A replacement needs the full list, including unchanged PLUs.
                batches["whole_plu"].append(item)
                continue
            if row["state"] != "CHANGED":
                continue
            if row["before_banners"] != row["after_banners"]:
                batches["banner"].append({**item, "banner": ",".join(row["after_banners"])})
            if row["current_price"] != row["target_price"]:
                batches["price"].append({**item, "price": row["target_price"]})
    return {"sheet": template["sheet"], "columns": columns, "cell_format": "TEXT",
            "headers_sha256": _fingerprint(template["headers"]), "batches": batches}


def promotion_preview(request, *, brand, shop, template=None):
    """Compute from normalized input. Caller supplies the expected scope separately."""
    if brand not in ("AAPE", "BAPE"):
        raise PreviewError("UNSUPPORTED_BRAND", "brand")
    text(shop, "shop")
    fields(request, "request", ("brand", "shop", "name", "kind", "settings", "snapshot"))
    _check_scope(request, brand, shop, "request")
    snapshot = fields(request["snapshot"], "snapshot", ("brand", "shop", "observed_at", "data"))
    _check_scope(snapshot, brand, shop, "snapshot")
    timestamp(snapshot["observed_at"], "snapshot.observed_at")
    name = text(request["name"], "name")
    kind = request["kind"]
    if kind == "SALE":
        result = sale_preview(request["settings"], snapshot["data"])
    elif kind in ("COUPON", "LADDER"):
        result = coupon_preview(request["settings"], snapshot["data"], ordinary=kind == "COUPON")
    else:
        raise PreviewError("UNSUPPORTED_PROMOTION", "kind")
    if template is not None:
        fields(template, "template", ("brand", "shop", "sheet", "headers"))
        _check_scope(template, brand, shop, "template")
        result["template"] = _template_preview(template, kind == "SALE", result)
    result.update(
        brand=brand, shop=shop, kind=kind, name=name, observed_at=snapshot["observed_at"],
        source="SUPPLIED_SNAPSHOT", writes_performed=0,
        status="NEEDS_INPUT" if result["issues"] else "PREVIEW_READY",
        summary={"input_rows": len(result["rows"]), "issues": len(result["issues"])},
        input_sha256=_fingerprint(request),
    )
    result["preview_sha256"] = _fingerprint(result)
    return deepcopy(result)
