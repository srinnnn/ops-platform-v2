"""常规促销手工标准、模板与定稿文件共用同一套规范化规则。"""

from datetime import datetime
from decimal import Decimal
from io import BytesIO
import re
from unicodedata import category
from zipfile import ZIP_DEFLATED, ZIP_STORED, ZipFile

from defusedxml import ElementTree as ET

from ..core_files import canonical, digest
from .domain import MAX_STANDARD_BYTES, RAPIDO_BRAND_ID, SHOP_ID
from .workbooks import workbook_bytes


class PreviewError(ValueError):
    def __init__(self, code, field=None, status=422):
        super().__init__(code)
        self.code = code
        self.field = field
        self.status = status


def fields(value, field, required, optional=()):
    if not isinstance(value, dict) or set(value) - set(required) - set(optional) or set(required) - set(value):
        raise PreviewError("INVALID_FIELDS", field)
    return value


def text(value, field, *, limit=160):
    if (not isinstance(value, str) or not 1 <= len(value) <= limit or value != value.strip()
            or any(ord(char) < 32 or ord(char) == 127 or 0xD800 <= ord(char) <= 0xDFFF for char in value)):
        raise PreviewError("INVALID_TEXT", field)
    return value


def timestamp(value, field):
    if (not isinstance(value, str) or not re.fullmatch(
            r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,6})?(?:Z|[+-][0-9]{2}:[0-9]{2})",
            value,
    )):
        raise PreviewError("INVALID_TIMESTAMP", field)
    try:
        return datetime.fromisoformat(value)
    except ValueError as exc:
        raise PreviewError("INVALID_TIMESTAMP", field) from exc


REQUEST_FIELDS = ("name", "starts_at", "ends_at", "kind", "tiers", "scope", "codes")
MONEY = re.compile(r"[0-9]{1,12}(?:\.[0-9]{1,2})?")
QUANTITY = re.compile(r"[0-9]+")
DISCOUNT = re.compile(r"[0-9]+(?:\.[0-9]+)?")


def _time(value, field):
    parsed = timestamp(value, field)
    if not value.endswith("+08:00"):
        raise PreviewError("BEIJING_TIME_REQUIRED", field)
    if "." in value:
        raise PreviewError("INVALID_TIMESTAMP", field)
    return parsed


def _positive(value, field, pattern, error):
    if not isinstance(value, str) or len(value) > 64 or not pattern.fullmatch(value):
        raise PreviewError(error, field)
    number = Decimal(value)
    if number <= 0:
        raise PreviewError(error, field)
    return number


def _tiers(rows, kind):
    if not isinstance(rows, list) or not 1 <= len(rows) <= 100:
        raise PreviewError("INVALID_TIERS", "tiers")
    result = []
    previous = 0
    for index, row in enumerate(rows):
        threshold_field = f"tiers[{index}].threshold"
        value_field = f"tiers[{index}].value"
        fields(row, value_field if isinstance(row, dict) and "threshold" in row else threshold_field,
               ("threshold", "value"))
        if kind == "AMOUNT_OFF":
            threshold = _positive(row["threshold"], threshold_field, MONEY, "INVALID_AMOUNT")
            reduction = _positive(row["value"], value_field, MONEY, "INVALID_AMOUNT")
            if reduction > threshold:
                raise PreviewError("REDUCTION_EXCEEDS_THRESHOLD", value_field)
            normalized = {"threshold": format(threshold, ".2f"), "value": format(reduction, ".2f")}
        else:
            threshold = _positive(row["threshold"], threshold_field, QUANTITY, "INVALID_QUANTITY")
            discount = _positive(row["value"], value_field, DISCOUNT, "INVALID_DISCOUNT")
            if discount > 10:
                raise PreviewError("INVALID_DISCOUNT", value_field)
            rate = format(discount, "f")
            normalized = {"threshold": str(threshold), "value": rate.rstrip("0").rstrip(".") if "." in rate else rate}
        if threshold <= previous:
            raise PreviewError("THRESHOLD_NOT_INCREASING", threshold_field)
        previous = threshold
        result.append(normalized)
    return result


