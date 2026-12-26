"""上架前独立取码、生成商品信息和上架后多依据复核。"""

from collections import defaultdict
from functools import lru_cache
import math
import re

from openpyxl.utils.cell import get_column_letter

from .price_engine import cell, finish_report, text, time_minute

_COLOR = "颜色编码&规格值"
_SIZE = "尺码编码&规格值"
_CATEGORY = "商品所属分类id"
_COLUMNS = ("商家编码", "货号", "年度", "颜色", "颜色2", "尺寸", "尺寸2", "尺寸2", "吊牌价",
            "标题", "所属分类", "所属分类2", "性别")
_CATEGORY_START = {"BC": 2, "BF": 5, "BO": 8, "CP": 11, "CN": 14, "CK": 17, "CQ": 17,
                   "VP": 20, "VN": 23, "VK": 26, "VQ": 26}
_SKU = re.compile(r"[a-zA-Z0-9]{10}(?:[a-zA-Z0-9]{3}|[a-zA-Z0-9])")
_BRAND = re.compile("BEANPOLE|RAPIDO", re.I)
_SEASON = re.compile(r"((?:20[0-9]{2}|[0-9]{2})年?)(春夏|秋冬|[春夏秋冬]季?)(?:新款)*")
_MISSING = "#未缓存结果"
_ERROR = re.compile(r"^#(?:N/A|REF!|VALUE!|DIV/0!|NAME\?|NUM!|NULL!|SPILL!|CALC!)")


def to_rule_records(sheets):
    records = []
    for sheet in sheets:
        rows = []
        width = height = 0
        for n, row in enumerate(sheet["rows"], 1):
            values = {}
            for col, value in enumerate(row, 1):
                if text(value):
                    values[f"{get_column_letter(col)}{n}"] = value
                    width = max(width, col)
            if values:
                rows.append(values)
                height = n
        records.append({"sheet": sheet["name"].strip(), "nrows": height, "ncols": width, "rows": rows})
    return records


def _usable(value):
    return bool(text(value)) and text(value) != _MISSING and not _ERROR.match(text(value))


def _columns(start):
    return [get_column_letter(start + i) for i in range(3)]


def validate_rules(records):
    for name, starts in ((_COLOR, (2,)), (_SIZE, range(2, 27, 3)), (_CATEGORY, set(_CATEGORY_START.values()))):
        matched = [item for item in records if item["sheet"] == name]
        if len(matched) != 1:
            raise ValueError(f"规则表必须包含唯一的「{name}」工作表。")
        cells = {k: v for row in matched[0]["rows"] for k, v in row.items()}
        valid = False
        for start in starts:
            a, b, c = _columns(start)
            for n in range(4 if name == _SIZE else 3, 101):
                left, middle, right = (_usable(cells.get(f"{col}{n}")) for col in (a, b, c))
                if name == _COLOR:
                    valid = middle and (left or right)
                else:
                    valid = left and right and (name == _CATEGORY or middle)
                if valid:
                    break
            if valid:
                break
        if not valid:
            raise ValueError(f"规则表「{name}」没有可用的规则数据，请检查编码和对应值。")
    return records


def _flat(rules):
    if rules and "name" in rules[0]:
        rules = to_rule_records(rules)
    return {item["sheet"]: {k: v for row in item["rows"] for k, v in row.items()} for item in rules}


def _color_words(colors):
    words = {"藏蓝色"}
    for key, value in colors.items():
        if (re.fullmatch(r"[CL][0-9]+", key) and key != "L3" and isinstance(value, str)
                and _usable(value) and value != "颜色规格值"):
            words.add(value.strip())
    return sorted(words, key=lambda word: (-len(word), word))


