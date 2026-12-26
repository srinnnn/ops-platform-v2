"""按后台导出范围核价，按调价时间表范围逐款复查档期。"""

from collections import Counter, defaultdict
from datetime import datetime, timedelta
import math
import re

from openpyxl.utils.cell import get_column_letter

_SCHEMAS = {
    "price": {"key": ("SPU",), "tag": ("吊牌价",), "sale": ("页面价",)},
    "backend": {"key": ("款号",), "tag": ("吊牌价",), "sale": ("售价",)},
    "time": {"key": ("商品货号",), **{
        key: (name, name + "(精确到时分)", name + "（精确到时分）")
        for key, name in (("start", "开始时间"), ("end", "结束时间"))
    }},
    "backendTime": {"key": ("款号",), "start": ("促销开始时间",), "end": ("促销结束时间",)},
}


def text(value):
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    return "" if value is None else str(value).strip()


def cell(row, index):
    return row[index] if 0 <= index < len(row) else ""


def _price(value):
    raw = re.sub("[,，]", "", text(value))
    if re.fullmatch(r"(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)", raw):
        number = float(raw)
        if math.isfinite(number):
            return number
    return None


def time_minute(value, date1904=False):
    """Excel serials and text represent wall time. No server time zone conversion."""
    try:
        if type(value) in (int, float):
            if not math.isfinite(value) or value < 1 or (not date1904 and int(value) == 60):
                return None
            serial = value + (1462 if date1904 else 0)
            millis = round((serial - 25569) * 86400000)
            result = datetime(1970, 1, 1) + timedelta(milliseconds=millis, days=int(serial < 60))
        else:
            match = re.fullmatch(
                r"([0-9]{4})[-/]([0-9]{1,2})[-/]([0-9]{1,2})[ T]([0-9]{1,2}):([0-9]{1,2})"
                r"(?::([0-9]{1,2})(?:\.[0-9]+)?)?", text(value),
            )
            if not match:
                return None
            result = datetime(*map(int, match.groups("0")))
        return result.isoformat(" ", timespec="minutes") if result.year >= 1900 else None
    except (OverflowError, ValueError):
        return None


def price_tables(sheets, kind):
    fields = _SCHEMAS[kind]
    tables = []
    for sheet in sheets:
        for i, values in enumerate(sheet["rows"][:30]):
            headers = ["".join(text(v).split()).upper() for v in values]
            columns = {}
            for name, labels in fields.items():
                matches = [j for j, header in enumerate(headers) if header in labels]
                if len(matches) > 1:
                    raise ValueError(f"{sheet['name']} 第 {i+1} 行存在重复表头，请只保留一列「{labels[0]}」。")
                if matches:
                    columns[name] = matches[0]
            if len(columns) != len(fields):
                continue
            columns["sku"] = headers.index("SKU") if "SKU" in headers else -1
            rows = [{"values": row, "row": n} for n, row in enumerate(sheet["rows"][i+1:], i+2)
                    if any(text(v) for v in row)]
            tables.append({"sheet": sheet["name"], "date1904": bool(sheet.get("date1904")),
                           "headerRow": i+1, "map": columns, "rows": rows})
            break
    if not tables:
        raise ValueError("请在前 30 行的同一行提供表头：" + "、".join(names[0] for names in fields.values()))
    return tables


def _index(tables, side, results):
    groups = defaultdict(list)
    for table in tables:
        for row in table["rows"]:
            values = {k: cell(row["values"], i) for k, i in table["map"].items()}
            position = {k: f"{table['sheet']}!{get_column_letter(i+1)}{row['row']}"
                        for k, i in table["map"].items() if i >= 0}
            key = text(values["key"])
            if not key or key.startswith("#"):
                results.append({"key": "", "sku": text(values["sku"]), "field": "款号", "status": "待确认",
                                side: position["key"], "reason": "款号为空或无效，请补充后核对。"})
                continue
            normalized = {k: time_minute(v, table["date1904"]) if k in ("start", "end") else _price(v)
                          for k, v in values.items() if k not in ("key", "sku")}
            a, b = normalized.get("start"), normalized.get("end")
            groups[key].append((values, position, normalized, bool(a and b and a > b)))
    return groups