def _codes(raw, scope):
    if scope not in ("ALL", "SELECTED"):
        raise PreviewError("INVALID_SCOPE", "scope")
    if not isinstance(raw, list) or len(raw) > 50000:
        raise PreviewError("INVALID_CODE", "codes")
    if scope == "ALL" and raw:
        raise PreviewError("ALL_WITH_CODES", "codes")
    if scope == "SELECTED" and not raw:
        raise PreviewError("CODES_REQUIRED", "codes")
    seen = set()
    for index, item in enumerate(raw):
        field = f"codes[{index}]"
        if not isinstance(item, str) or any(category(c) in ("Cc", "Cf", "Cs", "Zl", "Zp") for c in item):
            raise PreviewError("INVALID_CODE", field)
        code = item.strip()
        if not code or code.startswith("=") or any(c.isspace() or c in ",，、;；|｜" for c in code):
            raise PreviewError("INVALID_CODE", field)
        if code in seen:
            raise PreviewError("DUPLICATE_CODE", field)
        seen.add(code)
    return sorted(seen)


def _normalize(body):
    missing = next((key for key in REQUEST_FIELDS if not isinstance(body, dict) or key not in body), "name")
    fields(body, missing, REQUEST_FIELDS)
    name = text(body["name"], "name")
    if any(category(c) in ("Cc", "Cf", "Zl", "Zp") for c in name):
        raise PreviewError("INVALID_TEXT", "name")
    start = _time(body["starts_at"], "starts_at")
    end = _time(body["ends_at"], "ends_at")
    if end <= start:
        raise PreviewError("PROMOTION_WINDOW_INVALID", "ends_at")
    kind = body["kind"]
    if kind not in ("AMOUNT_OFF", "QUANTITY_DISCOUNT"):
        raise PreviewError("INVALID_KIND", "kind")
    tiers = _tiers(body["tiers"], kind)
    codes = _codes(body["codes"], body["scope"])
    standard = {
        "schema": "rapido-promotion-v1", "state": "DRAFT", "brand_id": RAPIDO_BRAND_ID, "shop_id": SHOP_ID,
        "name": name, "starts_at": body["starts_at"], "ends_at": body["ends_at"], "kind": kind,
        "tiers": tiers, "scope": body["scope"], "codes": codes,
        "enabled": True, "period": "DAILY", "time_limit": False, "members": "ALL", "allow_coupon": True,
        "allow_points": False, "allow_cash_coupon": False, "restore_market_price": False,
        "allow_red_packet": False, "allow_balance": False,
    }
    return standard


_TABS = ("活动标准", "商品清单")
_KIND = {"AMOUNT_OFF": "满减", "QUANTITY_DISCOUNT": "满件折"}
COVERAGE = {"RAPIDO": "RAPIDO", "RAPIDO_BEANPOLE": "RAPIDO + BEANPOLE"}
_RANGE = {"指定货号": "SELECTED", "全部商品": "ALL"}
_EXCLUSION = {"未确认": "UNKNOWN", "无排除": "NONE", "有排除": "LIST"}
_INVALID = "无法读取标准文件，请使用原始 .xlsx 模板并保留两张工作表。"