def _title(original, colors):
    title = " ".join(text(original).split()).replace("【新品】", "").strip()
    brand = _BRAND.search(title)
    if not brand:
        return {"expected": None, "reason": "标题未识别到品牌位置，请确认前置卖点。"}
    prefix, body = title[:brand.start()], title[brand.start():]
    for color in colors:
        prefix, body = prefix.replace(color, ""), body.replace(color, "")
    prefix = re.sub(r"【\s*】", "", prefix).strip()
    if re.search("[【】]", re.sub("【[^【】]*】", "", prefix)):
        return {"expected": None, "reason": "前置卖点括号不完整，请人工确认。"}
    parts = [p.strip() for p in re.findall("【[^【】]+】|[^【】]+", prefix)]
    prefix = "".join(p if p.startswith("【") else f"【{p}】" for p in parts if p)
    if not _SEASON.search(body):
        return {"expected": None, "reason": "未识别出明确年份与季节，请核实新款的插入位置。"}

    def season(match):
        space = " " if match.start() and not body[match.start()-1].isspace() else ""
        return space + match[1] + ("春夏" if match[2][0] in "春夏" else "秋冬") + "新款"

    body = re.sub(r"(?:新款){2,}", "新款", _SEASON.sub(season, body))
    return {"expected": " ".join((prefix + " " + body).split()),
            "reason": "去掉【新品】和颜色名，前置卖点用【】包裹，品牌与年份间留空格，季节统一为春夏或秋冬并加新款。"}


def expected_title(original, rule_sheets=()):
    return _title(original, _color_words(_flat(rule_sheets).get(_COLOR, {})))


def _size_start(prefix, category, mode):
    lower = category in ("21", "25", "27", "77", "78")
    if prefix in ("CN", "VN"):
        return 5 if lower else 2
    if prefix in ("CP", "VP"):
        return 11 if lower else 8
    if prefix in ("CQ", "VQ"):
        return 14
    if prefix == "BF":
        return 26 if mode == "old" else 20
    if prefix == "BC":
        return 23 if mode == "old" else 17
    return None


def _extend_size(cells, cols, size):
    if not re.fullmatch(r"[0-9]{3}", size):
        return None
    points = []
    for n in range(4, 101):
        key = text(cells.get(f"{cols[0]}{n}"))
        if not re.fullmatch(r"[0-9]{3}", key):
            continue
        values = []
        for col in cols[1:]:
            match = re.fullmatch(r"([0-9]{3})/([0-9]{2,3})([A-Z])\(([0-9]{2,3})\)", text(cells.get(f"{col}{n}")))
            if not match or int(match[4]) != int(key):
                return None
            values.append((int(match[1]), int(match[2]), match[3], len(match[4])))
        points.append((int(key), n, values))
    points.sort()
    if len(points) < 3 or int(size) <= points[-1][0]:
        return None
    step = points[1][0] - points[0][0]
    if step <= 0 or (int(size) - points[-1][0]) % step:
        return None
    steps = (int(size) - points[-1][0]) // step
    increments = [(b[0]-a[0], b[1]-a[1]) for a, b in zip(points[0][2], points[1][2])]
    if any(min(pair) <= 0 for pair in increments):
        return None
    for left, right in zip(points, points[1:]):
        if right[0] - left[0] != step:
            return None
        for a, b, delta in zip(left[2], right[2], increments):
            if a[2] != b[2] or (b[0]-a[0], b[1]-a[1]) != delta:
                return None
    values = tuple(f"{h+steps*dh}/{w+steps*dw}{letter}({str(int(size)).zfill(width)})"
                   for (h, w, letter, width), (dh, dw) in zip(points[-1][2], increments))
    return values, f"{_SIZE}!{cols[0]}{points[0][1]}:{cols[2]}{points[-1][1]}，按连续等差规律向后推算。"


def _lookup(rules, name, start, key):
    if not start:
        return None
    cols = _columns(start)
    cells = rules[name]
    found = {}
    for n in range(4 if name == _SIZE else 3, 101):
        left, middle, right = (cells.get(f"{col}{n}") for col in cols)
        if name == _COLOR:
            codes = {text(left), text(right)}
            if key not in codes and not (key == "0" and "10" in codes):
                continue
            value = middle
        elif text(left) == key:
            value = (middle, right) if name == _SIZE else right
        else:
            continue
        found[value] = f"{name}!{cols[0]}{n}:{cols[2]}{n}"
    if len(found) == 1:
        return next(iter(found.items()))
    if not found and name == _SIZE:
        return _extend_size(cells, cols, key)
    return None


def _position(row, index=-1):
    result = {"sheet": row["sheet"], "row": row["row"]}
    if index >= 0:
        result["cell"] = f"{get_column_letter(index+1)}{row['row']}"
    return result


