"""Translate operator templates into P3 inputs and generate review-only workbooks."""

from datetime import datetime
import re

from openpyxl.worksheet.datavalidation import DataValidation

from .promotion_xlsx import WorkbookError, new_book, read_tables, table, workbook_bytes
from .validation import PreviewError, promotion_plu, promotion_text


_KIND = {"COUPON": "普通券", "LADDER": "阶梯券", "SALE": "折扣专区"}
_CHANNEL = {"小程序": "MINI_PROGRAM", "线下门店": "OFFLINE"}
_UNIT = {"金额": "AMOUNT", "件数": "COUNT"}
_BENEFIT = {"减元": "REDUCTION", "打折": "DISCOUNT"}
_VISIBILITY = {"是": True, "否": False}
_EMPTY_TAGS = "【已核实无标签】"
_DATE_HINT = "北京时间，按 2026-05-01 09:00:00 格式填文本。"
_NAV = ("折扣分层", "标签名称", "导航标题", "微信图片", "是否显示")
_GROUP = ("折扣分层", "性别", "分类")
_PLU = ("商品编码", "SKU编码")


def _layout(kind):
    if not isinstance(kind, str) or kind not in _KIND:
        raise WorkbookError("请重新选择活动类型。")
    sheets = {"活动设置": ("项目", "填写内容", "填写说明")}
    if kind == "SALE":
        sheets.update({
            "参活商品": ("商品编码", *_GROUP, "目标售价", "商品状态", "原售价", "原标签"),
            "分区小类": (*_GROUP, "小类标签"),
            "标签对照": ("标签名称", "属性值编号"),
            "新导航": _NAV, "原导航": (*_NAV, "原链接"),
        })
    else:
        sheets.update({"档位": ("门槛", "优惠值"), "参活商品": _PLU, "原清单": _PLU})
    return sheets


def _fields(brand, shop, kind):
    if (brand not in ("AAPE", "BAPE") or not isinstance(shop, str) or not 1 <= len(shop) <= 160
            or shop != shop.strip() or not shop.isprintable()):
        raise WorkbookError("当前品牌范围无效，请返回工作台重新选择。")
    # Pre-filled fields are fixed. Blank fields are the only operator inputs on this sheet.
    fields = {
        "品牌": (brand, "仅供生成待核对文件，未提交店铺。按顺序填写浅蓝色单元格和后续工作表。"),
        "中台范围": (shop, "对应当前工作台品牌。请仅使用本品牌当次核对的资料。"),
        "活动类型": (_KIND[kind], "不要改动预填项和表头。编码、编号及售价均按文本粘贴，保留前导零。"),
        "活动名称": ("", "填写本次活动的名称。"),
        "资料核对时间": ("", _DATE_HINT),
    }
    if kind == "SALE":
        fields.update({
            "活动标签": ("", "本次活动的标签名称。「参活商品」填销售中或仓库中，并填明确的原售价和目标售价。"),
            "专区标签": ("", f"专区的通用标签。原标签用逗号分隔，确认没有时填{_EMPTY_TAGS}。"),
            "标签属性编号": ("", "填写店内 Banner 属性编号。「标签对照」逐行列出所有新旧标签及其属性值编号。"),
            "原导航数量": ("", "「原导航」的完整条数，已核实无原导航填 0。请保留原链接。"),
            "分区核对": ("按小类匹配", "「分区小类」用折扣分层、性别和分类定位小类。不同分区请用不同的小类标签。"),
            "导航核对": ("分区和小类", "「新导航」分区和小类各一行。分区标签与折扣分层同名。填微信图片引用，是否显示填是或否。"),
        })
    else:
        fields.update({
            "发放方式": ("非公开太阳码", "只核对领取方式，不生成领券码。"),
            "商品范围": ("整款全部规格", "「参活商品」填本次参加的全部商品编码。SKU编码列留空，不含排除商品。"),
            "领取开始": ("", _DATE_HINT), "领取截止": ("", _DATE_HINT),
            "付款开始": ("", _DATE_HINT), "付款截止": ("", _DATE_HINT),
            "发行量": ("", "填写正整数，最多 1000 万张。"),
            "每人限领": ("", "填写正整数，不能超过发行量。"),
        })
        if kind == "COUPON":
            fields["使用渠道"] = ("", "选择小程序或线下门店。")
            fields["门槛单位"] = ("金额", "普通券在「档位」填一档，金额单位为元。")
        else:
            fields["门槛单位"] = ("", "选择金额或件数。「档位」按门槛从小到大填写一档或多档。")
        fields.update({
            "优惠方式": ("", "选择减元或打折。「档位」填门槛和优惠值，减 20 元填 20，8.5 折填 8.5。"),
            "活动操作": ("", "选择新建或替换商品清单。新建时以下三项和「原清单」留空。"),
            "原活动编号": ("", "替换商品时填写原活动编号。「原清单」请填原活动的完整商品编码，SKU编码列留空。"),
            "原清单版本": ("", "替换商品时填写原清单的版本或批次号。"),
            "原商品总数": ("", "替换商品时填写原清单核对过的总款数，不能只填本次增减的款数。"),
        })
    return fields


