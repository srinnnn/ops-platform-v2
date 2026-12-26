"""Translate the operator's activity workbook into P3 comparison inputs."""

from datetime import datetime
import re

from ..domain import BAPE_BRAND_ID, SHOP_ID
from .validation import PreviewError, promotion_plu, promotion_text
from .xlsx import WorkbookError, read_tables


_KIND = {"COUPON": "普通券", "LADDER": "阶梯券", "SALE": "折扣专区", "PRICE": "调价直降"}
_CHANNEL = {"小程序": "MINI_PROGRAM", "线下门店": "OFFLINE"}
_UNIT = {"金额": "AMOUNT", "件数": "COUNT"}
_BENEFIT = {"减元": "REDUCTION", "打折": "DISCOUNT"}
_VISIBILITY = {"是": True, "否": False}
_EMPTY_TAGS = "【已核实无标签】"
_NAV = ("折扣分层", "标签名称", "导航标题", "微信图片", "是否显示")
_GROUP = ("折扣分层", "性别", "分类")
_PLU = ("商品编码", "SKU编码")


def _layout(kind):
    if not isinstance(kind, str) or kind not in _KIND:
        raise WorkbookError("请重新选择活动类型。")
    sheets = {"活动设置": ("项目", "填写内容", "填写说明")}
    if kind == "PRICE":
        sheets.update({
            "调价清单": ("商品编码", "SKU编码", "目标售价"),
            "原价快照": ("商品编码", "SKU编码", "商品ID", "SKU ID", "销售价", "吊牌价", "SKU状态", "价格类型"),
        })
    elif kind == "SALE":
        sheets.update({
            "参活商品": ("商品编码", *_GROUP, "目标售价", "商品状态", "原售价", "原标签"),
            "分区小类": (*_GROUP, "小类标签"),
            "标签对照": ("标签名称", "属性值编号"),
            "新导航": _NAV, "原导航": (*_NAV, "原链接"),
        })
    else:
        sheets.update({"档位": ("门槛", "优惠值"), "参活商品": _PLU, "原清单": _PLU})
    return sheets


def _fields(kind):
    # Only these historical settings are fixed by the activity type.
    fields = {
        "品牌": "BAPE", "中台范围": BAPE_BRAND_ID, "活动类型": _KIND[kind],
        "活动名称": "", "资料核对时间": "",
    }
    if kind == "PRICE":
        fields["调价粒度"] = ""
    elif kind == "SALE":
        fields.update({"活动标签": "", "专区标签": "", "标签属性编号": "", "原导航数量": "",
                       "分区核对": "按小类匹配", "导航核对": "分区和小类"})
    else:
        fields.update({"发放方式": "非公开太阳码", "商品范围": "整款全部规格",
                       "领取开始": "", "领取截止": "", "付款开始": "", "付款截止": "",
                       "发行量": "", "每人限领": "", "门槛单位": "", "优惠方式": "", "活动操作": "",
                       "原活动编号": "", "原清单版本": "", "原商品总数": ""})
        if kind == "COUPON":
            fields.update({"使用渠道": "", "门槛单位": "金额"})
    return fields


_CHOICES = {
    "调价粒度": ("PLU", "SKU"),
    "优惠方式": tuple(_BENEFIT), "使用渠道": tuple(_CHANNEL), "门槛单位": tuple(_UNIT),
    "活动操作": ("新建", "替换商品清单"),
}


def _positive(value, field, *, minimum=1, maximum=10_000_000):
    if re.fullmatch(r"[0-9]{1,8}", str(value)) and minimum <= int(value) <= maximum:
        return int(value)
    raise WorkbookError(f"{field}请填写 {minimum} 至 {maximum} 的整数。")


def _time(values, field):
    value = values[field]
    if isinstance(value, str) and re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}[ T][0-9]{2}:[0-9]{2}(:[0-9]{2})?", value):
        try:
            return datetime.fromisoformat(value).isoformat() + "+08:00"
        except ValueError:
            pass
    raise WorkbookError(f"「活动设置」的「{field}」请按 2026-05-01 09:00:00 格式填有效的北京时间。")