def _input_rows(sheets, kind):
    tables = []
    for sheet in sheets:
        for i, row in enumerate(sheet["rows"][:40]):
            headers = ["".join(text(x).split()) for x in row]
            if kind == "processed":
                if not {"商家编码", "货号", "颜色", "颜色2", "尺寸", "尺寸2", "标题"} <= set(headers):
                    continue
                aliases = {j: (name,) for j, name in enumerate(_COLUMNS)}
                aliases[8] = ("吊牌价", "品牌价")
            elif kind == "original":
                if "颜色2" in headers or not {"商家编码", "货号", "标题", "吊牌价"} <= set(headers):
                    continue
                aliases = {0: ("商家编码",), 1: ("货号",)}
            else:
                aliases = {0: ("商品编码", "商家编码", "SKU"), 8: ("吊牌价", "品牌价"), 9: ("标题", "商品标题", "商品名称")}
                if any(not set(names).intersection(headers) for names in aliases.values()):
                    continue
            indices = [-1] * len(_COLUMNS)
            for j, names in aliases.items():
                matches = [k for k, name in enumerate(headers) if name in names]
                if len(matches) > (2 if names == ("尺寸2",) else 1):
                    raise ValueError(f"{sheet['name']} 的「{names[0]}」有多个对应列，请只保留所需列。")
                occurrence = 1 if j == 7 else 0  # 第二个「尺寸2」为规格名
                if occurrence < len(matches):
                    indices[j] = matches[occurrence]
            rows, aggregate = [], 0
            for n, raw in enumerate(sheet["rows"][i+1:], i+2):
                values = [cell(raw, col) for col in indices]
                if kind == "original":
                    if ("一口价/SKU名称" in headers and text(cell(raw, headers.index("一口价/SKU名称"))) == "一口价"
                            and ("SKU ID" not in headers or not text(cell(raw, headers.index("SKU ID"))))):
                        aggregate += 1
                        continue
                if any(text(v) for v in values):
                    rows.append({"values": values, "columns": indices, "sheet": sheet["name"], "row": n})
            tables.append((rows, aggregate))
            break
    if len(tables) != 1 or not tables[0][0]:
        label = {"processed": "人工加工表", "original": "原始品牌表", "generate": "商品编码、标题、吊牌价三列表"}[kind]
        raise ValueError(f"请提供一张含有效数据的{label}，并检查前 40 行表头。")
    return tables[0]


def _before_status(index, actual, expected, reason):
    value = text(actual)
    if value == _MISSING:
        return "待确认", "该单元格公式没有缓存结果，请在 Excel 重算并保存。"
    if _ERROR.match(value):
        return "不一致", "单元格存在 Excel 错误值，请核实。"
    if index == 9:
        brand = _BRAND.search(value)
        year = _SEASON.search(value, brand.end()) if brand else None
        if not value or "【新品】" in value:
            return "不一致", "请填写标题并去掉【新品】。"
        if year and not value[year.start()-1].isspace():
            return "不一致", "品牌名与年份之间需要加空格。"
    if not _usable(expected):
        return "待确认", reason
    if index == 3 and expected == "10":
        matched = value in ("0", "10")
    elif index == 11:
        matched = _equal_number(actual, expected)
    elif index == 9:
        matched = "".join(value.split()) == "".join(expected.split())
    else:
        matched = str(actual) == str(expected)
    return ("一致" if matched else "不一致"), reason