def _review(source_tables, backend_tables, *, times):
    results = []
    sources = _index(source_tables, "source", results)
    targets = _index(backend_tables, "target", results)
    labels = (("start", "促销开始时间"), ("end", "促销结束时间")) if times else (
        ("tag", "吊牌价"), ("sale", "售价 ← 页面价"))
    for key in sources if times else targets:
        refs = sources.get(key, [])
        if key not in targets:
            results.append({"key": key, "sku": "", "field": "促销时间", "status": "缺失",
                            "source": "；".join(ref[1]["key"] for ref in refs),
                            "reason": "本次后台导出未找到此商品货号对应的款号。"})
            continue
        reversed_source = any(ref[3] for ref in refs)
        basis = {}
        for field, _ in labels:
            numbers = list(dict.fromkeys(ref[2][field] for ref in refs))
            expected = " / ".join(text(ref[0][field]) for ref in refs)
            if numbers and None not in numbers:
                if times:
                    expected = " / ".join(numbers)
                elif len(numbers) == 1:
                    expected = numbers[0]
            basis[field] = numbers, expected, "；".join(ref[1][field] for ref in refs)

        for values, position, normalized, reversed_target in targets[key]:
            for field, label in labels:
                numbers, expected, source = basis[field]
                value = normalized[field]
                status = "待确认"
                if not refs:
                    reason = "价格更新表中未找到此款号。"
                elif reversed_source or reversed_target:
                    reason = "依据时间起止顺序颠倒。" if reversed_source else "后台时间起止顺序颠倒。"
                elif times and (None in numbers or value is None):
                    reason = "时间为空、无效或公式未缓存，请重算并保存。"
                elif None in numbers:
                    reason = "依据价格为空或不是有效非负数。"
                elif len(numbers) > 1:
                    status = "冲突"
                    reason = "重复商品货号的时间依据冲突。" if times else "重复 SPU 的依据价格冲突。"
                elif value is None:
                    reason = "后台价格为空或不是有效非负数。"
                else:
                    equal = value == numbers[0] if times else abs(value - numbers[0]) < 1e-8
                    status = "一致" if equal else "不一致"
                    reason = f"促销时间{status}（精确到分钟）。" if times else f"后台与调价依据价格{status}。"
                results.append({"key": key, "sku": text(values["sku"]), "field": label,
                                "actual": value if times and value else values[field], "expected": expected,
                                "source": source, "target": position[field], "reason": reason, "status": status})
    if times:
        for item in results:
            item.update(basis="time")
    consistent = sum(item["status"] == "一致" for item in results)
    absent = [] if times else [k for k in sources if k not in targets]
    return {"results": results, "sourceOnly": absent, "summary": {
        "spus": len(targets), "skus": sum(len(t["rows"]) for t in backend_tables),
        "consistent": consistent, "issues": len(results) - consistent, "sourceOnly": len(absent),
    }}


def review_prices(price_tables, backend_tables):
    return _review(price_tables, backend_tables, times=False)


def review_times(source_tables, backend_tables):
    return _review(source_tables, backend_tables, times=True)


def finish_report(report):
    counts = Counter()
    for number, item in enumerate(report["results"], 1):
        item["id"] = number
        counts[item["status"]] += 1
    report["counts"] = {s: counts[s] for s in ("一致", "不一致", "缺失", "冲突", "待确认")}
    return report


def run_price_review(backend, price=None, time=None):
    if not backend or not (price or time):
        raise ValueError("请上传后台导出表，并至少上传一份价格更新表或调价时间表。")
    result = review_prices(price_tables(price, "price"), price_tables(backend, "backend")) if price else None
    if time:
        timed = review_times(price_tables(time, "time"), price_tables(backend, "backendTime"))
        if result is None:
            result = timed
        else:
            result["results"].extend(timed["results"])
            for name in ("consistent", "issues"):
                result["summary"][name] += timed["summary"][name]
    return finish_report(result)
