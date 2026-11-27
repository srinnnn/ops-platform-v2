"""Unified, prefilled product maintenance. No inferred SKU or split rules."""

from __future__ import annotations

import hashlib
from copy import copy, deepcopy
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal, InvalidOperation
from pathlib import Path
from typing import Any, cast

from openpyxl import Workbook, load_workbook
from openpyxl.formula.translate import Translator
from openpyxl.styles import Font, PatternFill
from openpyxl.utils import get_column_letter

from ...core.models import SkuMapping, SourceRef
from ...core.sku_engine import amount_share_totals
from .semantic_snapshot import CATEGORY_SHEETS

SHEET = "商品维护"
ACTIVATION = "_biore_products"
FIELDS = {
    "id": "系统标识（无需填写）",
    "barcode": "实物条码",
    "name": "商品名称",
    "category": "细分类",
    "series": "系列细分",
    "item_code": "品牌货号",
    "case_size": "箱规",
    "retail": "零售价",
    "primary": "商家编码",
    "fallback": "备用商家编码",
    "multiplier": "数量倍数",
    "divisor": "金额拆分系数",
    "effective_from": "生效日期",
    "basis": "确认依据",
    "confirmation": "规则状态",
}


def text(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    return str(value).strip()


def identity(entry: dict[str, Any]) -> tuple[str, str, str]:
    return (entry["primary"], entry["fallback"] or entry["primary"], entry["barcode"])


def extract_catalog(path: Path) -> list[dict[str, Any]]:
    book = load_workbook(path, read_only=True, data_only=True)
    try:
        products: dict[str, dict[str, Any]] = {}
        for row in book["SKU销售明细"].iter_rows(min_row=2, max_col=41, values_only=True):
            if row[5] not in (None, ""):
                code = text(row[5])
                if code in products:
                    # A single maintenance record must never choose a duplicate row silently.
                    products[code]["duplicate"] = True
                else:
                    products[code] = dict(
                        barcode=code,
                        name=text(row[6]),
                        category=text(row[2]),
                        series=text(row[1]),
                        item_code=text(row[3]),
                        case_size=text(row[4]),
                        retail=text(row[40]) if len(row) > 40 else "",
                    )
        entries: list[dict[str, Any]] = []
        if "数据源-单品计算" not in book:
            return entries
        for r, row in enumerate(
            book["数据源-单品计算"].iter_rows(min_row=7, max_col=11, values_only=True), 7
        ):
            primary, fallback, barcode = text(row[2]), text(row[3]), text(row[10])
            if not barcode or not (primary or fallback):
                continue
            entry = {
                **products.get(barcode, {}),
                "barcode": barcode,
                "name": products.get(barcode, {}).get("name", text(row[5])),
                "category": text(row[7]),
                "primary": primary,
                "fallback": fallback,
                "multiplier": text(row[8]),
                "divisor": text(row[9]),
                "effective_from": "",
                "basis": "源业务模板继承，尚未重新确认",
                "confirmation": "继承规则",
                "source_row": r,
            }
            entry["id"] = hashlib.sha256(f"{r}|{identity(entry)}".encode()).hexdigest()[:24]
            entries.append(entry)
        return entries
    finally:
        book.close()


def export_catalog(target: Path, entries: list[dict[str, Any]]) -> None:
    book = Workbook()
    sheet = book.active
    assert sheet is not None
    sheet.title = SHEET
    sheet.append(list(FIELDS.values()))
    for entry in entries:
        sheet.append([entry.get(key, "") for key in FIELDS])
    sheet.freeze_panes = "C2"
    sheet.auto_filter.ref = sheet.dimensions
    sheet.column_dimensions["A"].hidden = True
    for cell in sheet[1]:
        cell.fill = PatternFill("solid", fgColor="123C54")
        cell.font = Font(color="FFFFFF", bold=True)
    for index, key in enumerate(FIELDS, 1):
        sheet.column_dimensions[get_column_letter(index)].width = (
            42 if key in {"name", "basis"} else 23
        )
        for row in range(2, sheet.max_row + 1):
            sheet.cell(row, index).number_format = "@"
            if isinstance(sheet.cell(row, index).value, str):
                sheet.cell(row, index).data_type = "s"
    book.save(target)
    book.close()


def read_catalog(
    path: Path, baseline: list[dict[str, Any]]
) -> tuple[list[dict[str, Any]], list[str]]:
    book = load_workbook(path, read_only=True, data_only=False)
    try:
        if SHEET not in book:
            raise ValueError("请选择从系统下载的商品维护表")
        rows = book[SHEET].iter_rows(values_only=True)
        header = next(rows, ())
        if list(header) != list(FIELDS.values()):
            raise ValueError("商品维护表的字段发生变化，请下载最新维护表后填写")
        old = {e["id"]: e for e in baseline}
        known_products = {e["barcode"]: e for e in baseline if e.get("name")}
        seen: set[str] = set()
        entries: list[dict[str, Any]] = []
        changed: list[str] = []
        products: dict[str, tuple[str, ...]] = {}
        for line, row in enumerate(rows, 2):
            if not any(v is not None and v != "" for v in row):
                continue
            if any(
                getattr(v, "text", None) or isinstance(v, str) and v.strip().startswith("=")
                for v in row
            ):
                raise ValueError(f"第{line}行请填写商品资料，不使用公式")
            entry: dict[str, Any] = {k: text(v) for k, v in zip(FIELDS, row, strict=True)}
            if (
                entry["id"] in seen
                and entry["id"] in old
                and identity(entry) != identity(old[entry["id"]])
            ):
                entry["id"] = ""
            key = entry["id"] or hashlib.sha256(repr(identity(entry)).encode()).hexdigest()[:24]
            if key in seen or entry["id"] and key not in old:
                raise ValueError(f"第{line}行记录ID重复或已失效，请下载最新维护表")
            seen.add(key)
            entry["id"] = key
            original = old.get(key)
            if original and all(entry.get(k, "") == text(original.get(k)) for k in FIELDS):
                entries.append(original)
                continue
            known = known_products.get(entry["barcode"], {})
            for field in ("name", "category", "series", "item_code", "case_size", "retail"):
                if not entry[field]:
                    entry[field] = known.get(field, "")
            if not all(entry[k] for k in ("barcode", "name", "category")) or not (
                entry["primary"] or entry["fallback"]
            ):
                raise ValueError(f"第{line}行缺少条码、商品名称、分类或销售编码")
            if any(entry[k].startswith("#") for k in ("barcode", "category")):
                raise ValueError(f"第{line}行商品资料包含错误值，请核对")
            try:
                for field in ("multiplier", "divisor"):
                    value = Decimal(entry[field])
                    if not value.is_finite() or value <= 0:
                        raise ValueError("倍数及系数必须为正数")
                effective = row[list(FIELDS).index("effective_from")]
                if effective in (None, ""):
                    effective = (datetime.now(UTC) + timedelta(hours=8)).date()
                if isinstance(effective, datetime):
                    effective = effective.date()
                entry["effective_from"] = (
                    effective
                    if isinstance(effective, date)
                    else date.fromisoformat(entry["effective_from"])
                ).isoformat()
            except (ValueError, InvalidOperation):
                raise ValueError(f"第{line}行请填写有效生效日期、正数倍数和拆分系数") from None
            if not entry["basis"] or entry["basis"] == "源业务模板继承，尚未重新确认":
                entry["basis"] = "业务上传商品维护表确认，原文件自动归档"
            entry["confirmation"] = "已确认"
            if entry.get("retail"):
                try:
                    retail = Decimal(str(entry["retail"]))
                    if not retail.is_finite() or retail < 0:
                        raise ValueError("invalid retail")
                except (ValueError, InvalidOperation):
                    raise ValueError(f"第{line}行零售价请填写非负数值或留空") from None
            if original:
                entry["source_row"] = original.get("source_row")
                entry["previous"] = deepcopy(original)
            changed.append(key)
            entries.append(entry)
        missing = set(old) - seen
        if missing:
            raise ValueError("维护表中删除了已有记录。请保留旧记录；停用规则须先预览历史影响")
        keys = [identity(e) for e in entries if e["id"] in changed]
        for rule_key in keys:
            if sum(identity(e) == rule_key for e in entries) != 1:
                raise ValueError("同一销售编码与条码存在重复规则，请核对")
        for entry in entries:
            if entry["id"] not in changed:
                continue
            product_signature = tuple(text(entry.get(k)) for k in ("name", "category", "item_code"))
            if entry["barcode"] in products and products[entry["barcode"]] != product_signature:
                raise ValueError("同一实物条码的商品资料不一致，请核对")
            products[entry["barcode"]] = product_signature
        # Product identity is maintained once, even when several sales codes point
        # at it. Unchanged split factors remain unchanged on propagated rows.
        changed_products = {e["barcode"]: e for e in entries if e["id"] in changed}
        for entry in entries:
            product = changed_products.get(entry["barcode"])
            if not product or entry["id"] in changed:
                continue
            if any(
                text(entry.get(k)) != text(product.get(k))
                for k in ("name", "category", "series", "item_code", "case_size", "retail")
            ):
                original = dict(entry)
                for k in (
                    "name",
                    "category",
                    "series",
                    "item_code",
                    "case_size",
                    "retail",
                    "basis",
                    "effective_from",
                    "confirmation",
                ):
                    entry[k] = product.get(k, "")
                entry["previous"] = original
                changed.append(entry["id"])
        _validate_shares(entries, old, changed)
        return entries, changed
    finally:
        book.close()


def _validate_shares(
    entries: list[dict[str, Any]], old: dict[str, dict[str, Any]], changed: list[str]
) -> None:
    codes: dict[str, date] = {}
    dates: set[date] = set()
    for entry in entries:
        if entry["id"] not in changed:
            continue
        original = old.get(entry["id"])
        if original and all(
            text(entry.get(k)) == text(original.get(k))
            for k in ("primary", "fallback", "barcode", "divisor")
        ):
            continue
        effective_day = date.fromisoformat(entry["effective_from"])
        for code in (entry["primary"], entry["fallback"]):
            if code:
                codes[code] = min(effective_day, codes.get(code, effective_day))
        dates.add(effective_day)
    if not codes:
        return
    # Check every rule boundary, including a later scheduled component change.
    earliest = min(dates)
    for entry in entries:
        version: dict[str, Any] | None = entry
        while version:
            effective = version.get("effective_from")
            if effective and date.fromisoformat(effective) >= earliest:
                dates.add(date.fromisoformat(effective))
            version = version.get("previous")
    for day in sorted(dates):
        mappings = [
            SkuMapping(
                primary_code=current["primary"],
                fallback_code=current["fallback"] or None,
                barcode=current["barcode"],
                category=current["category"],
                quantity_multiplier=current["multiplier"],
                amount_divisor=current["divisor"],
                source=SourceRef(file="商品维护表", sheet=SHEET, row=1, business_key=current["id"]),
            )
            for entry in entries
            if (current := active_entry(entry, day)) is not None
        ]
        active_codes = {code for code, effective_day in codes.items() if effective_day <= day}
        for code, share in amount_share_totals(mappings, active_codes).items():
            if abs(share - Decimal("1")) > Decimal("0.000001"):
                raise ValueError(
                    f"销售编码{code}自{day}的金额分摊合计为{share}，应为1；"
                    "请核对组成及拆分系数，特殊业务约定由维护人员核验"
                )


def active_entry(entry: dict[str, Any], day: date) -> dict[str, Any] | None:
    effective = entry.get("effective_from")
    if effective and day.isoformat() < effective:
        return active_entry(entry["previous"], day) if entry.get("previous") else None
    return entry


def sku_active(book: Any, barcode: str, day: date) -> bool:
    if ACTIVATION not in book:
        return True
    for code, effective in book[ACTIVATION].iter_rows(min_row=2, max_col=2, values_only=True):
        if str(code) == barcode and effective:
            return day.isoformat() >= str(effective)[:10]
    return True


def apply_catalog(path: Path, entries: list[dict[str, Any]], day: date) -> None:
    book = load_workbook(path)
    try:
        sku, rules = book["SKU销售明细"], book["数据源-单品计算"]
        changed = False
        for candidate in entries:
            if candidate.get("confirmation") != "已确认":
                continue
            entry = active_entry(candidate, day)
            if entry is None:
                # A template from a later date may already contain the new sales
                # code. Remove only that rule on the isolated earlier-day copy.
                for row in rules.iter_rows(min_row=7):
                    values = {
                        "primary": text(row[2].value),
                        "fallback": text(row[3].value),
                        "barcode": text(row[10].value),
                    }
                    if identity(values) == identity(candidate):
                        row_number = row[0].row
                        assert row_number is not None
                        for c in range(3, 19):
                            rules.cell(row_number, c).value = None
                        changed = True
                continue
            category = entry["category"]
            if not any(
                sum(text(c.value) == category for c in book[s][3]) >= 2 for s in CATEGORY_SHEETS
            ) and category not in {"男士", "鼻贴", "赠品", "洗手液"}:
                raise ValueError(f"新分类“{category}”尚无对应金额和数量列，需要维护人员适配模板")
            matches = [
                r
                for r in range(2, sku.max_row + 1)
                if text(sku.cell(r, 6).value) == entry["barcode"]
            ]
            if len(matches) > 1:
                raise ValueError("该商品条码存在重复展示行，需要先确认，系统不会重复分配")
            r = matches[0] if matches else sku.max_row + 1
            if not matches:
                if ACTIVATION not in book:
                    book.create_sheet(ACTIVATION).append(["实物条码", "启用日期"])
                    book[ACTIVATION].sheet_state = "veryHidden"
                book[ACTIVATION].append([entry["barcode"], entry["effective_from"]])
                for c in range(1, sku.max_column + 1):
                    source_cell, target_cell = sku.cell(2, c), sku.cell(r, c)
                    target_cell.font = copy(cast(Any, source_cell.font))
                    target_cell.fill = copy(cast(Any, source_cell.fill))
                    target_cell.border = copy(cast(Any, source_cell.border))
                    target_cell.alignment = copy(cast(Any, source_cell.alignment))
                    target_cell.number_format = source_cell.number_format
                for c in (39, 40, 42, 43, 45, 47, 48, 49):
                    value = sku.cell(2, c).value
                    if isinstance(value, str) and value.startswith("="):
                        sku.cell(
                            r,
                            c,
                            Translator(value, origin=sku.cell(2, c).coordinate).translate_formula(
                                sku.cell(r, c).coordinate
                            ),
                        )
                # Extend explicit total ranges without moving unrelated cells or formulas.
                for row_number, row in enumerate(sku.iter_rows(min_row=2, max_row=r - 1), 2):
                    for column_number, cell in enumerate(row, 1):
                        value = cell.value
                        if (
                            column_number >= 8
                            and isinstance(value, str)
                            and value.startswith("=SUM(")
                            and ":" in value
                            and not sku.cell(row_number, 6).value
                        ):
                            cell.value = value[:-1] + f",{sku.cell(r, column_number).coordinate})"
            for col, field in (
                (2, "series"),
                (3, "category"),
                (4, "item_code"),
                (5, "case_size"),
                (6, "barcode"),
                (7, "name"),
                (41, "retail"),
            ):
                value = entry.get(field)
                if value not in (None, ""):
                    sku.cell(
                        r,
                        col,
                        float(Decimal(str(value)))
                        if field == "retail"
                        or field == "case_size"
                        and str(value).replace(".", "", 1).isdigit()
                        else str(value),
                    )
            versions = set()
            previous_version: dict[str, Any] | None = candidate
            while previous_version:
                versions.add(identity(previous_version))
                previous_version = previous_version.get("previous")
            candidates = [
                rr
                for rr in range(7, rules.max_row + 1)
                if (
                    text(rules.cell(rr, 3).value),
                    text(rules.cell(rr, 4).value),
                    text(rules.cell(rr, 11).value),
                )
                in versions
            ]
            if len(candidates) > 1:
                raise ValueError("销售编码存在重复拆分记录，需要核对")
            if not candidates and entry.get("source_row"):
                old = entry.get("previous", {})
                candidates = (
                    [
                        rr
                        for rr in range(7, rules.max_row + 1)
                        if (
                            text(rules.cell(rr, 3).value),
                            text(rules.cell(rr, 4).value),
                            text(rules.cell(rr, 11).value),
                        )
                        == identity(old)
                    ]
                    if old
                    else []
                )
            rr = candidates[0] if candidates else rules.max_row + 1
            for col, value in {
                3: entry["primary"],
                4: entry["fallback"],
                6: entry["name"],
                8: category,
                9: float(Decimal(entry["multiplier"])),
                10: float(Decimal(entry["divisor"])),
                11: entry["barcode"],
            }.items():
                rules.cell(rr, col, value)
            for c, source, code in ((13, "E", "C"), (14, "M", "C"), (15, "E", "D"), (16, "M", "D")):
                rules.cell(
                    rr,
                    c,
                    f"=SUMIFS('数据源-订单'!${source}:${source},"
                    f"'数据源-订单'!$K:$K,${code}{rr},'数据源-订单'!$AJ:$AJ,"
                    'TEXT($L$5,"yyyy/m/dd"))',
                )
            distinct = (
                entry["primary"] and entry["fallback"] and entry["primary"] != entry["fallback"]
            )
            q = f"(M{rr}+O{rr})" if distinct else f"{'M' if entry['primary'] else 'O'}{rr}"
            amount = f"(N{rr}+P{rr})" if distinct else f"{'N' if entry['primary'] else 'P'}{rr}"
            rules.cell(rr, 17, f"=I{rr}*{q}")
            rules.cell(rr, 18, f"={amount}/J{rr}")
            changed = True
        if changed:
            book.save(path)
    finally:
        book.close()