def _mapped(rows, rules, size_mode, *, original=None, generate=False):
    if size_mode not in ("new", "old"):
        raise ValueError("请选择新尺码或旧尺码。")
    records = to_rule_records(rules) if rules and "name" in rules[0] else rules
    lookup = _flat(validate_rules(records))
    find = lru_cache(maxsize=4096)(lambda name, start, code: _lookup(lookup, name, start, code))
    colors = _color_words(lookup[_COLOR])
    grouped = defaultdict(list)
    for row in rows:
        grouped[text(row["values"][0])].append(row)
    results = []
    matched = 0
    for sku, items in grouped.items():
        row = items[0]
        values = row["values"]
        source = _position(row, row["columns"][0])
        if not sku or len(items) > 1 or not _SKU.fullmatch(sku):
            conflict = len(items) > 1 and bool(sku)
            results.append({"key": text(values[1]), "sku": sku, "field": "A 商家编码", "actual": sku,
                            "status": "冲突" if conflict else "待确认", "source": source, "target": source,
                            "reason": "重复商家编码，请核实。" if conflict else "请按 9 位货号、1 位颜色、3 位或 1 位尺码填写。"})
            continue
        matched += 1
        style, prefix, category, color, size = sku[:9], sku[:2], sku[4:6], sku[9], sku[10:]
        name, color_note = find(_COLOR, 2, color) or (None, "颜色表无唯一对应，请核实。")
        sizes, size_note = find(_SIZE, _size_start(prefix, category, size_mode), size) or (
            (None, None), "尺码表无唯一对应，请核实品牌和尺码体系。")
        cat, cat_note = find(_CATEGORY, _CATEGORY_START.get(prefix), category) or (None, "分类表无唯一对应，请核实。")
        title = _title(values[9], colors)
        expected = (sku, style, None, "10" if color == "0" else color, name, size, *sizes,
                    None, title["expected"], category, cat, prefix)
        reasons = ("校验商家编码结构。", "商家编码前 9 位。", "", "第 10 位颜色，0 和 10 等同象牙色。",
                   color_note, "末尾 3 位或 1 位尺码，保留前导零。", size_note, size_note, "",
                   title["reason"], "商家编码第 5、6 位。", cat_note, "商家编码前两位。")
        for j, exp in enumerate(expected):
            if j in (2, 8):
                continue
            col = j if generate else row["columns"][j]
            target = _position(row, col)
            actual = values[j]
            status, reason = _before_status(j, actual, exp, reasons[j])
            if col < 0:
                status, reason = "待确认", f"加工表缺少「{_COLUMNS[j]}」列，请补充。"
            field = f"{get_column_letter(col+1) if col >= 0 else '缺列'} {_COLUMNS[j]}"
            results.append({"key": style, "sku": sku, "field": field, "expected": exp, "actual": actual,
                            "status": status, "sourceFileRole": "mapped", "source": target if j == 9 else source,
                            "target": target, "reason": reason})
            if generate and _usable(exp):
                values[j] = exp
    sources, aggregate = _input_rows(original, "original") if original else ([], 0)
    missing = set()
    for row in sources:
        sku = text(row["values"][0])
        if sku not in grouped and sku not in missing:
            missing.add(sku)
            results.append({"key": text(row["values"][1]), "sku": sku, "field": "SKU 完整性", "status": "缺失",
                            "source": _position(row), "reason": "原始商品 SKU 没有出现在人工加工表中。"})
    return finish_report({"task": 2, "ruleVersion": "2026-10-23-manual-v10-brand-year-space", "sizeMode": size_mode,
                          "results": results, "skuCount": len(grouped), "matchedCount": matched,
                          "sourceCount": len({r["key"] for r in results if r["sku"]}), "mainCount": len(results),
                          "sourceRows": len(sources) if original else len(rows), "targetRows": len(rows),
                          "aggregateCount": aggregate, "hasOriginal": bool(original), "notices": [], "supplemental": 0})


def review_listing_before(processed, rules, size_mode="new", original=None):
    rows, _ = _input_rows(processed, "processed")
    return _mapped(rows, rules, size_mode, original=original)


def generate_products(original, rules, size_mode="new"):
    rows, _ = _input_rows(original, "generate")
    report = _mapped(rows, rules, size_mode, generate=True)
    issues = [{**_position(item["target"]), "sku": item["sku"], "field": item["field"], "reason": item["reason"]}
              for item in report["results"] if item["status"] in ("待确认", "冲突")]
    output = [[v for i, v in enumerate(row) if i != 2] for row in [_COLUMNS, *(r["values"] for r in rows)]]
    return {"count": len(rows), "issues": issues, "size_mode": size_mode,
            "sheets": [{"name": "生成商品信息", "rows": output}]}