# Optional template labels must match at their original coordinates. In particular,
# overwriting a note with a SKU must fail just like pasting into a blank column.
_LABELS = {
    "活动标准": {
        "A3": "核对项目", "B3": "活动标准", "A4": "活动名称", "A5": "活动编号", "A6": "适用品牌",
        "A7": "优惠方式", "A8": "开始时间", "A9": "结束时间", "A10": "商品范围", "A11": "排除情况",
        "E3": "定稿依据",
        "E4": "请按本场活动的最终方案填写，避免用待复查的设置作为标准。",
        "E5": "先核对活动名称、编号、品牌和优惠方式，保留左侧原值。",
        "E6": "两个品牌共用一张「商品清单」。", "E7": "时间与商品",
        "E8": "按北京时间填写，格式为 YYYY-MM-DD HH:MM:SS。",
        "E9": "结束时间须晚于开始时间，精确到秒。",
        "E10": "选择「指定货号」时，请在「商品清单」填入参加货号。",
        "E11": "确认有无排除商品。选「有排除」时，须填写排除货号。",
        "E13": "档位填写要求", "E14": "从第 15 行起连续填写 1 至 100 档，每档一行。",
        "E15": "门槛填正整数，按件数从小到大排列，不可重复。",
        "E16": "只填大于 0 且不超过 10 的折数，不加「折」或百分号。",
        "E18": "上传后如何确认", "E19": "上传后先预览，再核对并确认本场复查标准。",
        "E20": "确认仅用于复查，不会修改商家后台设置。",
    },
    "商品清单": {
        "B2": "两品牌活动货号", "B3": "商品清单", "E4": "哪些货号需要填写",
        "E5": "RAPIDO 和 BEANPOLE 共用本表。", "E6": "选「指定货号」时，B 列填全部参加货号。",
        "E7": "选「全部商品」时，B 列留空。", "E8": "选「有排除」时，C 列填排除货号。无排除时留空。",
        "E10": "粘贴前请检查", "E11": "两列各自从第 5 行连续填写，每格一个货号，无需逐行配对。",
        "E12": "同一货号只填一次，参加和排除两列不得重复。",
        "E13": "请粘贴为文本，保留开头的 0，勿粘贴公式、说明或商品名。",
        "E14": "填完后回到「活动标准」，核对商品范围和排除情况。",
    },
}


class StandardFileError(ValueError):
    """Safe, operator-facing message. Never include workbook values."""


def _require(ok, message=_INVALID):
    if not ok:
        raise StandardFileError(message)


def valid_registration(scope):
    """Validate the registered identity, independently of draft or observed dates."""
    if not (isinstance(scope, dict) and set(scope) == {"name", "rule_id", "kind", "starts_at", "ends_at"}
            and all(isinstance(v, str) and v and v == v.strip() for v in scope.values())
            and re.fullmatch(r"[1-9][0-9]*", scope["rule_id"]) and scope["kind"] in _KIND):
        return False
    try:
        text(scope["name"], "name")
        start, end = (datetime.strptime(scope[key], "%Y-%m-%d %H:%M:%S") for key in ("starts_at", "ends_at"))
    except (PreviewError, ValueError):
        return False
    return str(start) == scope["starts_at"] and str(end) == scope["ends_at"] and start < end


def _layout(scope, coverage):
    _require(valid_registration(scope) and coverage in tuple(COVERAGE),
             "无法核实登记的活动或适用品牌，请重新选择本场活动。")
    settings, goods = (_LABELS[tab].copy() for tab in _TABS)
    title = re.sub(r"^[0-9]{4}年\s*", "", scope["name"])
    kind = _KIND[scope["kind"]]
    settings.update(A1="复查标准",
                    B2=title.replace("【", "").replace("】", "") + "复查",
                    B4=scope["name"], B5=scope["rule_id"], B7=kind,
                    A13=kind + "档位", B14="门槛件数", C14="优惠折数")
    goods.update(B1=f"活动编号 {scope['rule_id']} · {kind}", B4="参加货号", C4="排除货号")
    settings["B6"] = COVERAGE[coverage]
    if coverage == "RAPIDO":
        settings.update(E6="本场仅限 RAPIDO，请核对「商品清单」中的货号。")
        goods.update(B2="RAPIDO 活动货号", E5="本表只填 RAPIDO 货号。")
    if scope["kind"] == "AMOUNT_OFF":
        settings.update(B14="门槛金额", C14="减免金额",
                        E15="金额以元为单位，填正数，最多两位小数，不加货币符号。",
                        E16="按门槛金额从小到大排列，不可重复。减免金额不能超过门槛。")
    return settings, goods


