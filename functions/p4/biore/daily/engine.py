"""Single-day calculations and reproducible Core artifacts."""
from collections import defaultdict
from datetime import datetime
from decimal import Decimal
from io import BytesIO
import re
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

from openpyxl import Workbook
from openpyxl.styles import Font, PatternFill
from openpyxl.utils import get_column_letter

from .inputs import Inputs, STORE_FIELDS

GROUPS = {
    "防晒": "凝蜜10g 水润凝蜜（蓝管） 水润凝蜜（纸盒版） 水润凝蜜(IP)38 水凝露（蓝瓶） 水凝露（纸盒版） 小蓝盖 小蓝盖(IP)38 小蓝盖(IP)618 小蓝喷 小蓝喷（防水防汗） 小蓝喷(IP)618 鎏光10ml 鎏光 鎏光（防水防汗） 防晒其他",
    "卸妆": "深层卸妆乳 自在乳（滋润） 自在乳（清爽） 自在油（滋润） 自在油（清爽） 深层卸妆油 深层卸妆油(IP)38 深层卸妆油(IP)618 洁颜油30ml 洁颜油 卸妆膏 卸妆泡沫 卸妆其它",
    "洁面": "保湿 控油 舒缓 祛痘 保湿(IP)38 保湿(IP)618 毛孔熊 洁面其它",
}
ZERO = Decimal(0)


def ratio(amount, count):
    return amount / count if amount is not None and count else None


def _skus(data, issues):
    quantities, amounts, shares = defaultdict(Decimal), defaultdict(Decimal), defaultdict(Decimal)
    for row in data.children:
        if row["商品ID"] not in data.excluded:
            code = row["商家编码"]
            quantities[code] += row["购买数量"]
            amounts[code] += row["买家应付货款"]
    for codes, _, _, divisor, _ in data.mappings:
        for code in codes:
            shares[code] += Decimal(1) / divisor
    pending = set()
    for code in amounts:
        if abs(shares[code] - 1) > Decimal("0.000001"):
            pending.add(code)
            issues.append({"code": "SKU_SHARE_INVALID" if shares[code] else "UNMAPPED_SKU",
                           "message": f"商家编码 {code} 未分配，请核对商品映射和拆分系数",
                           "amount": str(amounts[code]), "quantity": str(quantities[code])})
    rows = []
    for codes, category, multiplier, divisor, barcode in data.mappings:
        matched = [c for c in codes if c in amounts and c not in pending]
        if matched:
            rows.append((barcode, category, sum(quantities[c] for c in matched) * multiplier,
                         sum(amounts[c] for c in matched) / divisor))
    allocated = sum((r[3] for r in rows), ZERO) + sum(amounts[c] for c in pending)
    if abs(sum(amounts.values(), ZERO) - allocated) > Decimal("0.01"):
        issues.append({"code": "SKU_SPLIT_AMOUNT_MISMATCH", "message": "拆分金额与子订单相差超过 0.01 元，请核对映射"})
    return rows


def calculate(data: Inputs):
    issues = []
    totals = {key: sum((row[key] for row in data.store if key in row), ZERO)
              for key in STORE_FIELDS if any(key in row for row in data.store)}
    for key in ("访客数", "浏览量"):
        pc, mobile = totals.get("PC端" + key), totals.get("无线端" + key)
        if all("PC端" + key in row and "无线端" + key in row for row in data.store):
            totals[key] = pc + mobile
    payment = totals["支付金额"]
    if len(data.store) > 1:
        # Per-row ratios cannot be summed when daily inputs are split.
        totals["支付转化率"] = ratio(totals.get("支付买家数"), totals["访客数"])
        totals["客单价"] = ratio(payment, totals.get("支付买家数"))
    totals["笔单价"] = ratio(payment, totals.get("支付父订单数"))
    totals["会员客单价"] = ratio(totals.get("会员成交金额"), totals.get("会员成交人数"))
    totals["会员买家占比"] = ratio(totals.get("会员成交人数"), totals.get("支付买家数"))
    if data.products:
        product_sum = sum(r["支付金额"] for r in data.products)
        if abs(payment - product_sum) > Decimal("0.01"):
            issues.append({"code": "I1_I2_PAYMENT_AMOUNT_MISMATCH",
                           "message": f"店铺支付金额 {payment} 元，商品合计 {product_sum} 元，请核对两份原表"})
        items = sum(r["支付件数"] for r in data.products)
        if "支付件数" in totals and totals["支付件数"] != items:
            issues.append({"code": "I1_I2_PAYMENT_ITEMS_MISMATCH",
                           "message": f"店铺支付 {totals['支付件数']} 件，商品合计 {items} 件，请核对两份原表"})
    if data.parents:
        principal = quantity = ZERO
        for row in data.parents:
            info = row["购物金信息"]
            if "购物金充值本金" not in info:
                continue
            match = re.search(r"购物金充值本金[：:]?\s*(\d[\d,]*(?:\.\d+)?)", info)
            if not match:
                match = re.search(r"充值本金[：:]?\s*(\d[\d,]*(?:\.\d+)?)", info)
            values = re.findall(r"\d[\d,]*(?:\.\d+)?", info)
            amount = match[1] if match else values[0] if len(values) == 1 else ""
            if not re.fullmatch(r"\d[\d,]*(?:\.\d+)?", amount):
                issues.append({"code": "PRINCIPAL_UNKNOWN", "message": f"请核对订单 {row['订单编号']} 的购物金本金"})
                continue
            principal += Decimal(amount.replace(",", ""))
            quantity += row["宝贝总数量"]
        totals.update(购物金充值本金=principal, 购物金件数=quantity)
    skus = _skus(data, issues)
    summary = {"order_amount": format(payment, ".2f"), "visitors": int(totals["访客数"]),
               "file_count": len(data.sources), "exception_count": len(issues)}
    return summary, totals, skus, issues