_LISTING_FIELDS = (
    ("商品货号", "款号", "text"), ("商品名称", "商品名称", "title"), ("所属分类id", "商品分类", "category"),
    ("颜色编码", "颜色编码", "text"), ("颜色规格值名称", "颜色名称", "text"), ("尺码编码", "尺码编码", "text"),
    ("尺码规格值名称", "尺码名称", "text"), ("SKU", "SKU", "text"), ("重量", "重量", "number"),
    ("吊牌价", "吊牌价", "number"), ("成本价", "成本价", "number"), ("售卖类型", "售卖类型", "sale"),
    ("商品品牌", "商品品牌代码", "text"), ("卖点描述", "商品卖点", "text"), ("套装商品", "套装商品", "bool"),
    ("品牌款号", "品牌款号", "text"), ("强制同步库存", "强制同步库存", "bool"),
)
_PRICE_FIELDS = (
    ("销售价", "吊牌价", "number"), ("促销价/换购价", "促销价", "number"),
    ("开始时间", "促销开始时间", "date"), ("结束时间", "促销结束时间", "date"),
)
_COMMISSION = (
    ("一次分成比例", "一次提成比例", 0.05), ("二次直接分成比例", "二次直接提成比例", 0),
    ("二次间接分成比例", "二次间接提成比例", 0), ("二级自购二次直接分成比例", "新规则直接提成比例", 0),
    ("二级自购二次间接分成比例", "新规则间接提成比例", 0),
)
_FOLLOW = (
    ("积分抵扣", "积分抵扣", None), ("允许使用储值", "使用储值", None),
    ("允许使用优惠券", "使用优惠券", None), ("允许使用红包", "使用红包", None),
)
_KEYS = ("商品货号", "货号", "款号")


def _number(value):
    raw = text(value)
    try:
        number = float(raw.removesuffix("%")) / (100 if raw.endswith("%") else 1)
        return number if math.isfinite(number) else None
    except ValueError:
        return None


def _equal_number(a, b):
    left, right = _number(a), _number(b)
    return left is not None and right is not None and abs(left - right) < 1e-10


def _golf(title):
    prefix, brand, body = str(title).partition("RAPIDO")
    # Move the series label together with its separator, preserving all other words.
    remaining, count = re.subn(r"\s*(?<![A-Za-z])GOLF(?![A-Za-z])", "", body)
    if brand and count == 1:
        return prefix + "RAPIDO GOLF" + remaining.lstrip()
    return None


def _table(sheets, label, required=(), fields=()):
    rows = []
    found = False
    for sheet in sheets:
        for i, row in enumerate(sheet["rows"][:40]):
            full = list(map(text, row))
            headers = [re.sub(r"\s", "", re.split(r"[（(]", h)[0]).replace("所属分类ID", "所属分类id") for h in full]
            if fields:
                if not set(headers).intersection(_KEYS) or not any(f[0] in headers for f in fields):
                    continue
            elif not set(required) <= set(headers):
                continue
            positions = {h: k for k, h in enumerate(headers) if h}
            if len(positions) != sum(bool(h) for h in headers):
                raise ValueError(f"{label}存在重复表头，请只保留一列对应字段。")
            found = True
            key = next((k for k in _KEYS if k in positions), None)
            for n, raw in enumerate(sheet["rows"][i+1:], i+2):
                if any(text(v) for v in raw):
                    values = {name: cell(raw, col) for name, col in positions.items()}
                    rows.append({"sheet": sheet["name"], "row": n, "values": values, "full": full,
                                 "date1904": sheet.get("date1904", False), "columns": positions,
                                 "key": text(values.get(key))})
            break
    if not found:
        raise ValueError(f"请检查{label}前 40 行表头，需包含" + ("货号及复核字段。" if fields else "、".join(required)))
    return rows


def _index(rows, key=None):
    groups = defaultdict(list)
    for row in rows:
        groups[text(row["values"].get(key)) if key else row["key"]].append(row)
    return groups


def _at(row, field):
    return _position(row, row["columns"].get(field, -1))