def standard_template(scope, *, coverage) -> bytes:
    """Only the registered identity and brand coverage are prefilled."""
    from openpyxl import Workbook
    from openpyxl.styles import Alignment, Font, PatternFill
    from openpyxl.worksheet.datavalidation import DataValidation

    layout = _layout(scope, coverage)
    book = Workbook()
    settings = book.active
    settings.title = _TABS[0]
    goods = book.create_sheet(_TABS[1])
    header = PatternFill("solid", fgColor="154E56")
    entry = PatternFill("solid", fgColor="E4F3FF")
    for sheet, values in zip(book.worksheets, layout):
        sheet.freeze_panes = "A4" if sheet is settings else "A5"
        sheet.sheet_format.defaultRowHeight = 22
        headings = {"A1", "B1", "B2", "B3", "E2"}
        if sheet is settings:
            headings.update(("A3", "A13", "B14", "C14", "E3", "E7", "E13", "E18"))
        else:
            headings.update(("B4", "C4", "E4", "E10"))
        for col, width in zip("ABCDE", (18, 36, 24, 4, 68)):
            sheet.column_dimensions[col].width = width
        for addr, value in values.items():
            cell = sheet[addr]
            cell.value = value
            cell.data_type = "s"  # Activity names may start with a formula character.
            cell.number_format = "@"
            cell.alignment = Alignment(vertical="center", wrap_text=True)
            if addr in headings:
                cell.fill = header
                cell.font = Font(bold=True, color="FFFFFF")
        sheet.row_dimensions[2].height = 36
        sheet.row_dimensions[4].height = 36

    for col in "BC":
        # Format the entire SKU columns without creating 100,000 empty cells.
        goods.column_dimensions[col].number_format = "@"
        for row in range(5, 15):
            goods[f"{col}{row}"].number_format = "@"
            goods[f"{col}{row}"].fill = entry
        for row in range(15, 115):
            settings[f"{col}{row}"].number_format = "@"
            settings[f"{col}{row}"].fill = entry
    for row in range(8, 12):
        settings[f"B{row}"].number_format = "@"
        settings[f"B{row}"].fill = entry
    dropdowns = {"B10": _RANGE, "B11": _EXCLUSION}
    for addr, options in dropdowns.items():
        choices = DataValidation(type="list", formula1='"' + ",".join(options) + '"',
                                 showErrorMessage=True, error="请从下拉列表选择本场活动的适用项。")
        settings.add_data_validation(choices)
        choices.add(addr)
    return workbook_bytes(book)


def _sheet_check(xml, tab):
    # The typed reader can discard duplicate coordinates and round long decimal values.
    # Validate the physical rows first, even when Excel's declared dimensions are stale.
    previous = 0
    limit = 114 if tab == "活动标准" else 50004
    for _, node in ET.iterparse(BytesIO(xml)):
        tag = node.tag.rsplit("}", 1)[-1]
        if tag == "col":
            _require(node.get("hidden") not in ("1", "true"), f"{tab} 请取消隐藏列。")
        if tag == "sheetFormatPr":
            _require(node.get("zeroHeight") not in ("1", "true"), f"{tab} 请取消隐藏行。")
        _require(tag != "mergeCell", f"{tab} 请取消合并单元格。")
        if tag != "row":
            continue
        row = int(node.get("r"))
        _require(previous < row <= limit, f"{tab} 行号异常或超过第 {limit} 行，请核对模板和填写范围。")
        _require(node.get("hidden") not in ("1", "true"), f"{tab} 第 {row} 行已隐藏，请取消隐藏。")
        previous, seen = row, set()
        for cell in node.findall("{*}c"):
            addr = cell.get("r", "")
            _require(re.fullmatch(f"[A-Z]{row}", addr) and addr not in seen,
                     f"{tab} 第 {row} 行有重复或超出模板范围的单元格。")
            seen.add(addr)
            _require(cell.find("{*}f") is None, f"{tab} {addr} 请粘贴实际值，不要使用公式。")
            _require(len(cell.findall("{*}v")) + len(cell.findall("{*}is")) <= 1)
            if tab == "活动标准" and row >= 15 and addr[0] in "BC" and cell.get("t", "n") == "n":
                raw = cell.findtext("{*}v")
                if raw:
                    _require(re.fullmatch(r"[0-9]+(?:\.[0-9]+)?", raw) and len(raw) <= 64
                             and Decimal(raw) == Decimal(str(float(raw))),
                             f"{tab} {addr} 数值精度无法核实，请按文本填写普通十进制数。")
        node.clear()


