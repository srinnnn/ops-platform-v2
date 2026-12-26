"""Bounded XLSX input and reproducible configuration exports."""
from datetime import datetime
from io import BytesIO
import re
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

from defusedxml.ElementTree import iterparse
from openpyxl import Workbook
from starlette.datastructures import UploadFile
from starlette.formparsers import MultiPartException, MultiPartParser

from ..domain import ReviewError
from ..preparation import limited_stream
from ..workbooks import AF_HCO_SOURCE_FILE_BYTES, WorkbookTooLarge, _open

FORM_LIMIT = AF_HCO_SOURCE_FILE_BYTES + (1 << 20)
EXPORT_NAME = "clearance.xlsx"


async def read_upload(request, *, confirm=False):
    if request.headers.get("content-type", "").split(";")[0] != "multipart/form-data":
        raise ReviewError("请选择 .xlsx 原表后上传。")
    parser = MultiPartParser(request.headers, limited_stream(request, FORM_LIMIT),
                             max_files=1, max_fields=4, max_part_size=256)
    parser.spool_max_size = FORM_LIMIT
    try:
        form = await parser.parse()
    except (ValueError, MultiPartException, LookupError) as exc:
        raise ReviewError("请核对清仓选择并上传一份原表。") from exc
    try:
        fields = {"mode", "gender", "category_date"}
        if confirm:
            fields.add("preview_sha256")
        if (len(form.multi_items()) != len(form) or set(form) != fields | {"file"}
                or any(not isinstance(form[k], str) for k in fields)):
            raise ReviewError("请核对模式、性别、分类日期和预览结果。")
        file = form["file"]
        name = file.filename if isinstance(file, UploadFile) else None
        if (not name or not name.lower().endswith(".xlsx") or not file.size or len(name) > 180
                or any(ord(c) < 32 or c in "/\\:" for c in name)):
            raise ReviewError("请上传非空的 .xlsx 原表，文件名不能包含路径。")
        if file.size > AF_HCO_SOURCE_FILE_BYTES:
            raise WorkbookTooLarge("原表不能超过 20 MiB，请拆分后上传。")
        return name, await file.read(), {k: form[k] for k in fields}
    finally:
        await form.close()


def check_cells(stream, header):
    # A data-only reader cannot distinguish a blank cell from an uncached formula.
    ns = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
    for _, cell in iterparse(stream):
        if cell.tag == ns + "row":
            if int(cell.get("r", 0)) > header + 30000 or len(cell) > 256:
                raise WorkbookTooLarge("原表最多 30000 行数据、256 列，请拆分后上传。")
            cell.clear()
        elif cell.tag == ns + "c":
            if cell.get("t") == "e" or (cell.find(ns + "f") is not None and not cell.findtext(ns + "v")):
                raise ReviewError(f"单元格 {cell.get('r', '')} 有错误或公式未缓存，请在 Excel 中重新计算并保存。")
            cell.clear()


def records(data, title, header, columns):
    with _open(data) as book:
        if title not in book.sheetnames or not hasattr(book[title], "iter_rows"):
            raise ReviewError(f"请上传含“{title}”工作表的原表。")
        sheet = book[title]
        with ZipFile(BytesIO(data)) as archive, archive.open(sheet._worksheet_path) as stream:
            check_cells(stream, header)
        sheet.reset_dimensions()
        rows = sheet.iter_rows(min_row=header, values_only=True)
        names = next(rows, ())
        if len(names) > 256 or any(names.count(col) != 1 for col in columns):
            raise ReviewError(f"请核对“{title}”第 {header} 行表头，以下列各需一列：{'、'.join(columns)}。")
        positions = {col: names.index(col) for col in columns}
        for line, values in enumerate(rows, header + 1):
            if line > header + 30000 or len(values) > 256:
                raise WorkbookTooLarge("原表最多 30000 行数据、256 列，请拆分后上传。")
            row = {col: values[i] if i < len(values) else None for col, i in positions.items()}
            if any(value is not None for value in row.values()):
                yield line, row


def export_workbook(plan):
    book = Workbook()
    sheet = book.active
    sheet.title = "清仓配置"
    sheet.freeze_panes = "A2"
    sheet.append(["品牌", "渠道", "分类日期", "目标分类", "批次", "商品编号"])
    for col, width in zip("ABCDEF", (10, 12, 16, 32, 10, 36)):
        sheet.column_dimensions[col].width = width
    for batch, codes in enumerate(plan["batches"], 1):
        for code in codes:
            sheet.append([plan["brand"], plan["channel"], plan["category_date"], plan["target_category"], batch, code])
    # Normalize both OOXML and ZIP clocks so a lost receipt can be recovered byte-for-byte.
    book.properties.created = datetime(2000, 1, 1)
    raw, result = BytesIO(), BytesIO()
    book.save(raw)
    book.close()
    with ZipFile(raw) as source, ZipFile(result, "w") as output:
        for path in source.namelist():
            content = source.read(path)
            if path == "docProps/core.xml":
                content = re.sub(rb"(<dcterms:modified[^>]*>)[^<]+", rb"\g<1>2000-01-01T00:00:00Z", content)
            output.writestr(ZipInfo(path), content, compress_type=ZIP_DEFLATED)
    return result.getvalue()