def _check(results, kind, src, dst, field, target, mode, reason=None):
    raw = src["values"].get(field)
    if not text(raw):
        return
    expected, actual = raw, dst["values"].get(target, "")
    pending = ""
    if not reason:
        reason = "按 SKU 唯一匹配，核对已填写字段。" if kind == "上架清单" else "按货号匹配全部 SKU。"
    if mode == "category":
        header = src["full"][src["columns"][field]]
        options = [name.strip() for code, name in re.findall(r"[(（,，]([0-9]+)[:：]([^,，)）]+)", header)
                   if code == text(raw)]
        if len(options) == 1:
            expected = options[0]
        else:
            pending = "表头未提供唯一的分类 ID 对应名称，请核实。"
    elif mode == "bool":
        expected = {"0": "否", "1": "是"}.get(text(raw))
        if expected is None:
            pending = "仅确认 0=否、1=是，请核实其他值。"
    elif mode == "sale":
        pending = "售卖类型代码与后台文字的对应关系尚未确认。"
    if target not in dst["columns"]:
        pending = f"后台导出缺少「{target}」列，请检查导出范围。"
    elif _MISSING in (raw, actual) or _ERROR.match(text(raw)) or _ERROR.match(text(actual)):
        pending = "单元格有错误或公式没有缓存结果，请检查并重算。"
    equal = str(expected) == str(actual)
    if mode == "number":
        equal = _equal_number(expected, actual)
    elif mode == "date" and not pending:
        reference = time_minute(expected, src["date1904"])
        observed = time_minute(actual, dst["date1904"])
        if reference is None or observed is None:
            pending = "时间为空或无效，请核实后重算。"
        equal = reference == observed
        reason = "按表格显示时间精确到分钟核对。"
    elif mode == "title" and not equal and re.search(r"RAPIDO\s+GOLF(?![A-Za-z])", text(actual)):
        normalized = _golf(expected)
        if normalized and normalized == _golf(actual):
            equal, expected = True, normalized
            reason = "允许 GOLF 移至 RAPIDO 后面，其余标题文字相同。"
    status = "待确认" if pending else "一致" if equal else "不一致"
    results.append({"kind": kind, "key": src["key"], "sku": text(dst["values"].get("SKU")), "field": target,
                    "status": status, "reason": pending or reason, "source": _at(src, field), "target": _at(dst, target),
                    "brandValue": raw, "expected": expected, "actual": actual})


def _supplement(results, kind, sources, targets, fields, mapping):
    follow = kind == "跟随规则"
    key = sources[0]["key"]
    for field, target, fallback in fields:
        applicable = [s for s in sources if field in s["values"]]
        base = {"kind": kind, "key": key, "field": target, "source": _position(sources[0])}
        if not applicable:
            results.append({**base, "status": "待确认", "reason": f"依据表缺少「{field}」列，请核实。"})
            continue
        if follow:
            applicable = [s for s in applicable if text(s["values"][field])]
            if not applicable:
                continue
        inputs = [s["values"][field] for s in applicable]
        expected = {mapping.get(text(v)) if follow else (_number(v) if text(v) else fallback) for v in inputs}
        base.update(source=_at(applicable[0], field), brandValue=" / ".join(text(v) or "（空白）" for v in inputs))
        if None in expected:
            results.append({**base, "status": "待确认", "reason": "未配置该值的含义，请核实。" if follow else "请核实分销比例数值。"})
            continue
        if len(expected) > 1:
            results.append({**base, "status": "冲突", "reason": "同一货号有多个不同的依据值，请核实来源行。"})
            continue
        value = expected.pop()
        for row in targets:
            actual = row["values"].get(target, "")
            equal = text(actual) == value if follow else _equal_number(actual, value)
            status = "一致" if equal else "不一致"
            reason = "按跟随规则映射核对。" if follow else "百分号和小数按同一比例核对。"
            if not any(text(v) for v in inputs):
                reason = f"分销比例留空，按默认值 {value:.3f} 核对。"
            if target not in row["columns"] or actual == _MISSING:
                status, reason = "待确认", f"后台缺少「{target}」列或公式未缓存，请核实。"
            results.append({**base, "sku": text(row["values"].get("SKU")), "target": _at(row, target),
                            "expected": value, "actual": actual, "status": status, "reason": reason})
    if follow:
        known = set(_KEYS) | {f[0] for f in fields}
        for src in sources:
            for name, value in src["values"].items():
                if text(value) and name not in known:
                    reason = "当前按货号核对全部 SKU，请确认适用范围。" if name == "SKU" else "该字段未配置复核规则，请人工确认。"
                    results.append({"kind": kind, "key": key, "field": name, "status": "待确认",
                                    "source": _at(src, name), "brandValue": value, "reason": reason})