_CHOICES = {
    "优惠方式": tuple(_BENEFIT), "使用渠道": tuple(_CHANNEL), "门槛单位": tuple(_UNIT),
    "活动操作": ("新建", "替换商品清单"),
}


def _dropdown(sheet, cells, choices):
    validation = DataValidation(type="list", formula1='"' + ",".join(choices) + '"', showErrorMessage=True)
    validation.error = "请从下拉菜单中选择。"
    sheet.add_data_validation(validation)
    validation.add(cells)


def input_template(brand: str, shop: str, kind: str) -> bytes:
    layout = _layout(kind)
    fields = _fields(brand, shop, kind)
    book = new_book()
    settings = table(book, "活动设置", layout.pop("活动设置"),
                     [(label, value, note) for label, (value, note) in fields.items()],
                     widths=(21, 34, 76), editable={k for k, (v, _) in fields.items() if not v})
    for n, (name, (value, _)) in enumerate(fields.items(), 2):
        if name in _CHOICES and not value:
            _dropdown(settings, f"B{n}", _CHOICES[name])
    widths = {"商品编码": 27, "原标签": 55, "原链接": 60, "微信图片": 33}
    for name, headers in layout.items():
        sheet = table(book, name, headers, widths=[widths.get(h, 21) for h in headers])
        if name in ("原导航", "新导航"):
            _dropdown(sheet, "E2:E20001", tuple(_VISIBILITY))
        if "商品状态" in headers:
            _dropdown(sheet, "F2:F10001", ("销售中", "仓库中"))
    return workbook_bytes(book)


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
        fixed, note = fields[key]
        if fixed and value != fixed:
            raise WorkbookError(f"「活动设置」的「{key}」与当前范围或活动要求不符，请下载对应模板。")
        if note != row["填写说明"]:
            raise WorkbookError("请保留本次模板的填写说明。")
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


def _sale(values, tables, *, collecting=False):
    if collecting and values["原导航数量"] == "" and not tables["原导航"]:
        values["原导航数量"] = "0"
    if _positive(values["原导航数量"], "原导航数量", minimum=0, maximum=20_000) != len(tables["原导航"]):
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


def read_workbook(raw: bytes, brand: str, shop: str, kind: str, *, collected_at=None, collecting_scope=None) -> dict:
    tables = read_tables(raw, _layout(kind))
    values = _settings(tables["活动设置"], _fields(brand, shop, kind))
    if not 1 <= len(tables["参活商品"]) <= 10_000:
        raise WorkbookError("「参活商品」请填 1 至 10000 款。超出时请先核实上限，不要拆分清单。")
    name = _text(values, "活动名称", "「活动设置」")
    observed = (collected_at if collected_at and brand == "BAPE"
                and values["资料核对时间"] == "" else _time(values, "资料核对时间"))
    if kind == "SALE" and collecting_scope is not None:
        collecting_scope["navigation_supplied"] = values["原导航数量"] != ""
    settings, data = (_sale(values, tables, collecting=collecting_scope is not None) if kind == "SALE"
                      else _coupon(values, tables, kind))
    return {"brand": brand, "shop": shop, "name": name, "kind": kind, "settings": settings,
            "snapshot": {"brand": brand, "shop": shop, "observed_at": observed, "data": data}}


def _display(mapping, value):
    return next(label for label, code in mapping.items() if code == value)


def _coupon_details(preview):
    rules = preview["rules"]
    result = [
        ("商品范围", "整款全部规格"), ("领取方式", "非公开太阳码"),
        ("发行量", rules["quantity"]), ("每人限领", rules["per_person"]),
        ("领取开始", rules["claim"]["start"]), ("领取截止", rules["claim"]["end"]),
        ("付款开始", rules["use"]["start"]), ("付款截止", rules["use"]["end"]),
        ("门槛单位", _display(_UNIT, rules["unit"])), ("优惠方式", _display(_BENEFIT, rules["benefit"])),
    ]
    if "channel" in rules:
        result.append(("使用渠道", _display(_CHANNEL, rules["channel"])))
    if "replace_activity" in rules:
        result.extend([("原活动编号", rules["replace_activity"]), ("原清单版本", preview["previous_version"])])
    delta = preview["delta"]
    return result + [("新增款数", len(delta["added"])), ("保留款数", len(delta["unchanged"])),
                     ("移出款数", len(delta["removed"]))]