def _check_package(raw):
    with ZipFile(BytesIO(raw)) as archive:
        entries = archive.infolist()
        names = {entry.filename.casefold() for entry in entries}
        _require(len(names) == len(entries) <= 64 and sum(e.file_size for e in entries) <= 32 * 1024**2,
                 "标准文件内容过大或重复，请移除多余内容后使用原模板。")
        sheets = {f"xl/worksheets/sheet{i}.xml": tab for i, tab in enumerate(_TABS, 1)}
        _require(set(sheets) <= names)
        paths, ids = {}, []
        for entry in entries:
            name = entry.filename.casefold()
            if entry.is_dir():
                continue
            _require(entry.compress_type in (ZIP_STORED, ZIP_DEFLATED) and not entry.flag_bits & 1)
            _require(name.endswith((".xml", ".rels")) and not name.startswith(
                ("xl/externallinks/", "xl/macrosheets/", "xl/embeddings/", "xl/activex/")),
                "请使用不含宏、外部链接或附件的原始 .xlsx 模板。")
            xml = archive.read(entry)
            _require(not re.search(br"<!DOCTYPE|<!ENTITY|\x00", xml, re.I))
            if name in sheets:
                _sheet_check(xml, sheets[name])
            elif name.startswith("xl/worksheets/") and name.endswith(".xml"):
                raise StandardFileError(_INVALID)
            elif name.endswith(".rels"):
                links = ET.fromstring(xml)
                for rel in links:
                    _require(rel.get("TargetMode", "Internal") == "Internal" and ":" not in rel.get("Target", "")
                             and not rel.get("Target", "").startswith("//"),
                             "标准文件包含外部链接，请粘贴实际值后重试。")
                if name == "xl/_rels/workbook.xml.rels":
                    _require(len({rel.get("Id") for rel in links}) == len(links))
                    paths = {rel.get("Id"): rel.get("Target", "").removeprefix("/xl/") for rel in links
                             if rel.get("Type", "").endswith("/worksheet")}
            elif name == "[content_types].xml":
                types = [node.get("ContentType", "").lower() for node in ET.fromstring(xml)]
                _require("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml" in types
                         and not any("macro" in t or "vba" in t for t in types))
            elif name == "xl/workbook.xml":
                root = ET.fromstring(xml)
                _require(root.find("{*}externalReferences") is None)
                ids = [sheet.get("{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id")
                       for sheet in root.findall("{*}sheets/{*}sheet")]
        _require(all(ids) and [paths.get(key) for key in ids] == ["worksheets/sheet1.xml", "worksheets/sheet2.xml"])


def _cells(sheet, labels):
    sheet.reset_dimensions()
    activity = sheet.title == "活动标准"
    result = {}
    # Inspect every allowed column, including blank margins and the instructions.
    # _sheet_check rejects coordinates outside A:Z before the typed reader runs.
    for row in sheet.iter_rows(max_col=26):
        for cell in row:
            if cell.value is not None:
                addr = cell.coordinate
                is_input = addr[0] in "BC" and cell.row >= (14 if activity else 4)
                if activity:
                    is_input |= addr == "A1" or (addr[0] == "B" and 4 <= cell.row <= 11)
                    if addr == "A1":
                        _require(cell.value == labels["A1"],
                                 "活动标准 A1 与当前环境不符，请重新下载本场模板。")
                if not is_input:
                    if not activity and addr == "B1":
                        _require(cell.value == labels[addr], "商品清单 B1 与本场活动不符，请核对活动编号和优惠方式。")
                    _require(cell.value == labels.get(addr),
                             f"{sheet.title} {addr} 不在填写区，请核对行列并保留模板说明。")
                    continue
                _require(cell.data_type not in ("e", "f", "b"),
                         f"{sheet.title} {cell.coordinate} 请核对内容并粘贴实际值。")
                if cell.data_type == "n":
                    _require("%" not in cell.number_format,
                             f"{sheet.title} {cell.coordinate} 请填写实际数值，不要使用百分比格式。")
                result[cell.coordinate] = cell.value
    return result