def review_listing_after(backend, listing=None, price=None, commission=None, follow=None, mapping=None):
    if not backend or not any((listing, price, commission, follow)):
        raise ValueError("请提供后台商品导出表和至少一份本批复核依据表。")
    mapping = {"1": "跟随规则"} if mapping is None else mapping
    if not isinstance(mapping, dict) or any(not text(k) or not isinstance(v, str) or not v.strip() for k, v in mapping.items()):
        raise ValueError("跟随规则请按编码与含义逐项填写。")
    rows = _table(backend, "后台商品导出表", ("款号", "SKU"))
    by_sku, by_style = _index(rows, "SKU"), _index(rows, "款号")
    prices = _index(_table(price, "调价清单", ("商品货号", "销售价", "促销价/换购价"))) if price else {}
    results, scope, matched = [], set(), set()
    notices = [f"后台 {r['sheet']} 第 {r['row']} 行缺少款号或 SKU。" for r in rows
               if not text(r["values"]["款号"]) or not text(r["values"]["SKU"])]
    if listing:
        items = _index(_table(listing, "上架清单", ("商品货号", "SKU", "商品名称")), "SKU")
        for sku, sources in items.items():
            src = sources[0]
            key = src["key"]
            scope.add(key)
            targets = by_sku.get(sku, [])
            base = {"kind": "上架清单", "key": key, "sku": sku, "source": _at(src, "SKU")}
            if not sku or len(sources) != 1 or len(targets) != 1:
                status = "待确认" if not sku else "冲突" if len(sources) > 1 or len(targets) > 1 else "缺失"
                results.append({**base, "field": "SKU 完整性", "status": status, "reason": "请核实两张表中的 SKU 是否存在且唯一。"})
                continue
            dst = targets[0]
            matched.add((dst["sheet"], dst["row"]))
            if not key:
                results.append({**base, "field": "货号完整性", "status": "待确认", "reason": "上架清单缺少货号。"})
            for hint, target, mode in _LISTING_FIELDS:
                field = next((h for h in src["columns"] if h.startswith(hint)), None)
                if field:
                    _check(results, "上架清单", src, dst, field, target, mode)
            if key and key not in prices:
                promo = "促销价" if "促销价" in dst["columns"] else "售价"
                _check(results, "上架清单", src, dst, "吊牌价", promo, "number", "未列入调价表，按上架清单吊牌价核对促销价。")
    for key, sources in prices.items():
        scope.add(key)
        src = sources[0]
        targets = by_style.get(key, [])
        if not key or len(sources) != 1 or not targets:
            status = "待确认" if not key else "冲突" if len(sources) > 1 else "缺失"
            results.append({"kind": "调价清单", "key": key, "field": "货号完整性", "source": _at(src, "商品货号"),
                            "status": status, "reason": "请检查调价清单货号是否唯一且在导出范围内。"})
            continue
        for dst in targets:
            matched.add((dst["sheet"], dst["row"]))
            for field, target, mode in _PRICE_FIELDS:
                if target == "促销价" and target not in dst["columns"]:
                    target = "售价"
                _check(results, "调价清单", src, dst, field, target, mode)
    for kind, sheets, fields in (("分销比例", commission, _COMMISSION), ("跟随规则", follow, _FOLLOW)):
        if not sheets:
            continue
        for key, sources in _index(_table(sheets, kind, fields=fields)).items():
            scope.add(key)
            targets = by_style.get(key, [])
            if not key or not targets:
                results.append({"kind": kind, "key": key, "field": "货号", "status": "缺失" if key else "待确认",
                                "source": _position(sources[0]), "reason": "请核实货号和后台导出范围。"})
                continue
            matched.update((t["sheet"], t["row"]) for t in targets)
            _supplement(results, kind, sources, targets, fields, mapping)
    scope.discard("")
    return finish_report({"version": "20261023-5-golf-title", "results": results, "notices": notices,
                          "sourceCount": len(scope), "matchedCount": len(matched), "backendRows": len(rows),
                          "outsideCount": sum(text(r["values"]["款号"]) not in scope for r in rows)})