def _table(book, name, headers, rows):
    sheet = book.create_sheet(name)
    sheet.freeze_panes = "A2"
    for col, title in enumerate(headers, 1):
        cell = sheet.cell(1, col, title)
        cell.font = Font(color="FFFFFF", bold=True)
        cell.fill = PatternFill("solid", fgColor="176B82")
        sheet.column_dimensions[get_column_letter(col)].width = max(20, len(title) * 2 + 4)
    for index, row in enumerate(rows, 2):
        for col, value in enumerate(row, 1):
            cell = sheet.cell(index, col, value)
            if isinstance(value, str):
                cell.data_type = "s"  # Identifiers and source text are never executable formulas.
            elif isinstance(value, Decimal):
                title = headers[col - 1]
                if title.endswith(("占比", "率")):
                    cell.number_format = "0.00%"
                elif title.endswith(("数", "人数", "数量", "浏览量")):
                    cell.number_format = "#,##0"
                else:
                    cell.number_format = "#,##0.00"
    sheet.auto_filter.ref = sheet.dimensions


def workbook(data, totals, skus):
    book = Workbook()
    book.remove(book.active)
    day = data.report_date
    book.properties.created = datetime.combine(day, datetime.min.time())
    _table(book, "日報", ["日期", *totals], [[day, *totals.values()]])
    member = [key for key in totals if "会员" in key or key in ("关注店铺人数", "支付金额", "支付买家数")]
    _table(book, "粉丝&会员", ["日期", *member], [[day, *(totals[k] for k in member)]])
    for name, rows in (("数据源-店铺", data.store), ("销售明细", data.products), ("数据源-订单", data.children)):
        if rows:
            keys = list(dict.fromkeys(k for row in rows for k in row))
            _table(book, name, ["统计日期", *keys], ([day, *(row.get(k) for k in keys)] for row in rows))
    if skus:
        _table(book, "SKU销售明细", ["条码", "品类", "数量", "金额"], skus)
        for group, categories in GROUPS.items():
            rows = []
            for category in categories.split():
                quantity = sum((r[2] for r in skus if r[1] == category), ZERO)
                amount = sum((r[3] for r in skus if r[1] == category), ZERO)
                rows.append((category, quantity, amount, ratio(amount, quantity)))
            quantity = sum(r[1] for r in rows)
            amount = sum(r[2] for r in rows)
            rows.append(("合计", quantity, amount, ratio(amount, quantity)))
            _table(book, group, ["品类", "数量", "金额", "单价"], rows)

    # A lost receipt must be recoverable with exactly the original bytes. openpyxl
    # sets a new modification time and ZIP member timestamps on every save.
    raw, output = BytesIO(), BytesIO()
    book.save(raw)
    with ZipFile(raw) as source, ZipFile(output, "w") as target:
        for name in source.namelist():
            content = source.read(name)
            if name == "docProps/core.xml":
                content = re.sub(rb"(<dcterms:modified[^>]*>)[^<]+", rb"\g<1>" + day.isoformat().encode() + b"T00:00:00Z", content)
            target.writestr(ZipInfo(name), content, compress_type=ZIP_DEFLATED)
    return output.getvalue()