def _coupon_result(book, preview):
    rules = preview["rules"]
    table(book, "档位", ("门槛（元）" if rules["unit"] == "AMOUNT" else "门槛（件）",
                         "减免金额（元）" if rules["benefit"] == "REDUCTION" else "折数"),
          ((tier["threshold"], tier["value"]) for tier in rules["tiers"]))
    changes = {"ADDED": "新增", "UNCHANGED": "保留"}
    table(book, "参活商品", ("原表行号", "商品编码", "变化"),
          ((r["source_row"], r["plu"], changes[r["state"]]) for r in preview["rows"]))
    table(book, "移出商品", ("原清单行号", "商品编码"),
          ((preview.get("removed_source_rows", {}).get(code, "原活动清单"), code) for code in preview["delta"]["removed"]))


def _menu_result(menus):
    for menu in menus:
        for key, label in (("before", "原导航"), ("after", "计划导航")):
            item = menu[key]
            if item is None:
                continue
            yield (menu["zone"], menu["banner"], "未变" if menu["state"] == "UNCHANGED" else "变更", label,
                   item["title"], item["image_ref"], _display(_VISIBILITY, item["visible"]), item["link"])


def _sale_result(book, preview):
    rows = preview["rows"]
    table(book, "参活商品", ("原表行号", "商品编码", "变化", "商品状态", *_GROUP, "小类标签",
                           "原标签", "计划标签", "原售价", "目标售价"),
          ((r["source_row"], r["plu"], "未变" if r["state"] == "UNCHANGED" else "变更",
            r["product_status"], r["zone"], r["gender"], r["category"], r["subcategory"],
            ",".join(r["before_banners"]) or _EMPTY_TAGS, ",".join(r["after_banners"]), r["current_price"], r["target_price"])
           for r in rows), widths=(13, 25, 12, 15, 18, 12, 14, 23, 42, 55, 16, 16))
    table(book, "标签变更", ("原表行号", "商品编码", "原标签", "计划标签"),
          ((r["source_row"], r["plu"], ",".join(r["before_banners"]) or _EMPTY_TAGS, ",".join(r["after_banners"]))
           for r in rows if r["before_banners"] != r["after_banners"]), widths=(13, 25, 42, 55))
    table(book, "售价变更", ("原表行号", "商品编码", "原售价", "目标售价"),
          ((r["source_row"], r["plu"], r["current_price"], r["target_price"])
           for r in rows if r["current_price"] != r["target_price"]))
    table(book, "导航核对", ("折扣分层", "标签名称", "变化", "版本", "导航标题", "微信图片", "是否显示", "内链"),
          _menu_result(preview["navigation"]), widths=(18, 23, 12, 15, 24, 32, 12, 80))


def result_workbook(preview: dict) -> bytes:
    if (preview.get("status") != "PREVIEW_READY" or preview.get("issues") != []
            or preview.get("writes_performed") != 0 or not preview.get("rows")
            or any(r["state"] not in {"ADDED", "CHANGED", "UNCHANGED"} for r in preview["rows"])):
        raise WorkbookError("当前预览仍有待处理项，请核对后重新预览。")
    book = new_book()
    review = [
        ("状态", "待核对，未提交店铺。仅供核对，请勿直接导入商家后台。"),
        ("品牌", preview["brand"]), ("中台范围", preview["shop"]),
        ("活动名称", preview["name"]), ("活动类型", _KIND[preview["kind"]]),
        ("资料核对时间", preview["observed_at"]), ("参活款数", len(preview["rows"])),
        ("预览标识", preview["preview_sha256"]),
    ]
    if preview["kind"] != "SALE":
        review.extend(_coupon_details(preview))
    if preview.get("environment") == "isolated":
        review.extend([("商品来源", "隔离测试商城读回，仅供核对。未操作真实店铺。"),
                       ("商品核对结束时间", preview["checked_at"])])
        if "rules" in preview:
            review.append(("隔离测试规则", "全部人群与门店，不限制支付方式，不可叠加，无优惠上限。"))
    elif preview["source"] == "BROWSER_REPORT":
        review.extend([("商品来源", "BAPE 浏览器回传，逐款核对销售状态。优惠规则和原清单以表内资料为准。"),
                       ("商品核对结束时间", preview["checked_at"]),
                       ("仍需人工核对", "门店、人群、优惠叠加、非公开领取及导入范围。未生成领券码。")])
    table(book, "核对说明", ("项目", "本次预览"), review, widths=(24, 80))
    if preview["kind"] == "SALE":
        _sale_result(book, preview)
    else:
        _coupon_result(book, preview)
    return workbook_bytes(book)