def _sheet_time(value, addr):
    if isinstance(value, datetime) and not value.microsecond and not value.tzinfo:
        value = value.isoformat(" ")
    _require(isinstance(value, str) and re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}", value),
             f"活动标准 {addr} 请填写北京时间，格式为 YYYY-MM-DD HH:MM:SS。")
    return value.replace(" ", "T") + "+08:00"


def _sheet_tiers(cells):
    rows = []
    for n in range(15, 115):
        left, right = cells.get(f"B{n}"), cells.get(f"C{n}")
        if left is None and right is None:
            continue
        _require(n == len(rows) + 15, f"活动标准 B{len(rows)+15} 起请连续填写优惠档位。")
        for col, value in (("B", left), ("C", right)):
            _require(type(value) in (str, int, float), f"活动标准 {col}{n} 请填写完整的优惠档位。")
        rows.append({"threshold": str(left).removesuffix(".0") if type(left) is float else str(left),
                     "value": str(right)})
    _require(rows, "活动标准 B15 和 C15 请至少填写一档优惠。")
    return rows


def _products(cells, col):
    codes = []
    for addr, code in cells.items():
        if not addr.startswith(col) or int(addr[1:]) < 5:
            continue
        _require(addr == f"{col}{len(codes)+5}", f"商品清单 {col}{len(codes)+5} 起请连续填写货号。")
        _require(isinstance(code, str) and code.strip() == code and not code.startswith("="),
                 f"商品清单 {addr} 请按文本填写货号，保留前导零并去掉首尾空格。")
        codes.append(code)
    try:
        return _codes(codes, "SELECTED") if codes else []
    except PreviewError as exc:
        row = int(re.search(r"[0-9]+", exc.field).group()) + 5
        raise StandardFileError(f"商品清单 {col}{row} 货号重复或格式有误，请每格填写一个货号。") from None


def _read(book, scope, layout):
    _require(book.sheetnames == list(_TABS) and all(s.sheet_state == "visible" for s in book.worksheets))
    settings, goods = book.worksheets
    activity_labels, product_labels = layout
    cells = _cells(settings, activity_labels)
    _require("A1" in cells, "活动标准 A1 缺少模板标记，请使用原始模板。")
    kind = scope["kind"]
    for addr in ("B4", "B5", "B6", "B7"):
        _require(cells.get(addr) == activity_labels[addr],
                     f"活动标准 {addr} 与本场活动不符，请使用对应模板。")
    _require(all(cells.get(addr) == activity_labels[addr] for addr in ("B14", "C14")),
             "活动标准 B14 和 C14 的档位表头与优惠方式不符，请保留原模板列顺序。")
    start, end = _sheet_time(cells.get("B8"), "B8"), _sheet_time(cells.get("B9"), "B9")
    product_range, exclusion = _RANGE.get(cells.get("B10")), _EXCLUSION.get(cells.get("B11"))
    _require(product_range, "活动标准 B10 请选择全部商品或指定货号。")
    _require(exclusion, "活动标准 B11 请选择排除情况，尚未确定时请选择未确认。")
    tiers = _sheet_tiers(cells)
    products = _cells(goods, product_labels)
    _require(all(products.get(addr) == product_labels[addr] for addr in ("B4", "C4")),
             "商品清单 B4 和 C4 应依次为参加货号、排除货号，请保留原模板列顺序。")
    included, excluded = _products(products, "B"), _products(products, "C")
    _require(bool(included) == (product_range == "SELECTED"),
             "请核对活动标准 B10 与商品清单 B5 起的参加货号，指定货号必须填写，全部商品请留空。")
    _require(bool(excluded) == (exclusion == "LIST"),
             "请核对活动标准 B11 与商品清单 C5 起的排除货号，仅选择有排除时须填写。")
    overlap = set(included).intersection(excluded)
    if overlap:
        addr = next(a for a, value in products.items() if a.startswith("C") and int(a[1:]) >= 5 and value in overlap)
        raise StandardFileError(f"商品清单 {addr} 同时在参加和排除清单中，请核对。")
    body = {"kind": kind, "name": scope["name"], "starts_at": start, "ends_at": end,
            "tiers": tiers, "scope": product_range, "codes": included}
    try:
        standard = _normalize(body)
    except PreviewError as exc:
        match = re.fullmatch(r"tiers\[([0-9]+)]\.(threshold|value)", exc.field or "")
        if match:
            col = "B" if match[2] == "threshold" else "C"
            rule = "金额最多两位小数，减免不能超过门槛" if kind == "AMOUNT_OFF" else "件数须为正整数，折数须大于零且不超过 10"
            raise StandardFileError(f"活动标准 {col}{int(match[1])+15} 请检查档位，门槛须递增，{rule}。") from None
        raise StandardFileError("活动标准 B8 和 B9 请填写有效档期，结束时间须晚于开始时间。") from None
    return {"standard": standard, "exclusion": exclusion, "excluded_codes": excluded}