def _settings(rows, fields):
    values = {}
    for n, row in rows:
        key, value = row["项目"], row["填写内容"]
        if key not in fields or key in values:
            raise WorkbookError(f"「活动设置」第 {n} 行项目不符或重复，请对照模板。")
        fixed = fields[key]
        if key == "中台范围" and value == SHOP_ID:
            fixed = SHOP_ID
        if fixed and value != fixed:
            raise WorkbookError(f"「活动设置」的「{key}」与当前范围或活动要求不符，请核对原表和店铺。")
        if key in _CHOICES and value not in _CHOICES[key]:
            raise WorkbookError(f"「活动设置」的「{key}」请选择{'或'.join(_CHOICES[key])}。")
        values[key] = value
    if set(values) != set(fields):
        raise WorkbookError("「活动设置」缺少项目，请保留模板中的全部项目。")
    return values


def _text(row, field, location, *, optional=False):
    value = row[field]
    if not isinstance(value, str) or not (value or optional):
        raise WorkbookError(f"{location}的「{field}」请用文本格式填写。")
    return value


def _plu(row, where, seen):
    if row.get("SKU编码", "") != "":
        raise WorkbookError(f"{where}指定了规格。仅支持整款参与，请核实后清空 SKU编码。")
    try:
        code = promotion_plu(row["商品编码"], "plu")
    except PreviewError:
        raise WorkbookError(f"{where}的商品编码无效。请用文本填写完整编码，保留前导零。") from None
    if code in seen:
        raise WorkbookError(f"{where}商品编码重复，请保留一行。")
    seen.add(code)
    return code


def _products(tables, sheet):
    seen = set()
    for number, row in tables[sheet]:
        where = f"「{sheet}」第 {number} 行"
        yield number, row, where, _plu(row, where, seen)


def _coupon(values, tables, kind):
    settings = {
        "claim": {"start": _time(values, "领取开始"), "end": _time(values, "领取截止")},
        "use": {"start": _time(values, "付款开始"), "end": _time(values, "付款截止")},
        "quantity": _positive(values["发行量"], "发行量"),
        "per_person": _positive(values["每人限领"], "每人限领"),
        "distribution": "PRIVATE_QR", "scope": "ALL_SKUS", "unit": _UNIT[values["门槛单位"]],
        "benefit": _BENEFIT[values["优惠方式"]], "tiers": [],
        "products": [{"source_row": n, "plu": code} for n, _, _, code in _products(tables, "参活商品")],
    }
    if kind == "COUPON":
        settings["channel"] = _CHANNEL[values["使用渠道"]]
    if not tables["档位"] or (kind == "COUPON" and len(tables["档位"]) != 1):
        raise WorkbookError("「档位」普通券请填一档，阶梯券至少填一档。")
    for n, row in tables["档位"]:
        threshold = str(row["门槛"])
        if settings["unit"] == "COUNT":
            threshold = _positive(threshold, f"「档位」第 {n} 行门槛")
        settings["tiers"].append({"threshold": threshold, "value": str(row["优惠值"])})
    previous = {code: n for n, _, _, code in _products(tables, "原清单")}
    if values["活动操作"] == "新建":
        if previous or any(values[key] != "" for key in ("原活动编号", "原清单版本", "原商品总数")):
            raise WorkbookError("新建活动请清空原活动编号、原清单版本、原商品总数和「原清单」。")
        return settings, {}
    activity = _text(values, "原活动编号", "「活动设置」")
    settings["replace_activity"] = activity
    if not previous and values["原清单版本"] == values["原商品总数"] == "":
        return settings, {}  # No baseline. P3 marks every difference unknown and blocks export.
    version = _text(values, "原清单版本", "「活动设置」")
    if _positive(values["原商品总数"], "原商品总数", maximum=10_000) != len(previous):
        raise WorkbookError("「原清单」款数与原商品总数不符，请核对完整清单。")
    return settings, {"previous": {"activity": activity, "version": version, "scope": "ALL_SKUS",
                                    "plu_codes": list(previous), "source_rows": list(previous.values())}}


def _label(value, where):
    try:
        return promotion_text(value, "label")
    except PreviewError:
        raise WorkbookError(f"{where}名称缺失或无效，请检查逗号、空格和清除标记。") from None


