"""Deterministic, in-memory BAPE manual import workbooks."""

from datetime import datetime
from io import BytesIO
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

from openpyxl import Workbook
from openpyxl.worksheet.datavalidation import DataValidation
from openpyxl.writer.excel import ExcelWriter, WorksheetWriter

from .xlsx import WorkbookError


# Keep every column in the reviewed SPU import sheet, including unused ones.
SPU_HEADERS = (
    "*商品编码", "商品名称", "商品副标题", "商品款式", "商品分类编码", "商品类型", "品牌编码", "销售价",
    "吊牌价", "库存类型", "价格类型", "商品标签编码", "排序号", "关键字", "运费模板编码", "商品简述",
    "*商品性别(单选)", "系列(多选)", "*商品标签1(多选)", "*商品品牌名(单选)", "*品牌(单选)",
    "banner系列(多选)", "抽签奖品(单选)", "商品标签(多选)", "默认标签",
)
COUPON_HEADERS = ("*商品编码\n（请使用文本格式）", "SKU编码")


class _MemoryWriter(ExcelWriter):
    def write_worksheet(self, ws):
        with self._archive.open(ws.path[1:], "w") as stream:
            writer = WorksheetWriter(ws, out=stream)
            writer.write()
        ws._rels = writer._rels
        self.manifest.append(ws)


def _zip(entries):
    stream = BytesIO()
    with ZipFile(stream, "w") as archive:
        for name, data in entries:
            archive.writestr(ZipInfo(name), data, compress_type=ZIP_DEFLATED)
    return stream.getvalue()


def _xlsx(book):
    # Replaying an interrupted archive must produce exactly the same file digest.
    book.properties.created = book.properties.modified = datetime(2000, 1, 1)
    output = BytesIO()
    with ZipFile(output, "w", ZIP_DEFLATED) as archive:
        _MemoryWriter(book, archive).save()
    with ZipFile(output) as archive:
        return _zip((name, archive.read(name)) for name in archive.namelist())


def _sheet(kind, rows):
    if len(rows) > 10_000:
        raise WorkbookError("导入表超过 10000 行，请核对原表。")
    book = Workbook()
    notes = book.active
    notes.column_dimensions["A"].width = 96
    if kind == "SALE":
        notes.title = "导入模板说明"
        notes.append(["请核对商品编码和变更列。原标签将被整列覆盖，其他空白字段保持原值。"])
        sheet = book.create_sheet("SPU批量编辑")
        sheet.merge_cells("A1:P1")
        sheet.merge_cells("Q1:X1")
        sheet["A1"], sheet["Q1"], sheet["Y1"] = "商品信息", "商品属性", "商品详情"
        sheet.append(SPU_HEADERS)
        for column, options in (("J", "标准库存,日历库存"), ("K", "标准价格,日历价格"),
                                ("F", "标准商品,赠品,酒店商品,票券商品,虚拟商品")):
            rule = DataValidation(type="list", formula1=f'"{options}"', allow_blank=True)
            sheet.add_data_validation(rule)
            rule.add(f"{column}3:{column}1048576")
        sheet.column_dimensions["V"].width = 65
        sheet.column_dimensions["H"].width = 16
    elif kind == "PRICE":
        notes.title = "调价差异核对"
        notes.append(["仅用于核对原表，不可作为调价导入表。"])
        sheet = book.create_sheet("直降预览")
        sheet.append(["商品编码", "SKU编码", "吊牌价", "原售价", "目标售价", "差额"])
        sheet.column_dimensions["B"].width = 28
    else:
        notes.title = "导入说明"
        notes.append(["商品编码为必填文本，SKU 留空表示整款参加。单次最多 10000 行，请核对完整清单。"])
        sheet = book.create_sheet("商品SKU模板")
        sheet.append(COUPON_HEADERS)
        sheet.row_dimensions[1].height = 34
        checks = book.create_sheet("Sheet2")
        checks.append(["序号", "字段", "错误类型", "出错提示"])
        checks.append([1, "商品编码", "未填必填项", "请填写完整商品编码。"])
    sheet.column_dimensions["A"].width = 32
    sheet.freeze_panes = "A" + str(sheet.max_row + 1)
    first = sheet.max_row + 1
    for n, row in enumerate(rows, first):
        for column, value in row.items():
            cell = sheet.cell(n, column, value)
            cell.data_type, cell.number_format = "s", "@"
    return _xlsx(book)


def bundle(result):
    if result["issues"] or result["status"] != "PREVIEW_READY":
        raise WorkbookError("仍有阻断项，请修正后重新预览。")
    kind, rows = result["kind"], result["rows"]
    if kind == "SALE":
        banners = [{1: r["plu"], 22: ",".join(r["after_banners"])}
                   for r in rows if r["before_banners"] != r["after_banners"]]
        prices = [{1: r["plu"], 8: r["target_price"]} for r in rows if r["current_price"] != r["target_price"]]
        sheets = [("专区标签.xlsx", banners), ("专区售价.xlsx", prices)]
    elif kind == "PRICE":
        keys = ("product_code", "sku_code", "tag_price", "current_price", "target_price", "difference")
        sheets = [("直降预览-仅核对.xlsx", [{i: r[key] for i, key in enumerate(keys, 1)} for r in rows])]
    else:
        sheets = [("券商品清单.xlsx", [{1: r["plu"]} for r in rows])]
    return _zip((name, _sheet(kind, data)) for name, data in sheets)
