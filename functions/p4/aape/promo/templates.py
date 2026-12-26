"""Build reproducible, text-only Excel files for manual verification."""

from io import BytesIO
import re
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

from openpyxl import Workbook

from .engine import COUPON


def _write(archive, name, data):
    archive.writestr(ZipInfo(name), data, compress_type=ZIP_DEFLATED)


def _xlsx(title, headers, rows):
    book = Workbook()
    sheet = book.active
    sheet.title = title
    sheet.append(headers)
    for row in rows:
        sheet.append(row)
    for row in sheet:
        for cell in row:
            if cell.value is not None:
                cell.data_type = "s"
                cell.number_format = "@"
    raw, stable = BytesIO(), BytesIO()
    book.save(raw)
    # Excel creation/modification and ZIP timestamps must not change a replay's receipt.
    with ZipFile(raw) as source, ZipFile(stable, "w") as target:
        for name in source.namelist():
            data = source.read(name)
            if name == "docProps/core.xml":
                data = re.sub(rb">\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ<", b">2000-01-01T00:00:00Z<", data)
            _write(target, name, data)
    return stable.getvalue()


def bundle(plan):
    rows = plan["rows"]
    output = BytesIO()
    with ZipFile(output, "w") as archive:
        if plan["kind"] in COUPON:
            # Coupon replacement needs the complete current list, including unchanged products.
            _write(archive, "券商品导入.xlsx", _xlsx("商品SKU模板", ("*商品编码\n（请使用文本格式）", "SKU编码"),
                                                [(r["plu"], None) for r in rows]))
        elif plan["kind"] == "折扣专区":
            headers = ("*商品编码", "销售价", "banner系列(多选)")
            _write(archive, "专区标签导入.xlsx", _xlsx("SPU批量编辑", headers, [
                (r["plu"], None, ",".join(r["after_banners"])) for r in rows
                if r["before_banners"] != r["after_banners"]
            ]))
            _write(archive, "专区价格导入.xlsx", _xlsx("SPU批量编辑", headers, [
                (r["plu"], r["target_price"], None) for r in rows if r["current_price"] != r["target_price"]
            ]))
        else:
            _write(archive, "调价直降核对.xlsx", _xlsx("调价直降", ("商品编码", "原售价", "目标售价", "差额"), [
                (r["plu"], r["current_price"], r["target_price"], r["difference"]) for r in rows
            ]))
    return output.getvalue()