def _group(row, where):
    return {"zone": _label(row["折扣分层"], where), "gender": _text(row, "性别", where),
            "category": _text(row, "分类", where)}


def _menus(tables, sheet):
    for n, row in tables[sheet]:
        where = f"「{sheet}」第 {n} 行"
        if row["是否显示"] not in _VISIBILITY:
            raise WorkbookError(f"{where}的「是否显示」请填是或否。")
        item = {"zone": _label(row["折扣分层"], where), "banner": _label(row["标签名称"], where),
                "title": _text(row, "导航标题", where), "image_ref": _text(row, "微信图片", where),
                "visible": _VISIBILITY[row["是否显示"]]}
        if sheet == "原导航":
            item["link"] = _text(row, "原链接", where)
        yield item


def _sale(values, tables):
    if _positive(values["原导航数量"], "原导航数量", minimum=0, maximum=10_000) != len(tables["原导航"]):
        raise WorkbookError("「原导航」行数和原导航数量不符，请核实完整导航。")
    settings = {
        "activity_banner": _label(values["活动标签"], "活动标签"),
        "sale_banner": _label(values["专区标签"], "专区标签"),
        "groups": [], "targets": [], "navigation": list(_menus(tables, "新导航")),
    }
    data = {"attribute_id": _text(values, "标签属性编号", "「活动设置」", optional=True),
            "values": [], "products": [], "navigation": list(_menus(tables, "原导航"))}
    for n, row in tables["标签对照"]:
        where = f"「标签对照」第 {n} 行"
        if row["标签名称"] == _EMPTY_TAGS:
            raise WorkbookError(f"{where}请使用真实的标签名称。")
        data["values"].append({"name": _label(row["标签名称"], where),
                               "id": _text(row, "属性值编号", where, optional=True)})
    for n, row in tables["分区小类"]:
        where = f"「分区小类」第 {n} 行"
        settings["groups"].append({**_group(row, where), "subcategory": _label(row["小类标签"], where)})
    for n, row, where, code in _products(tables, "参活商品"):
        settings["targets"].append({"source_row": n, "plu": code, **_group(row, where),
                                    "target_price": _text(row, "目标售价", where, optional=True)})
        product = {"plu": code, "status": row["商品状态"],
                   "current_price": _text(row, "原售价", where, optional=True)}
        old = _text(row, "原标签", where, optional=True)
        if old:
            product["banners"] = [] if old == _EMPTY_TAGS else [
                _label(tag, where + "的原标签") for tag in re.split("[,，]", old)]
        data["products"].append(product)
    return settings, data


def _direct(values, tables, observed):
    grain = values["调价粒度"]
    targets = []
    for n, row in tables["调价清单"]:
        where = f"「调价清单」第 {n} 行"
        if grain == "PLU" and row["SKU编码"] != "":
            raise WorkbookError(f"{where}为整款调价，请清空 SKU编码。")
        product = _text(row, "商品编码", where)
        targets.append({"source_row": n, "code": product if grain == "PLU" else _text(row, "SKU编码", where),
                        "product_code": product, "target_price": str(row["目标售价"])})
    prices = [
        dict(product_code=row["商品编码"], sku_code=row["SKU编码"], product_id=row["商品ID"],
             sku_id=row["SKU ID"], sale_price=str(row["销售价"]), tag_price=str(row["吊牌价"]),
             sku_status=row["SKU状态"], price_type=row["价格类型"])
        for _, row in tables["原价快照"]
    ]
    return dict(mode="DIRECT", grain=grain, targets=targets,
                snapshot=dict(brand_id=BAPE_BRAND_ID, observed_at=observed, prices=prices))


def read_workbook(raw, kind):
    tables = read_tables(raw, _layout(kind))
    values = _settings(tables["活动设置"], _fields(kind))
    name = _text(values, "活动名称", "「活动设置」")
    observed = _time(values, "资料核对时间")
    if kind == "PRICE":
        return name, observed, _direct(values, tables, observed), {}
    if not tables["参活商品"]:
        raise WorkbookError("请在「参活商品」填写完整商品清单。")
    settings, data = _sale(values, tables) if kind == "SALE" else _coupon(values, tables, kind)
    return name, observed, settings, data