def read_standard_file(raw: bytes, scope: dict, *, coverage) -> dict:
    layout = _layout(scope, coverage)
    _require(isinstance(raw, bytes) and 0 < len(raw) <= MAX_STANDARD_BYTES, "请上传不超过 2 MiB 的 .xlsx 标准文件。")
    try:
        from openpyxl import load_workbook
        _check_package(raw)
        book = load_workbook(BytesIO(raw), read_only=True, data_only=False, keep_links=False)
        try:
            return _read(book, scope, layout)
        finally:
            book.close()
    except StandardFileError:
        raise
    except Exception:
        # Third-party decoding errors may contain cell values or package paths.
        raise StandardFileError(_INVALID) from None


def preview_manual_standard(body: dict) -> dict:
    fields(body, "standard", ("scope", "coverage", "exclusion", "excluded_codes", "starts_at",
                              "ends_at", "tiers", "product_scope", "codes"))
    scope = body["scope"]
    _require(valid_registration(scope) and body["coverage"] in tuple(COVERAGE), "请重新选择活动和适用品牌。")
    standard = _normalize({
        "name": scope["name"], "kind": scope["kind"], "starts_at": body["starts_at"],
        "ends_at": body["ends_at"], "tiers": body["tiers"], "scope": body["product_scope"],
        "codes": body["codes"],
    })
    excluded = body["excluded_codes"]
    exclusion = body["exclusion"]
    _require(isinstance(excluded, list) and exclusion in ("UNKNOWN", "NONE", "LIST")
             and bool(excluded) == (exclusion == "LIST"), "请核实排除情况与排除货号。")
    excluded = _codes(excluded, "SELECTED") if excluded else []
    _require(not set(excluded).intersection(standard["codes"]), "参加与排除货号不能重复。")
    return {"standard": standard, "exclusion": exclusion, "excluded_codes": excluded}


def checked_standard(scope, coverage, content, employee_id):
    """Rebuild every field, including all fixed settings, before binding a version."""
    fields(content, "content", ("standard", "exclusion", "excluded_codes"))
    standard = content["standard"]
    _require(isinstance(standard, dict) and set(REQUEST_FIELDS) <= standard.keys())
    rebuilt = preview_manual_standard({
        "scope": scope, "coverage": coverage, "product_scope": standard["scope"],
        "exclusion": content["exclusion"], "excluded_codes": content["excluded_codes"],
        **{key: standard[key] for key in ("starts_at", "ends_at", "tiers", "codes")},
    })
    _require(canonical(content) == canonical(rebuilt), "预览内容已变化，请重新预览并确认。")
    return digest({"employee_id": employee_id, "scope": scope, "coverage": coverage, "content": rebuilt})
